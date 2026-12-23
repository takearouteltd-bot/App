/* REPEAT BOOKINGS (INSTAXI, 23 Dec 2026: school runs "every weekday at the
   same time, same route, same price, no automatic price increases", and
   term dates).

   A repeat lives in fleets/{id}/repeats/{repeatId}:
     customer      {phone, name}
     pickup, dropoff  {latitude, longitude, address}
     rideType      vehicle class id (RouteMini...)
     time          "HH:MM", UK time
     weekdays      [1..7], Monday is 1
     startDate     "YYYY-MM-DD"; endDate "YYYY-MM-DD" or null (no end)
     price         the price, set when the repeat is made and never raised
                   by itself: every job is booked at it (an agreed price)
     collectBy     "cash" | "card" | "account"; accountId for an account
     driverId      their usual driver, or null (sent to the nearest)
     leadMinutes   sent to drivers this long before the pickup, or null
                   (the fleet's setting)
     notes         for the driver
     skipBankHolidays  no job on a bank holiday
     skipClosed    no job in the fleet's closed dates (school holidays)
     active        false: paused
   The fleet's closed dates (term breaks) are fleets/{id}.closedDates:
   [{from, to, name}], UK dates, both days included.

   fleet.js makeRepeatJobs books each day's job about a week ahead through
   bookPhoneJob, once only (fleets/{id}/repeats/{repeatId}/made/{date}).
   Plain functions with no Firebase (rules-tests/repeat-jobs.test.mjs). */

const {ukParts} = require("./fleetTariffs");

const DAYS_AHEAD = 7;
const MAX_REPEATS = 200;
const MAX_CLOSED = 40;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * Whether text is a real date, "YYYY-MM-DD".
 * @param {*} v Text.
 * @return {boolean} A date.
 */
