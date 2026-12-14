"use strict";

/* ======================================
   A PHONE CUSTOMER'S NUMBER, KEPT OFF THE JOB

   A phone job's driver reads the whole ride (rides/{id}); Firestore cannot
   hide one field from them. So the customer's number is not on the ride:

     rides/{id}.customer       {name, phone: "•••667", hasPhone: true,
                                phoneRev, riderId}
                               phone is only the last three digits, so the
                               driver's app (which shows Call when there is
                               a number) and any old version keep working;
                               calls go through the server (startMaskedCall).
     rideContacts/{rideId}     {phone, prevPhone, fleetId, driverFleetId,
                                createdAt}
                               the real number, for admins and the staff of
                               the ride's fleet or the driver's fleet
                               (firestore.rules), as for the ride itself.
                               Written by the server only.

   phoneRev goes up by one when the office changes the number
   (editFleetBooking), and prevPhone keeps the one before, so the journey
   prices on the customer's card follow the change (keepJourneyPrices).

   Rides booked before this kept the full number on the ride:
   customerPhone() still reads it there, and qa/migrate-customer-phones.mjs
   moves them. The ride trigger below also moves any full number that
   reaches a ride some other way.
   ====================================== */

const E164 = /^\+[1-9][0-9]{7,14}$/;

/**
 * Milliseconds from a Firestore time, a Date, a number or text; 0 if none.
 * @param {*} t Time.
 * @return {number}
 */
