/* ======================================
   PLATFORM FEE (M&S, Dec 2026)

   "Charge 0.50p per ride, this charge setting should be editable, as in
   future we will raise this" (started at 25p). TakeARoute's fee on each
   completed job that came through TakeARoute: every app booking, and every
   National booking centre job. A fleet's own phone and account jobs never
   pay it (the fleet pays its subscription), nor do cancelled or no-show
   jobs (only a completed job is charged).

   A fleet on a fixed monthly price pays that instead of the fee: none of
   its drivers, company or self-employed, pays it on any job (Dec 2026).
   A monthly price of 0 is no fixed price, so its drivers pay the fee.

   A fleet on commission gets a share of the fee its self-employed drivers
   pay (fleets/{id}.feeShare, 10p unless an admin changes it): the driver
   still pays the whole fee, the share goes to the fleet's wallet in the
   same write, and TakeARoute keeps the rest. None for company drivers: the
   fleet pays that fee itself.

   Admin: Settings > Platform fee, config/app.platformFee
     enabled    0 off / 1 on
     amount     the fee per job
     owedLimit  how far below zero a driver's wallet may go
     graceDays  days to pay once the limit is reached

   Where it comes from: the wallet the job's money goes to. On a card job
   the fare has gone in (creditDriverWalletOnRideCompletion), so the fee
   comes out of it; on a cash job the driver has the money in hand, so the
   wallet can go below zero ("0.50p from drivers wallet"). A company
   driver's fares go to their fleet, so their fee comes out of
   fleetWallets/{fleetId}; the fleet settles it with its bill.

   Owing (individual drivers only), drivers/{id}.feeDebt:
     the wallet reaches -owedLimit -> grace starts (graceUntil), push;
     the driver pays (payPlatformFees, saved card) or card jobs bring the
       wallet back above -owedLimit -> feeDebt removed;
     grace ends and still owing -> blocked: no cash jobs until paid. Card
       jobs keep coming, and pay it off.
   What they pay is only what they owe, so a payment never becomes money
   they could withdraw.
====================================== */

const round2 = (n) => Math.round(n * 100) / 100;
const DAY_MS = 24 * 3600 * 1000;

/**
 * The platform fee settings with defaults: off, 25p, £10, 7 days.
 * @param {Object} raw config/app.platformFee.
 * @return {Object} {enabled, amount, owedLimit, graceDays}
 */
function feeSettings(raw) {
  const r = raw || {};
  const num = (v, d, max) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : d;
  };
  return {
    enabled: Number(r.enabled) === 1,
    amount: round2(num(r.amount, 0.25, 50)),
    owedLimit: round2(num(r.owedLimit, 10, 500)),
    graceDays: Math.round(num(r.graceDays, 7, 60)),
  };
}

/**
 * What a completed job cost: its final total once worked out, else its
 * price. Null when neither is known.
 * @param {Object} ride Ride data.
 * @return {?number} Pounds.
 */
function jobPrice(ride) {
  const fare = (ride && ride.fare) || {};
  const raw = fare.finalTotal !== undefined && fare.finalTotal !== null ?
    fare.finalTotal : fare.total;
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * Whether a completed job pays the fee: it came through TakeARoute (the
 * app, or the National booking centre), was done by a driver, was not
 * a fleet's own account job, and cost something (a job that ended at
 * £0, such as a test, pays nothing; INSTAXI, 23 Dec 2026).
 * @param {Object} ride Ride data.
 * @return {boolean} Charge it.
 */
function feeApplies(ride) {
  if (!ride || ride.status !== "completed" || !ride.driverId) return false;
  if (ride.paymentMethod === "fleet" || ride.collectBy === "account") {
    return false;
  }
  const price = jobPrice(ride);
  if (price !== null && !(price > 0)) return false;
  return ride.source !== "phone" || ride.bookedVia === "national";
}

/**
 * The driver's fee goes on their fleet's wallet: a company driver, whose
 * fares go to the fleet.
 * @param {Object} driver Driver data.
 * @return {?string} Fleet id, or null for the driver's own wallet.
 */
function feeFleet(driver) {
  return driver && driver.fleetId && driver.fleetDriverType !== "self" ?
    driver.fleetId : null;
}

/**
 * A fleet that pays a fixed price each month, so no fee per ride.
 * @param {?Object} fleet Fleet data.
 * @return {boolean} Its drivers pay no platform fee.
 */
function fixedPriceFleet(fleet) {
  return Boolean(fleet && fleet.billingPlan === "monthly" &&
    Number(fleet.monthlyFee) > 0);
}