function isDate(v) {
  if (!DATE.test(String(v || ""))) return false;
  const d = new Date(`${v}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/**
 * The moment a UK clock shows a date and time (summer time included).
 * @param {string} date "YYYY-MM-DD".
 * @param {string} time "HH:MM".
 * @return {number} Milliseconds.
 */
function ukMs(date, time) {
  const [y, mo, d] = date.split("-").map(Number);
  const [h, mi] = time.split(":").map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  const offset = (ms) => {
    const p = ukParts(ms);
    const [py, pm, pd] = p.date.split("-").map(Number);
    return Date.UTC(py, pm - 1, pd) + p.minutes * 60000 -
      Math.floor(ms / 60000) * 60000;
  };
  let ms = wall - offset(wall);
  ms = wall - offset(ms);
  return ms;
}

/**
 * The day after, "YYYY-MM-DD".
 * @param {string} date "YYYY-MM-DD".
 * @param {number=} n Days on (1).
 * @return {string} The date.
 */
function addDays(date, n) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + (n === undefined ? 1 : n));
  return d.toISOString().slice(0, 10);
}

/**
 * Day of the week, Monday 1 to Sunday 7.
 * @param {string} date "YYYY-MM-DD".
 * @return {number} 1-7.
 */
function weekday(date) {
  const w = new Date(`${date}T12:00:00Z`).getUTCDay();
  return w === 0 ? 7 : w;
}

/**
 * Whether a date is in one of the closed periods.
 * @param {string} date "YYYY-MM-DD".
 * @param {Array<Object>} closed [{from, to}].
 * @return {?Object} The period, or null.
 */
function closedOn(date, closed) {
  return (closed || []).find((c) => c && c.from <= date &&
    date <= (c.to || c.from)) || null;
}

/**
 * Whether a repeat runs on a date, and if not, why.
 * @param {Object} r The repeat.
 * @param {string} date "YYYY-MM-DD".
 * @param {Array<Object>} closed The fleet's closed dates.
 * @param {?Set<string>} bankHolidays UK bank holidays.
 * @return {{runs: boolean, why: ?string}} The answer.
 */
function runsOn(r, date, closed, bankHolidays) {
  if (!r || r.active === false) return {runs: false, why: "paused"};
  if (!(r.weekdays || []).includes(weekday(date))) {
    return {runs: false, why: "not that day"};
  }
  if (r.startDate && date < r.startDate) {
    return {runs: false, why: "not started"};
  }
  if (r.endDate && date > r.endDate) return {runs: false, why: "ended"};
  if (r.skipClosed !== false) {
    const c = closedOn(date, closed);
    if (c) return {runs: false, why: c.name || "closed"};
  }
  if (r.skipBankHolidays !== false && bankHolidays &&
      bankHolidays.has(date)) {
    return {runs: false, why: "bank holiday"};
  }
  return {runs: true, why: null};
}

/**
 * The jobs a repeat needs from now to a week ahead: each date it runs on
 * whose pickup is still to come (at least 15 minutes away).
 * @param {Object} r The repeat.
 * @param {Array<Object>} closed The fleet's closed dates.
 * @param {?Set<string>} bankHolidays UK bank holidays.
 * @param {number} nowMs Now.
 * @param {number=} days How far ahead (7).
 * @return {Array<{date: string, pickupAtMs: number}>} The jobs.
 */
function jobsDue(r, closed, bankHolidays, nowMs, days) {
  const out = [];
  if (!r || r.active === false || !TIME.test(String(r.time || ""))) {
    return out;
  }
  const today = ukParts(nowMs).date;
  const ahead = days === undefined ? DAYS_AHEAD : days;
  for (let i = 0; i <= ahead; i++) {
    const date = addDays(today, i);
    if (!runsOn(r, date, closed, bankHolidays).runs) continue;
    const pickupAtMs = ukMs(date, r.time);
    if (pickupAtMs < nowMs + 15 * 60000) continue;
    out.push({date, pickupAtMs});
  }
  return out;
}

/**
 * The next few days a repeat runs, for the dashboard.
 * @param {Object} r The repeat.
 * @param {Array<Object>} closed Closed dates.
 * @param {?Set<string>} bankHolidays Bank holidays.
 * @param {number} nowMs Now.
 * @param {number} n How many.
 * @return {Array<string>} Dates.
 */
function nextDates(r, closed, bankHolidays, nowMs, n) {
  const out = [];
  let date = ukParts(nowMs).date;
  for (let i = 0; i < 400 && out.length < n; i++, date = addDays(date)) {
    if (runsOn(r, date, closed, bankHolidays).runs) out.push(date);
  }
  return out;
}

/**
 * A repeat from the form, checked. Throws an Error that says what to fix.
 * The price and the places are checked by the caller (fleet.js).
 * @param {Object} d From the form.
 * @return {Object} Clean fields.
 */
function cleanRepeat(d) {
  const time = String(d.time || "");
  if (!TIME.test(time)) throw new Error("Choose the pickup time.");
  const weekdays = [...new Set((Array.isArray(d.weekdays) ? d.weekdays : [])
      .map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 7))]
      .sort();
  if (!weekdays.length) throw new Error("Choose at least one day.");
  if (!isDate(d.startDate)) throw new Error("Choose the first day.");
  const endDate = d.endDate ? String(d.endDate) : null;
  if (endDate && !isDate(endDate)) {
    throw new Error("The last day is not a date.");
  }
  if (endDate && endDate < d.startDate) {
    throw new Error("The last day is before the first.");
  }
  const lead = d.leadMinutes === "" || d.leadMinutes === null ||
    d.leadMinutes === undefined ? null : Number(d.leadMinutes);
  if (lead !== null && (!Number.isInteger(lead) || lead < 0 || lead > 180)) {
    throw new Error("Send to drivers 0 to 180 minutes before.");
  }
  return {
    time, weekdays, startDate: String(d.startDate), endDate,
    leadMinutes: lead,
    collectBy: ["card", "account"].includes(d.collectBy) ? d.collectBy :
      "cash",
    notes: String(d.notes || "").trim().slice(0, 300),
    skipBankHolidays: d.skipBankHolidays !== false,
    skipClosed: d.skipClosed !== false,
    active: d.active !== false,
  };
}

/**
 * The fleet's closed dates from the form, checked.
 * @param {*} list [{from, to, name}].
 * @return {Array<Object>} Clean, in date order.
 */
function cleanClosed(list) {
  const rows = Array.isArray(list) ? list : [];
  if (rows.length > MAX_CLOSED) {
    throw new Error(`Up to ${MAX_CLOSED} closed periods.`);
  }
  return rows.map((c, i) => {
    const name = String((c && c.name) || "").trim().slice(0, 60);
    const from = String((c && c.from) || "");
    const to = String((c && c.to) || from);
    const label = name || `Period ${i + 1}`;
    if (!isDate(from)) throw new Error(`${label}: choose the first day.`);
    if (!isDate(to)) throw new Error(`${label}: choose the last day.`);
    if (to < from) {
      throw new Error(`${label}: the last day is before the first.`);
    }
    return {name, from, to};
  }).sort((a, b) => a.from.localeCompare(b.from));
}

module.exports = {DAYS_AHEAD, MAX_REPEATS, isDate, ukMs, addDays, weekday,
  closedOn, runsOn, jobsDue, nextDates, cleanRepeat, cleanClosed};
