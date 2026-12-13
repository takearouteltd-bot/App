/* Record ids that come from the apps (audit 13 Dec 2026, C1).

   Callables open records by an id the app sends, e.g.
   db.collection("rides").doc(data.rideId). The Firestore SDK reads a
   slash in that id as a path, so "RIDE/messages/M1" opens a chat message
   the caller wrote, and the function would trust its fields as if it were
   the ride: the way in for charging someone else's card.

   Two layers:
   - safeId / idOf: the check, used where a callable reads its ids.
   - guardDocIds: every collection(...).doc(id) on the server refuses an id
     with a slash, so a callable that forgets the check still cannot be
     led into a sub-collection. Server code never passes a path to
     collection().doc(); it uses db.doc(path) or .collection() for that. */
const {CollectionReference} = require("firebase-admin/firestore");
const {HttpsError} = require("firebase-functions").https;

/**
 * Whether a value can be one record's id: a string with no slash, not "."
 * or "..", and not one of Firestore's reserved "__name__" ids.
 * @param {*} value Anything.
 * @param {number=} max Longest allowed (default 200, what any app id is).
 * @return {boolean}
 */
function safeId(value, max = 200) {
  return typeof value === "string" && value.length > 0 &&
    value.length <= max && !value.includes("/") && value !== "." &&
    value !== ".." && !/^__.*__$/.test(value);
}

/**
 * A record id from an app request, or an invalid-argument error.
 * @param {*} value The id the app sent.
 * @param {string} what What it is, for the error ("trip", "driver").
 * @return {string} The id.
 */
function idOf(value, what) {
  if (!safeId(value)) {
    throw new HttpsError("invalid-argument", `That ${what || "id"} isn't ` +
      "valid.");
  }
  return value;
}

let guarded = false;

/**
 * Makes collection(...).doc(id) refuse an id with a slash, server-wide.
 * doc() with no argument (a new auto id) is untouched. Safe to call more
 * than once.
 */
function guardDocIds() {
  if (guarded) return;
  guarded = true;
  const original = CollectionReference.prototype.doc;
  CollectionReference.prototype.doc = function(...args) {
    // 1500: Firestore's own limit, for the server's longer ids.
    if (args.length > 0 && !safeId(args[0], 1500)) {
      throw new HttpsError("invalid-argument", "That id isn't valid.");
    }
    return original.apply(this, args);
  };
}

/**
 * Whether a Stripe PaymentIntent was placed by the server for this ride:
 * payments/{id} is server-written and records the ride it belongs to.
 * Anything that charges, raises or releases a ride's card hold checks this
 * first, so a ride can never be pointed at another trip's card.
 * @param {Object} db Firestore.
 * @param {string} paymentIntentId Stripe PaymentIntent id.
 * @param {string} rideId Ride id.
 * @return {Promise<boolean>}
 */
async function paymentIsForRide(db, paymentIntentId, rideId) {
  if (!safeId(paymentIntentId) || !safeId(rideId)) return false;
  const snap = await db.collection("payments").doc(paymentIntentId).get()
      .catch(() => null);
  return Boolean(snap && snap.exists && snap.data().rideId === rideId);
}

module.exports = {safeId, idOf, guardDocIds, paymentIsForRide};