// The fleet's part of a self-employed driver's fee, until an admin sets it.
const DEFAULT_FEE_SHARE = 0.10;

/**
 * What the fleet gets of the fee on a self-employed driver's job.
 * @param {?Object} fleet Fleet data.
 * @param {number} amount The fee.
 * @return {number} Pounds, never more than the fee.
 */
function fleetShare(fleet, amount) {
  if (!fleet || fleet.closedAt || fixedPriceFleet(fleet)) return 0;
  const raw = fleet.feeShare;
  const set = raw === undefined || raw === null || raw === "" ?
    DEFAULT_FEE_SHARE : Number(raw);
  if (!Number.isFinite(set) || set <= 0) return 0;
  return round2(Math.min(set, amount));
}

/**
 * Cash jobs are stopped for a driver whose grace period ran out.
 * @param {Object} driver Driver data.
 * @return {boolean} No cash jobs.
 */
function feeBlocked(driver) {
  return Boolean(driver && driver.feeDebt && driver.feeDebt.blocked === true);
}

module.exports = ({functions, db, stripe, STRIPE_SECRETS, sendPush,
  loadAppConfig, toMillis}) => {
  const {FieldValue, Timestamp} = require("firebase-admin/firestore");
  const {HttpsError} = functions.https;

  const rawConfig = async () => {
    const snap = await db.collection("config").doc("app").get();
    return snap.exists ? snap.data() || {} : {};
  };
  const moneyText = (n) => `£${Number(n).toFixed(2)}`;

  /**
   * After a wallet goes down: start the grace period if the driver now
   * owes the limit. Once per spell of owing.
   * @param {string} driverId Driver.
   * @param {number} balance Wallet balance now.
   * @param {Object} fee Settings.
   * @return {Promise<void>}
   */
  async function startGraceIfOwing(driverId, balance, fee) {
    if (!(fee.owedLimit > 0) || balance > -fee.owedLimit) return;
    const driverRef = db.collection("drivers").doc(driverId);
    const started = await db.runTransaction(async (tx) => {
      const d = await tx.get(driverRef);
      if (!d.exists || d.data().feeDebt) return false;
      tx.update(driverRef, {feeDebt: {
        since: FieldValue.serverTimestamp(),
        graceUntil: Timestamp.fromMillis(Date.now() +
          fee.graceDays * DAY_MS),
        blocked: false,
      }});
      return true;
    });
    if (!started) return;
    await sendPush([driverId], {
      title: "TakeARoute fees to pay",
      body: `You owe ${moneyText(-balance)} in platform fees. Pay it in ` +
        `the app (Earnings) within ${fee.graceDays} days to keep getting ` +
        `cash jobs. Card jobs also pay it off.`,
      data: {type: "platform_fee_due"},
      channelId: "general",
    }).catch((e) => console.error("Fee push failed:", driverId, e.message));
  }

  /**
   * Clears what a driver owes once their wallet is back above the limit.
   * @param {string} driverId Driver.
   * @param {number} balance Wallet balance now.
   * @param {Object} fee Settings.
   * @return {Promise<boolean>} Cleared.
   */
  async function clearIfPaid(driverId, balance, fee) {
    if (balance <= -fee.owedLimit && balance < 0 && fee.owedLimit > 0) {
      return false;
    }
    const driverRef = db.collection("drivers").doc(driverId);
    const d = await driverRef.get();
    if (!d.exists || !d.data().feeDebt) return false;
    const wasBlocked = feeBlocked(d.data());
    await driverRef.update({feeDebt: FieldValue.delete()});
    if (wasBlocked) {
      await sendPush([driverId], {
        title: "Cash jobs are back on",
        body: "Your platform fees are paid. Thank you.",
        data: {type: "platform_fee_paid"},
        channelId: "general",
      }).catch(() => null);
    }
    return true;
  }

  /* A completed job: take the fee, once. */
  const chargePlatformFee = functions.firestore
      .document("rides/{rideId}")
      .onUpdate(async (change, context) => {
        const before = change.before.data();
        const after = change.after.data();
        if (before.status === "completed" || after.platformFee ||
            !feeApplies(after)) {
          return null;
        }
        const fee = feeSettings((await rawConfig()).platformFee);
        if (!fee.enabled || !(fee.amount > 0)) return null;

        const rideId = context.params.rideId;
        const driverId = after.driverId;
        const rideRef = change.after.ref;
        const driverSnap = await db.collection("drivers").doc(driverId).get();
        const driver = driverSnap.exists ? driverSnap.data() : {};
        // Whichever kind of driver: the fixed price covers them all.
        let fleet = null;
        if (driver.fleetId) {
          const snap = await db.collection("fleets").doc(driver.fleetId)
              .get();
          fleet = snap.exists ? snap.data() : null;
          if (fixedPriceFleet(fleet)) return null;
        }
        const fleetId = feeFleet(driver);
        // A self-employed driver's fleet gets its part of the fee.
        const share = !fleetId && fleet ? fleetShare(fleet, fee.amount) : 0;
        const shareRef = share > 0 ?
          db.collection("fleetWallets").doc(driver.fleetId) : null;
        const walletRef = fleetId ?
          db.collection("fleetWallets").doc(fleetId) :
          db.collection("driverWallets").doc(driverId);
        const currency = String(after.currency ||
          (after.fare && after.fare.currency) || "GBP").toUpperCase();

        const balance = await db.runTransaction(async (tx) => {
          const ride = await tx.get(rideRef);
          if (!ride.exists || ride.data().platformFee) return null;
          const wallet = await tx.get(walletRef);
          const was = wallet.exists ?
            Number(wallet.data().availableBalance) || 0 : 0;
          if (shareRef) {
            tx.set(shareRef, {
              availableBalance: FieldValue.increment(share),
              totalFeeShare: FieldValue.increment(share),
              updatedAt: FieldValue.serverTimestamp(),
            }, {merge: true});
            tx.set(shareRef.collection("transactions").doc(), {
              type: "fee_share",
              amount: share,
              rideId,
              driverId,
              status: "cleared",
              description: "Your share of TakeARoute's fee",
              createdAt: FieldValue.serverTimestamp(),
            });
          }
          if (wallet.exists) {
            tx.update(walletRef, {
              availableBalance: FieldValue.increment(-fee.amount),
              totalPlatformFees: FieldValue.increment(fee.amount),
              updatedAt: FieldValue.serverTimestamp(),
            });
          } else {
            tx.set(walletRef, {
              availableBalance: -fee.amount,
              totalEarned: 0,
              totalPlatformFees: fee.amount,
              pendingBalance: 0,
              currency,
              walletStatus: "active",
              createdAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
            });
          }
          tx.set(walletRef.collection("transactions").doc(), {
            type: "platform_fee",
            amount: -fee.amount,
            rideId,
            driverId,
            status: "cleared",
            // Older apps show this as the row's title.
            description: "Platform fee",
            createdAt: FieldValue.serverTimestamp(),
          });
          const record = {
            amount: fee.amount,
            currency,
            chargedTo: fleetId ? "fleet_wallet" : "driver_wallet",
            fleetId: fleetId || null,
            paymentMethod: after.paymentMethod || after.collectBy || null,
            at: FieldValue.serverTimestamp(),
          };
          if (share > 0) {
            record.fleetShare = share;
            record.shareFleetId = driver.fleetId;
          }
          tx.update(rideRef, {platformFee: record});
          // One row per job for TakeARoute's own takings.
          tx.set(db.collection("platformFees").doc(rideId), Object.assign({
            rideId, driverId,
            source: after.source === "phone" ? "national_desk" : "app",
          }, record));
          return round2(was - fee.amount);
        });
        if (balance !== null && !fleetId) {
          await startGraceIfOwing(driverId, balance, fee);
        }
        return null;
      });

  /* Whenever a driver's wallet goes up (a card job, a payment): what they
     owe may be cleared. Only read the driver when they were in debt. */
  const platformFeeWalletWatch = functions.firestore
      .document("driverWallets/{driverId}")
      .onUpdate(async (change, context) => {
        const was = Number(change.before.data().availableBalance) || 0;
        const now = Number(change.after.data().availableBalance) || 0;
        if (now <= was || was >= 0) return null;
        const fee = feeSettings((await rawConfig()).platformFee);
        await clearIfPaid(context.params.driverId, now, fee);
        return null;
      });

  /* Daily: grace periods that have run out stop cash jobs; anyone back
     above the limit is cleared. */
  const enforcePlatformFees = functions.pubsub
      .schedule("every day 06:30").timeZone("Europe/London")
      .onRun(async () => {
        const fee = feeSettings((await rawConfig()).platformFee);
        const owing = await db.collection("drivers")
            .where("feeDebt.blocked", "in", [false, true]).get();
        const now = Date.now();
        for (const doc of owing.docs) {
          const w = await db.collection("driverWallets").doc(doc.id).get();
          const balance = w.exists ? Number(w.data().availableBalance) || 0 :
            0;
          if (await clearIfPaid(doc.id, balance, fee)) continue;
          const debt = doc.data().feeDebt || {};
          if (debt.blocked === true) continue;
          // A couple of hours' slack: the job does not start at exactly the
          // same second each day.
          if (toMillis(debt.graceUntil) > now + 2 * 3600 * 1000) continue;
          await doc.ref.update({"feeDebt.blocked": true,
            "feeDebt.blockedAt": FieldValue.serverTimestamp()});
          await sendPush([doc.id], {
            title: "No cash jobs until your fees are paid",
            body: `You owe ${moneyText(-balance)} in platform fees. Pay it ` +
              `in the app (Earnings) to get cash jobs again. Card jobs ` +
              `still come to you.`,
            data: {type: "platform_fee_blocked"},
            channelId: "general",
          }).catch(() => null);
        }
        return null;
      });

  /* The driver pays what they owe with the card saved on their account. */
  const payPlatformFees = functions.runWith({secrets: STRIPE_SECRETS})
      .https.onCall(async (data, context) => {
        if (!context.auth) {
          throw new HttpsError("unauthenticated", "Please sign in.");
        }
        const driverId = context.auth.uid;
        const driverSnap = await db.collection("drivers").doc(driverId).get();
        if (!driverSnap.exists) {
          throw new HttpsError("failed-precondition", "Not a driver account.");
        }
        if (feeFleet(driverSnap.data())) {
          throw new HttpsError("failed-precondition",
              "Your fleet pays your fees.");
        }
        const walletRef = db.collection("driverWallets").doc(driverId);
        const wallet = await walletRef.get();
        const balance = wallet.exists ?
          Number(wallet.data().availableBalance) || 0 : 0;
        const owed = round2(-balance);
        if (!(owed > 0)) {
          throw new HttpsError("failed-precondition", "Nothing is owed.");
        }
        const cfg = await loadAppConfig();
        const riderSnap = await db.collection("riders").doc(driverId).get();
        const r = riderSnap.exists ? riderSnap.data() : {};
        if (!r.stripeCustomerId || !r.defaultPaymentMethodId) {
          throw new HttpsError("failed-precondition",
              "Add a card first, then try again.");
        }
        let intent;
        try {
          // The same wallet state and card is charged once, however often
          // the button is pressed.
          const state = toMillis(wallet.data().updatedAt) || 0;
          intent = await stripe.paymentIntents.create({
            amount: Math.round(owed * 100),
            currency: cfg.currency.toLowerCase(),
            customer: r.stripeCustomerId,
            payment_method: r.defaultPaymentMethodId,
            confirm: true,
            off_session: true,
            metadata: {driverId, type: "platform_fees"},
          }, {idempotencyKey: `fees_${driverId}_${state}_${owed}_` +
            r.defaultPaymentMethodId});
        } catch (error) {
          console.error("Fee card charge failed:", driverId, error.message);
          throw new HttpsError("failed-precondition",
              "Your card was declined. Try another card.");
        }
        // Credited once per PaymentIntent.
        const credited = await db.runTransaction(async (tx) => {
          const mark = db.collection("platformFeePayments")
              .doc(`pi_${intent.id}`);
          if ((await tx.get(mark)).exists) return false;
          tx.set(mark, {driverId, amount: owed, paymentIntentId: intent.id,
            at: FieldValue.serverTimestamp()});
          tx.update(walletRef, {
            availableBalance: FieldValue.increment(owed),
            updatedAt: FieldValue.serverTimestamp(),
          });
          tx.set(walletRef.collection("transactions").doc(), {
            type: "platform_fee_payment",
            amount: owed,
            cardAmount: owed,
            paymentIntentId: intent.id,
            status: "completed",
            description: "Platform fees paid by card",
            createdAt: FieldValue.serverTimestamp(),
          });
          return true;
        });
        const fee = feeSettings((await rawConfig()).platformFee);
        await clearIfPaid(driverId, round2(balance + owed), fee);
        return {paid: true, amount: owed, credited};
      });

  return {functions: {chargePlatformFee, platformFeeWalletWatch,
    enforcePlatformFees, payPlatformFees}};
};

module.exports.feeSettings = feeSettings;
module.exports.feeApplies = feeApplies;
module.exports.feeBlocked = feeBlocked;
module.exports.fixedPriceFleet = fixedPriceFleet;
module.exports.fleetShare = fleetShare;
