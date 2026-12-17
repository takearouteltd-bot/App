"use strict";

const {passengerName} = require("./driverName");

/* What a passenger may know about their driver, copied onto the ride when a
   driver takes it (rides/{id}.driverCard, server only): name, photo, car,
   plate, car type and rating. The name is the display name an admin set,
   else the first name (driverName.js). The passenger's app shows it during
   and after the trip, so it no longer reads the driver's own record, which
   also holds where the driver is at every moment (audit 13 Dec 2026, M13).
   During the trip the passenger may still read the driver's record for the
   car's position (firestore.rules, drivers get). */

/**
 * The card for a driver record.
 * @param {Object} d drivers/{id} data.
 * @return {Object} driverCard.
 */
function cardOf(d) {
  const first = passengerName(d, "Driver");
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  return {
    name: first,
    photo: typeof d.profileImage === "string" ? d.profileImage :
      (typeof d.selfieUrl === "string" ? d.selfieUrl : null),
    car: [d.vehicleColor, d.makeModel].filter((x) => typeof x === "string" &&
      x.trim()).join(" ").slice(0, 80),
    registration: d.registrationNumber ?
      String(d.registrationNumber).toUpperCase().slice(0, 12) : "",
    vehicleType: typeof d.vehicleType === "string" ? d.vehicleType : null,
    rating: num(d.rating),
    ratingCount: num(d.ratingCount),
  };
}

module.exports = ({functions, db}) => {
  const setDriverCard = functions.firestore.document("rides/{rideId}")
      .onWrite(async (change) => {
        const after = change.after.exists ? change.after.data() : null;
        if (!after || !after.driverId) return null;
        const card = after.driverCard;
        if (card && card.driverId === after.driverId) return null;
        const snap = await db.collection("drivers").doc(after.driverId).get();
        await change.after.ref.update({
          driverCard: Object.assign({driverId: after.driverId},
              cardOf(snap.exists ? snap.data() : {})),
        }).catch((e) => console.error("driverCard", change.after.id,
            e.message));
        return null;
      });
  return {functions: {setDriverCard}};
};

module.exports.cardOf = cardOf;
