"use strict";

/* ======================================
   WAS THE DRIVER REALLY AT THE PICKUP?

   "Arrived" is the driver's own tap, and it starts money: the waiting
   charge, the fee when the passenger cancels after arrival, and the fee for
   a no-show. The app only lets a driver tap it near the pickup, but a
   tampered app could tap it from anywhere. So when a ride turns "arrived",
   the server measures how far the driver's last position (drivers/{id}
   location, kept fresh by the phone during a job) was from the pickup, and
   records it on the ride:

     arrivalCheck  {ok, distanceM, locationAgeS, limitM, reportedAwayM,
                    checkedAt}

   ok false (too far away, or no recent position to go by) means none of
   those charges are made (computeWaitingCharge and cancellationFee in
   index.js); the trip itself carries on as normal. A ride with no
   arrivalCheck (arrived before this check existed) is charged as before.
   Only the server writes arrivalCheck (firestore.rules).

   The limit is config/app cancellation.arriveRadiusM (default 300 m): GPS in
   town is often 50-100 m out, and pickups are often a street or a car park
   away from the pin.
   ====================================== */

const {returnSettings, turnPoint, TURN_LIMIT_M} = require("./returnTrip");

const DEFAULT_LIMIT_M = 300;
// A position older than this proves nothing about where the driver is now.
const FRESH_MS = 3 * 60 * 1000;

const toMs = (v) => (v && typeof v.toMillis === "function" ? v.toMillis() :
  Number.isFinite(Number(v)) && v !== null && v !== "" ? Number(v) : 0);

/**
 * The check for one arrival.
 * @param {Object} ride Ride after turning "arrived".
 * @param {Object} driver The driver's record (location, lastUpdated).
 * @param {number} limitM Allowed distance in metres.
 * @param {function} distanceKm Distance helper (index.js).
 * @param {number} now Time of the check in ms.
 * @return {Object} arrivalCheck without checkedAt.
 */
function judgeArrival(ride, driver, limitM, distanceKm, now) {
  const updated = toMs(driver && driver.lastUpdated);
  const ageMs = updated ? Math.max(0, now - updated) : null;
  const km = driver && ageMs !== null && ageMs <= FRESH_MS ?
    distanceKm(driver.location, ride.pickupLocation) : Infinity;
  const distanceM = Number.isFinite(km) ? Math.round(km * 1000) : null;
  const away = Number(ride.arrivedAwayFromPickupM);
  return {
    ok: distanceM !== null && distanceM <= limitM,
    distanceM,
    locationAgeS: ageMs === null ? null : Math.round(ageMs / 1000),
    limitM,
    reportedAwayM: Number.isFinite(away) ? away : null,
  };
}

/**
 * True when the server checked this arrival and could not confirm it, so
 * nothing that depends on the driver being there may be charged.
 * @param {Object} ride Ride data.
 * @return {boolean}
 */
function arrivalUnconfirmed(ride) {
  return Boolean(ride && ride.arrivalCheck && ride.arrivalCheck.ok === false &&
    // A check made for an earlier driver says nothing about this one.
    (!ride.arrivalCheck.driverId ||
      ride.arrivalCheck.driverId === ride.driverId));
}

module.exports = ({functions, db, loadAppConfig, distanceKm, sendPush}) => {
  const {FieldValue} = require("firebase-admin/firestore");

  /**
   * The driver says they have reached the far end of a return trip
   * (returnTrip.js): the same check, and the passenger is told that waiting
   * has started, as they are walking away from the car.
   * @param {Object} snap Ride snapshot.
   * @return {Promise<null>}
   */
  async function checkTurn(snap) {
    const ride = snap.data();
    const turn = turnPoint(ride);
    if (!turn || !ride.driverId || ride.returnWaitCheck) return null;
    const driver = await db.collection("drivers").doc(ride.driverId).get();
    const check = judgeArrival({pickupLocation: turn}, driver.data() || {},
        TURN_LIMIT_M, distanceKm, Date.now());
    await snap.ref.update({
      returnWaitCheck: {...check, driverId: ride.driverId,
        checkedAt: FieldValue.serverTimestamp()},
    });
    if (!check.ok) {
      console.warn("Return trip: turn not confirmed", snap.id, ride.driverId,
          JSON.stringify(check));
      return null;
    }
    const p = returnSettings({returnTrips: ride.returnWaitingPolicy});
    // A phone customer who also has the app is told there, as for the rest
    // of their booking (fleet.js notifyAppCaller).
    const uid = ride.riderId || (ride.customer && ride.customer.riderId);
    if (sendPush && uid) {
      await sendPush([uid], {
        channelId: "trip-updates",
        data: {type: ride.riderId ? "trip" : "fleet_booking",
          rideId: snap.id},
        title: "Your driver is waiting for you",
        body: p.ratePerMinute > 0 && p.maxCharge > 0 ?
          `The first ${p.freeMinutes} minutes are free, then waiting is ` +
          "added to your fare. Come back to the car when you're ready." :
          "Come back to the car when you're ready to go home.",
      }).catch(() => null);
    }
    return null;
  }

  const checkDriverArrival = functions.firestore.document("rides/{rideId}")
      .onUpdate(async (change) => {
        const before = change.before.data() || {};
        const after = change.after.data() || {};
        // Back out to other drivers: the last driver's check goes with them
        // (audit 13 Dec 2026), so the next driver's arrival is checked.
        if (["searching", "dispatching"].includes(after.status) &&
            after.arrivalCheck) {
          await change.after.ref.update({arrivalCheck: FieldValue.delete()})
              .catch(() => null);
          return null;
        }
        if (!before.returnArrivedAt && after.returnArrivedAt) {
          return checkTurn(change.after);
        }
        if (before.status === "arrived" || after.status !== "arrived" ||
            !after.driverId || (after.arrivalCheck &&
              after.arrivalCheck.driverId === after.driverId)) {
          return null;
        }
        const [cfg, driverSnap] = await Promise.all([
          loadAppConfig().catch(() => ({})),
          db.collection("drivers").doc(after.driverId).get(),
        ]);
        const set = Number(cfg && cfg.cancellation &&
          cfg.cancellation.arriveRadiusM);
        const limitM = set > 0 ? set : DEFAULT_LIMIT_M;
        const check = judgeArrival(after, driverSnap.data() || {}, limitM,
            distanceKm, Date.now());
        await change.after.ref.update({
          arrivalCheck: {...check, driverId: after.driverId,
            checkedAt: FieldValue.serverTimestamp()},
        });
        if (!check.ok) {
          console.warn("Arrival not confirmed", change.after.id,
              after.driverId, JSON.stringify(check));
        }
        return null;
      });

  return {functions: {checkDriverArrival}};
};

module.exports.judgeArrival = judgeArrival;
module.exports.arrivalUnconfirmed = arrivalUnconfirmed;
module.exports.DEFAULT_LIMIT_M = DEFAULT_LIMIT_M;
