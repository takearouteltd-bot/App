"use strict";

/* ======================================
   RETURN TRIPS (M&S, Dec 2026)

   "Take me to the airport, wait while I collect someone, and bring us
   back." The passenger books it as one trip in the app:

     returnTrip       true
     stops            every stop on the way, the LAST one being the place
                      they turn round at (the airport)
     dropoffLocation  the pickup again

   so a driver on an older app sees an ordinary trip with stops and can
   still do it.

   An office books one on the phone too (fleet.js bookPhoneJob): it gives the
   place they are going to as the drop-off with returnTrip true, and asPhone
   below turns that into the shape above.

   The price: the way out is an ordinary trip (class prices, each stop
   charged, minimum fare), and the way back is priced as a trip of its own
   at returnTrips.pricePercent of the normal price, with no stop charge and
   no minimum. 50% by default: M&S's own example, Redditch to Birmingham
   airport and back, was 30.30 out and about 15 back.

   Waiting at the turn: from the driver's "Arrived" there (returnArrivedAt)
   to "start the return" (returnLeftAt), free for returnTrips.freeMinutes,
   then returnTrips.ratePerMinute up to returnTrips.maxCharge. It is part of
   fare.waitingCharge with any waiting at the pickup. The terms are stamped
   on the ride at booking (returnWaitingPolicy, checkAppFare).

   config/app returnTrips.enabled 0 (the default) turns it off.

   Pure functions, tested in rules-tests/return-trip.test.mjs. The app's
   copies are utils/fares.js priceReturnTrip and utils/returnTrip.js.
   ====================================== */

const DEFAULTS = {enabled: 0, pricePercent: 50, freeMinutes: 5,
  ratePerMinute: 0.25, maxCharge: 10};

// The drop-off must be the pickup again, within this.
const SAME_PLACE_KM = 0.3;
// The driver must be this near the turn for its waiting to be charged.
// Wider than at a pickup: an airport's pin can be a long way from its
// drop-off zone or car park.
const TURN_LIMIT_M = 1500;

const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;

