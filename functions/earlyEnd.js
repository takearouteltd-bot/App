"use strict";

const {farePart, onWayOut} = require("./returnTrip");

/* The fare for a trip that ended before its drop-off (passenger ended it,
   or the driver completed it away from the drop-off). Pure, so it is
   tested on its own (rules-tests/early-end.test.mjs). */

/**
 * Kilometres between two points (haversine).
 * @param {Object} a {latitude, longitude}.
 * @param {Object} b {latitude, longitude}.
 * @return {number}
 */
function distanceKm(a, b) {
  if (!a || !b || typeof a.latitude !== "number" ||
      typeof b.latitude !== "number") {
    return Infinity;
  }
  const toRad = (d) => d * Math.PI / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.latitude)) *
    Math.cos(toRad(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/**
 * Milliseconds from a Firestore Timestamp, Date or number.
 * @param {*} ts Time.
 * @return {?number}
 */
function toMillis(ts) {
  if (!ts) return null;
  if (typeof ts.toMillis === "function") return ts.toMillis();
  if (ts instanceof Date) return ts.getTime();
  const n = Number(ts);
  return Number.isFinite(n) ? n : null;
}

/**
 * The fare for a trip that ended early: the agreed fare times the share of
 * the journey done. The journey is the planned route as straight legs,
 * pickup, each stop, drop-off, so a trip with stops or one that comes back
 * near its start is measured along the way it goes, not by the gap between
 * pickup and drop-off (audit 13 Dec 2026, H8: a round trip ended at its
 * far point cost the minimum fare). What is left is the straight line from
 * where the car ended to the next stop not yet made, then the legs after
 * it. Without a position for the car, the share of the planned trip time
 * that has passed is used instead. Never below the minimum fare and never
 * above the agreed fare. Waiting time is added later by
 * chargeOnRideCompletion, as for any completed trip. A return trip's way out
 * and way back are priced differently (returnTrip.js farePart).
 * @param {Object} ride Ride document.
 * @param {Object} endPoint {latitude, longitude} where the trip ended.
 * @param {number} minimumFare Minimum fare from config/app.
 * @param {number} now Time the trip ended, in ms.
 * @param {number=} leftKm Distance still to go, if already known (the
 *     driver's app records it when ending away from the drop-off); only
 *     used without a position for the car.
 * @return {{total: number, fullTotal: number, percent: number}} Fare.
 */
function endedEarlyFare(ride, endPoint, minimumFare, now = Date.now(),
    leftKm = null) {
  const fullTotal = Number(ride.fare && ride.fare.total) || 0;
  const point = (p) => p && Number.isFinite(Number(p.latitude)) &&
    Number.isFinite(Number(p.longitude)) ?
    {latitude: Number(p.latitude), longitude: Number(p.longitude)} : null;
  const stops = (Array.isArray(ride.stops) ? ride.stops : []).map(point)
      .filter(Boolean);
  const way = [point(ride.pickupLocation), ...stops,
    point(ride.dropoffLocation)];
  const legs = [];
  for (let i = 1; i < way.length; i++) {
    legs.push(distanceKm(way[i - 1], way[i]));
  }
  const whole = legs.reduce((a, b) => a + b, 0);
  const done = Math.min(stops.length,
      Math.max(0, Math.floor(Number(ride.stopsCompleted) || 0)));
  const end = point(endPoint);
  let left = null;
  if (end && Number.isFinite(whole)) {
    // From the car to the next stop not made yet, then every leg after it.
    left = distanceKm(end, way[done + 1]) +
      legs.slice(done + 1).reduce((a, b) => a + b, 0);
  } else if (Number.isFinite(Number(leftKm)) && leftKm !== null &&
      !onWayOut(ride)) {
    left = Number(leftKm);
  }
  const started = toMillis(ride.startedAt);
  const plannedMin = Number(ride.route && ride.route.durationMinutes);
  let share = 1;
  if (Number.isFinite(whole) && whole > 0.05 && Number.isFinite(left)) {
    share = 1 - left / whole;
  } else if (started && plannedMin > 0) {
    share = (now - started) / (plannedMin * 60000);
  }
  share = Math.min(1, Math.max(0, share));
  const floor = Math.min(minimumFare, fullTotal);
  const outPart = whole > 0 ? 1 - legs[legs.length - 1] / whole : 0;
  const total = Math.min(fullTotal, Math.max(floor,
      fullTotal * farePart(ride, share, outPart)));
  return {
    total: Math.round(total * 100) / 100,
    fullTotal,
    percent: Math.round(share * 100),
  };
}

module.exports = {endedEarlyFare};
