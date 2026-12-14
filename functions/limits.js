"use strict";

/* Counted limits for anything a caller can repeat at our cost: texts,
   calls, lookups, emails, bookings (audit 13 Dec 2026). One document per
   key and window in rateLimits/, server only (the rules allow no app
   access). expireAt lets a Firestore TTL policy on rateLimits clear them. */

const {createHash} = require("crypto");

/**
 * The calendar day in London, YYYY-MM-DD.
 * @param {number} [now] Time.
 * @return {string}
 */
function londonDay(now = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", {timeZone: "Europe/London"})
      .format(new Date(now));
}

/**
 * The hour, YYYY-MM-DDTHH (UTC).
 * @param {number} [now] Time.
 * @return {string}
 */
function hourOf(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 13);
}

/**
 * A short stable hash, so phone numbers and addresses are not keys.
 * @param {string} value Anything.
 * @return {string} 24 hex characters.
 */
function hashOf(value) {
  return createHash("sha256").update(String(value)).digest("hex")
      .slice(0, 24);
}

/**
 * The caller's address as Google's front end saw it: the last entry it
 * added to X-Forwarded-For, not the first, which the caller can set.
 * @param {Object} req The raw request.
 * @return {string} An address, or "".
 */
function callerIp(req) {
  const fwd = String((req && req.headers &&
    req.headers["x-forwarded-for"]) || "").split(",")
      .map((s) => s.trim()).filter(Boolean);
  return fwd.length ? fwd[fwd.length - 1] : String((req && req.ip) || "");
}

/**
 * Counts one use against a limit. True when this use is over it (the use
 * is still counted, so hammering does not reset anything).
 * @param {Object} db Firestore.
 * @param {string} key What is limited, without the window.
 * @param {number} max Uses allowed in the window.
 * @param {string} [window] "day" (London) or "hour".
 * @return {Promise<boolean>} Over the limit.
 */
async function overLimit(db, key, max, window = "day") {
  const now = Date.now();
  const slot = window === "hour" ? hourOf(now) : londonDay(now);
  const id = `${key}_${slot}`.replace(/[/]/g, "_").slice(0, 300);
  const ref = db.collection("rateLimits").doc(id);
  const {Timestamp} = require("firebase-admin/firestore");
  const used = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const n = (snap.exists ? Number(snap.data().count) || 0 : 0) + 1;
    tx.set(ref, {count: n, key: key.slice(0, 200), slot,
      expireAt: Timestamp.fromMillis(now + 3 * 86400000)});
    return n;
  });
  return used > max;
}

/**
 * A normal-rate UK number we may ring or text at our cost: landlines
 * (01, 02), 03 numbers and mobiles (07, not 070 personal numbers or 076
 * pagers apart from Isle of Man 07624). Not premium (09), 084/087, or
 * anything abroad (audit 13 Dec 2026, M2).
 * @param {string} e164 Number in +44 form.
 * @return {boolean}
 */
function ukCallable(e164) {
  return /^\+44(?:[123]\d{8,9}|7(?:[1-57-9]\d{8}|624\d{6}))$/
      .test(String(e164 || ""));
}

module.exports = {overLimit, callerIp, hashOf, londonDay, hourOf,
  ukCallable};