const toMs = (v) => {
  if (!v) return null;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (v instanceof Date) return v.getTime();
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * The return trip settings, with defaults.
 * @param {Object} raw config/app data.
 * @return {Object} {enabled, pricePercent, freeMinutes, ratePerMinute,
 *     maxCharge}
 */
function returnSettings(raw) {
  const set = (raw && raw.returnTrips) || {};
  const out = {};
  Object.keys(DEFAULTS).forEach((k) => {
    const v = set[k] === null || set[k] === undefined || set[k] === "" ? NaN :
      Number(set[k]);
    out[k] = Number.isFinite(v) && v >= 0 ? v : DEFAULTS[k];
  });
  out.enabled = out.enabled === 1 ? 1 : 0;
  out.pricePercent = Math.min(100, out.pricePercent);
  return out;
}

/**
 * How many stops the driver has reached, never more than there are.
 * @param {Object} ride Ride data.
 * @return {number}
 */
function stopsDone(ride) {
  const all = Array.isArray(ride.stops) ? ride.stops.length : 0;
  return Math.min(all,
      Math.max(0, Math.floor(Number(ride.stopsCompleted) || 0)));
}

/**
 * Still on the way out: the drop-off is the pickup, so being near it says
 * nothing until the turn has been reached.
 * @param {Object} ride Ride data.
 * @return {boolean}
 */
function onWayOut(ride) {
  return Boolean(ride) && ride.returnTrip === true &&
    Array.isArray(ride.stops) && stopsDone(ride) < ride.stops.length;
}

/**
 * Where a return trip turns round: its last stop.
 * @param {Object} ride Ride data.
 * @return {?Object} The place, or null.
 */
function turnPoint(ride) {
  return ride && ride.returnTrip === true && Array.isArray(ride.stops) &&
    ride.stops.length ? ride.stops[ride.stops.length - 1] : null;
}

/**
 * Where a trip goes, in words: a return trip ends at its own pickup, so it
 * says the place it turns round at.
 * @param {Object} ride Ride data.
 * @return {string} Address, or "".
 */
function endAddress(ride) {
  const turn = turnPoint(ride);
  return turn ? `${turn.address || "Stop"}, then back` :
    (ride && ride.dropoffLocation && ride.dropoffLocation.address) || "";
}

/**
 * The route fields of a phone booking. The office gives where they are going
 * as the drop-off; on a return trip that is the last stop, and the drop-off
 * is the pickup again.
 * @param {boolean} isReturn Out and back.
 * @param {Object} pickup Point.
 * @param {Array<Object>} stops Points on the way there.
 * @param {Object} to Where they are going.
 * @return {Object} {returnTrip, stops, dropoff}
 */
function asPhone(isReturn, pickup, stops, to) {
  return isReturn ?
    {returnTrip: true, stops: stops.concat([to]), dropoff: pickup} :
    {returnTrip: false, stops, dropoff: to};
}

/**
 * Why a booking is not a return trip we can take, or null.
 * @param {Object} ride Ride data.
 * @param {Object} raw config/app data.
 * @param {function} distanceKm Distance helper.
 * @return {?string} "off" or "bad_route".
 */
function returnRefusal(ride, raw, distanceKm) {
  if (returnSettings(raw).enabled !== 1) return "off";
  const home = distanceKm(ride.pickupLocation, ride.dropoffLocation);
  return turnPoint(ride) && home <= SAME_PLACE_KM ? null : "bad_route";
}

/**
 * Puts the way back on the fare for the way out.
 * @param {Object} out fareFor's fare for the way out.
 * @param {Object} back fareFor's fare for the way back, stops 0.
 * @param {number} percent returnTrips.pricePercent.
 * @return {Object} The whole trip's fare.
 */
function withReturn(out, back, percent) {
  const surge = Number(back.surgeMultiplier) || 1;
  const returnFare = r2((back.baseFare + back.distanceFare + back.timeFare) *
    surge * percent / 100);
  const subtotal = r2(out.subtotal + returnFare);
  const vat = r2(subtotal * out.vatPercent / 100);
  return Object.assign({}, out, {
    returnFare,
    returnMiles: back.distanceInMiles,
    returnPercent: percent,
    // The way back's part of the price, for a trip that ends early.
    returnShare: subtotal > 0 ?
      Math.round(returnFare / subtotal * 10000) / 10000 : 0,
    distanceInMiles:
      Math.round((out.distanceInMiles + back.distanceInMiles) * 10) / 10,
    subtotal, vat, total: r2(subtotal + vat),
  });
}

/**
 * The part of the agreed fare due for a share of the journey. On an
 * ordinary trip that is the share itself. On a return trip the way out and
 * the way back cost different amounts: someone who stays at the airport
 * owes the way out in full, not half of the two.
 * @param {Object} ride Ride data.
 * @param {number} share 0 to 1 of the whole way, out and back.
 * @param {number} outPart 0 to 1: how much of the whole way is the way out.
 * @return {number} 0 to 1 of the agreed fare.
 */
function farePart(ride, share, outPart) {
  const back = Number(ride.fare && ride.fare.returnShare);
  if (ride.returnTrip !== true || !Number.isFinite(back) || back < 0 ||
      back >= 1 || !(outPart > 0 && outPart < 1)) {
    return share;
  }
  return share <= outPart ? (1 - back) * share / outPart :
    (1 - back) + back * (share - outPart) / (1 - outPart);
}

/**
 * The charge for waiting at the turn.
 * @param {Object} ride Ride data.
 * @return {number} Pounds.
 */
function returnWaiting(ride) {
  if (!ride || ride.returnTrip !== true || !ride.returnWaitingPolicy) return 0;
  // The server could not confirm the driver was there (arrivalCheck.js).
  if (ride.returnWaitCheck && ride.returnWaitCheck.ok === false) return 0;
  const from = toMs(ride.returnArrivedAt);
  // Never left: the trip ended there. Completed back home without "start
  // the return" being pressed, nobody knows how much of it was waiting.
  const to = toMs(ride.returnLeftAt) ||
    (ride.completedAwayFromDropoff === true ? toMs(ride.completedAt) : null);
  if (!from || !to) return 0;
  const p = returnSettings({returnTrips: ride.returnWaitingPolicy});
  const minutes = Math.max(0, to - from) / 60000;
  const paid = Math.max(0, Math.ceil(minutes - p.freeMinutes));
  return r2(Math.min(paid * p.ratePerMinute, p.maxCharge));
}

module.exports = {returnSettings, returnRefusal, withReturn, farePart,
  returnWaiting, turnPoint, onWayOut, endAddress, asPhone, SAME_PLACE_KM,
  TURN_LIMIT_M};