function toMs(t) {
  if (!t) return 0;
  if (typeof t.toMillis === "function") return t.toMillis();
  const n = t instanceof Date ? t.getTime() :
    typeof t === "number" ? t : Date.parse(t);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Whether a value is a full phone number (as opposed to the masked tail).
 * @param {*} v Value.
 * @return {boolean}
 */
function isFullNumber(v) {
  return typeof v === "string" && E164.test(v);
}

/**
 * The tail a driver may see.
 * @param {string} phone E.164.
 * @return {string} e.g. "•••667".
 */
function maskPhone(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  return digits ? `•••${digits.slice(-3)}` : "";
}

/**
 * The ride's customer with the number taken out.
 * @param {Object} customer {name, phone, ...}.
 * @param {number} rev phoneRev to record.
 * @return {Object} Customer as the ride keeps it.
 */
function rideCustomer(customer, rev) {
  const c = Object.assign({}, customer || {});
  const phone = c.phone;
  if (isFullNumber(phone)) {
    c.phone = maskPhone(phone);
    c.hasPhone = true;
  } else if (!c.phone) {
    c.phone = "";
    c.hasPhone = false;
  }
  c.phoneRev = rev || 0;
  return c;
}

module.exports = ({functions, db}) => {
  const {FieldValue} = require("firebase-admin/firestore");
  const contacts = db.collection("rideContacts");

  /**
   * The contact record for a new or changed booking.
   * @param {string} phone E.164.
   * @param {Object} ride The ride (fleetId, driverFleetId).
   * @param {?string} prevPhone The number before a change.
   * @return {Object} rideContacts document.
   */
  function contactDoc(phone, ride, prevPhone) {
    return {
      phone,
      prevPhone: prevPhone || null,
      fleetId: typeof ride.fleetId === "string" ? ride.fleetId : null,
      driverFleetId: typeof ride.driverFleetId === "string" ?
        ride.driverFleetId : null,
      createdAt: (ride.timestamps && ride.timestamps.createdAt) ||
        FieldValue.serverTimestamp(),
    };
  }

  /**
   * The customer's full number for a ride, or null.
   * @param {string} rideId Ride.
   * @param {Object} ride Ride data.
   * @return {Promise<?string>} E.164.
   */
  async function customerPhone(rideId, ride) {
    const onRide = ride && ride.customer && ride.customer.phone;
    if (isFullNumber(onRide)) return onRide;
    if (!ride || !ride.customer || ride.customer.hasPhone !== true) {
      return null;
    }
    const snap = await contacts.doc(rideId).get().catch(() => null);
    const phone = snap && snap.exists ? snap.data().phone : null;
    return isFullNumber(phone) ? phone : null;
  }

  /**
   * Both numbers a ride trigger needs: the one now, and the one the
   * "before" side of the change had.
   * @param {string} rideId Ride.
   * @param {Object} before Ride before.
   * @param {Object} after Ride after.
   * @return {Promise<Object>} {was, now} E.164 or null.
   */
  async function phonesForChange(rideId, before, after) {
    const fullBefore = before && before.customer &&
      isFullNumber(before.customer.phone) ? before.customer.phone : null;
    const fullAfter = after && after.customer &&
      isFullNumber(after.customer.phone) ? after.customer.phone : null;
    if (fullBefore && fullAfter) return {was: fullBefore, now: fullAfter};
    const snap = await contacts.doc(rideId).get().catch(() => null);
    const c = snap && snap.exists ? snap.data() : {};
    const now = fullAfter || c.phone || null;
    const revOf = (r) => (r && r.customer && r.customer.phoneRev) || 0;
    const was = fullBefore || (revOf(before) === revOf(after) ? now :
      c.prevPhone || null);
    return {was, now};
  }

  /**
   * Rides booked for a number, newest first when asked.
   * @param {string} phone E.164.
   * @param {Object} opts {fleetId, limit, newest}.
   * @return {Promise<Array>} [{id, data}] of rides that still exist.
   */
  async function ridesForNumber(phone, opts = {}) {
    let q = contacts.where("phone", "==", phone);
    if (opts.fleetId) q = q.where("fleetId", "==", opts.fleetId);
    if (opts.newest) q = q.orderBy("createdAt", "desc");
    const snap = await q.limit(opts.limit || 50).get();
    const refs = snap.docs.map((d) => db.collection("rides").doc(d.id));
    const rides = refs.length ? await db.getAll(...refs) : [];
    // Rides from before the move still have the number on them.
    let old = {docs: []};
    if (!opts.skipOld) {
      let oq = db.collection("rides").where("customer.phone", "==", phone);
      if (opts.fleetId) oq = oq.where("fleetId", "==", opts.fleetId);
      old = await oq.limit(opts.limit || 50).get();
    }
    const seen = new Set();
    return [...rides.filter((s) => s.exists), ...old.docs]
        .filter((s) => !seen.has(s.id) && seen.add(s.id))
        .map((s) => ({id: s.id, data: s.data()}));
  }

  /**
   * Writes a booking's customer: the ride gets the masked one, the
   * contact record the number. For use in a batch or transaction.
   * @param {Object} writer Batch or transaction.
   * @param {Object} rideRef Ride.
   * @param {Object} ride The ride data being written (fleetId etc.).
   * @param {?string} phone E.164 or null.
   * @param {?string} prevPhone The number before, for a change.
   */
  function writeContact(writer, rideRef, ride, phone, prevPhone) {
    const ref = contacts.doc(rideRef.id);
    if (isFullNumber(phone)) {
      writer.set(ref, contactDoc(phone, ride, prevPhone), {merge: true});
    }
  }

  /* Keeps rideContacts in step with its ride: the fleet that may read it
     (driverFleetId changes when another fleet's driver takes a network
     job), and moves any full number that reaches a ride off it. */
  const syncRideContact = functions.firestore.document("rides/{rideId}")
      .onWrite(async (change, context) => {
        const after = change.after.exists ? change.after.data() : null;
        const rideId = context.params.rideId;
        if (!after) return null;
        const c = after.customer;
        if (c && isFullNumber(c.phone)) {
          const batch = db.batch();
          batch.set(contacts.doc(rideId), contactDoc(c.phone, after, null),
              {merge: true});
          batch.update(change.after.ref, {
            customer: rideCustomer(c, c.phoneRev || 0)});
          await batch.commit();
          return null;
        }
        const before = change.before.exists ? change.before.data() : {};
        if (!c || c.hasPhone !== true) return null;
        if ((before.fleetId || null) === (after.fleetId || null) &&
            (before.driverFleetId || null) === (after.driverFleetId || null)) {
          return null;
        }
        await contacts.doc(rideId).set({
          fleetId: typeof after.fleetId === "string" ? after.fleetId : null,
          driverFleetId: typeof after.driverFleetId === "string" ?
            after.driverFleetId : null,
        }, {merge: true});
        return null;
      });

  /* Daily: a customer's number is kept with a finished trip for 30 days,
     then deleted (audit 13 Dec 2026). The office's contact card for the
     customer is theirs to keep or delete; this is the copy on each trip. */
  const KEEP_DAYS = 30;
  const purgeRideContacts = functions.pubsub.schedule("every day 04:10")
      .timeZone("Europe/London").onRun(async () => {
        const cutoff = new Date(Date.now() - KEEP_DAYS * 86400000);
        let removed = 0;
        let kept = 0;
        let last = null;
        for (let round = 0; round < 20; round++) {
          let q = contacts.where("createdAt", "<", cutoff)
              .orderBy("createdAt");
          if (last) q = q.startAfter(last);
          const snap = await q.limit(300).get();
          if (snap.empty) break;
          const rides = await db.getAll(...snap.docs.map((d) =>
            db.collection("rides").doc(d.id)));
          const batch = db.batch();
          rides.forEach((r, i) => {
            const data = r.exists ? r.data() : null;
            const endedMs = data ? Math.max(
                toMs(data.completedAt), toMs(data.cancelledAt)) : 0;
            // Gone, or ended over 30 days ago. A trip booked far ahead
            // keeps its number until it has run.
            if (!data || (["completed", "cancelled", "canceled"]
                .includes(data.status) &&
                endedMs < cutoff.getTime())) {
              batch.delete(snap.docs[i].ref);
              removed++;
            } else {
              kept++;
            }
          });
          await batch.commit();
          last = snap.docs[snap.docs.length - 1];
          if (snap.size < 300) break;
        }
        console.log("Ride contacts removed", removed, "kept", kept);
        return null;
      });

  return {
    customerPhone, phonesForChange, ridesForNumber, writeContact,
    functions: {syncRideContact, purgeRideContacts},
  };
};

module.exports.isFullNumber = isFullNumber;
module.exports.maskPhone = maskPhone;
module.exports.rideCustomer = rideCustomer;
