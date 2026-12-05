/* ======================================
   DRIVER MEMBERSHIP ON / OFF (Dec 2026)

   The owners moved from a monthly driver membership to a fee per ride
   (platformFee.js), so the membership can be switched off for everyone:
   dashboard Settings > Driver subscription, config/app.subscription.enabled
   (1 on, the default; 0 off).

   Switched OFF (applyMembershipSwitch, on the config change):
     every approved driver who pays their own membership gets it free, in
     the same shape as an admin's free membership (paymentMethod
     "admin_granted"), so every build of the app lets them go online and
     shows "nothing to pay". It is marked grantReason "membership_off".
     What they had is kept in subscriptionBeforeOff. Nothing is collected
     and nothing is wiped: old debts are set aside.
     A driver approved later gets the same when they press Activate
     (activateDriverMembership). Drivers whose fleet pays, and drivers an
     admin made free one by one, are left as they are.

   Switched back ON:
     each driver made free by the switch gets their own plan back, billed
     from the next morning's run (renewDriverMemberships). A debt for months
     they drove (they had paid before) comes back with it; a first month
     never paid is dropped, as a first period that never started always is
     (they could not go online, so never drove on it). A driver with no plan
     before activates one like any new driver.
====================================== */

const ownPlan = (sub) => !sub || !sub.paymentMethod ||
  sub.paymentMethod === "wallet_deduction";

/**
 * Whether the driver membership is switched on.
 * @param {Object} raw config/app data.
 * @return {boolean} On (the default).
 */
function membershipOn(raw) {
  const s = raw && raw.subscription;
  if (!s || s.enabled === undefined || s.enabled === null || s.enabled === "") {
    return true;
  }
  return Number(s.enabled) !== 0;
}

/**
 * Whether a driver's membership was made free by the switch.
 * @param {Object} sub Subscription.
 * @return {boolean} Free because membership is off.
 */
function freeBySwitch(sub) {
  return Boolean(sub && sub.paymentMethod === "admin_granted" &&
    sub.grantReason === "membership_off");
}

module.exports = ({functions, db, sendPush}) => {
  const {FieldValue, Timestamp} = require("firebase-admin/firestore");

  /**
   * The fields that make a driver's membership free while it is off.
   * @param {Object} driver Driver data.
   * @return {Object} Fields to write.
   */
  function freeFields(driver) {
    const sub = driver.subscription || null;
    return {
      subscription: {
        status: "active", tier: "granted", amount: 0,
        paymentMethod: "admin_granted", grantReason: "membership_off",
        debtAmount: 0, lastPaidAt: FieldValue.serverTimestamp(),
        graceUntil: null, nextBillingDate: null,
        grantedBy: "Membership switched off",
        activatedAt: FieldValue.serverTimestamp(),
      },
      subscriptionBeforeOff: sub && sub.status ? sub : FieldValue.delete(),
      onboardingComplete: true,
    };
  }

  /**
   * The fields that give a driver their own plan back when membership is
   * switched on again.
   * @param {Object} driver Driver data.
   * @return {Object} Fields to write.
   */
  function restoreFields(driver) {
    const before = driver.subscriptionBeforeOff;
    if (!before || !ownPlan(before) || !before.status) {
      return {
        subscription: FieldValue.delete(),
        subscriptionBeforeOff: FieldValue.delete(),
      };
    }
    const paidBefore = Boolean(before.lastPaidAt);
    const debt = paidBefore ? Number(before.debtAmount) || 0 : 0;
    const ended = before.status === "expired" ||
      before.status === "cancelled";
    const sub = Object.assign({}, before, {
      status: ended ? before.status : "active",
      debtAmount: Math.round(debt * 100) / 100,
      graceUntil: null,
      // Billed from the next run, at today's price for their plan.
      nextBillingDate: ended ? (before.nextBillingDate || null) :
        Timestamp.now(),
      paymentMethod: "wallet_deduction",
    });
    delete sub.nextTier;
    return {subscription: sub, subscriptionBeforeOff: FieldValue.delete()};
  }

  /**
   * Switches one driver. Returns true when something changed.
   * @param {FirebaseFirestore.DocumentReference} ref Driver.
   * @param {boolean} on Membership on.
   * @return {Promise<boolean>} Changed.
   */
  async function switchDriver(ref, on) {
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return false;
      const driver = snap.data();
      const sub = driver.subscription || null;
      if (on) {
        if (!freeBySwitch(sub)) return false;
        tx.update(ref, restoreFields(driver));
        return true;
      }
      if (driver.approved !== true || !ownPlan(sub)) return false;
      tx.update(ref, freeFields(driver));
      return true;
    });
  }

  /**
   * Switches every driver to match the setting.
   * @param {boolean} on Membership on.
   * @return {Promise<Array<string>>} Drivers changed.
   */
  async function applyToAll(on) {
    const changed = [];
    const drivers = on ?
      await db.collection("drivers")
          .where("subscription.grantReason", "==", "membership_off")
          .select().get() :
      await db.collection("drivers").where("approved", "==", true)
          .select().get();
    for (const d of drivers.docs) {
      try {
        if (await switchDriver(d.ref, on)) changed.push(d.id);
      } catch (error) {
        console.error(`Membership switch failed for ${d.id}:`, error);
      }
    }
    return changed;
  }

  const applyMembershipSwitch = functions
      .runWith({timeoutSeconds: 540, memory: "512MB"})
      .firestore.document("config/app")
      .onWrite(async (change) => {
        const before = change.before.exists ? change.before.data() : {};
        const after = change.after.exists ? change.after.data() : {};
        const on = membershipOn(after);
        if (membershipOn(before) === on) return null;
        const changed = await applyToAll(on);
        console.log(`Membership switched ${on ? "on" : "off"}: ` +
          `${changed.length} driver(s) changed.`);
        if (changed.length) {
          await sendPush(changed, on ? {
            title: "Driver membership is back",
            body: "Your membership has started again. Open Membership in " +
              "the app to see your plan and what is due.",
            channelId: "general",
          } : {
            title: "No more membership to pay",
            body: "TakeARoute has switched off the driver membership. " +
              "There is nothing to pay to go online.",
            channelId: "general",
          }).catch((error) => console.error("Membership push:", error));
        }
        return null;
      });

  return {
    functions: {applyMembershipSwitch},
    freeFields,
  };
};

module.exports.membershipOn = membershipOn;
module.exports.freeBySwitch = freeBySwitch;
