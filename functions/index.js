const functions = require("firebase-functions");
// Before anything opens a record: no id with a slash, server-wide (ids.js).
require("./ids").guardDocIds();
const limits = require("./limits");
const {feeBlocked} = require("./platformFee");
const {membershipOn} = require("./membershipSwitch");
const {arrivalUnconfirmed} = require("./arrivalCheck");
const {endedEarlyFare} = require("./earlyEnd");
const {returnSettings, returnRefusal, returnWaiting, endAddress} =
  require("./returnTrip");
const {passengerName, receiptName} = require("./driverName");
const admin = require("firebase-admin");
// FieldValue imported directly too: admin.firestore.FieldValue is not
// filled in under the functions emulator, which the tests run against.
const {FieldValue: FV, Timestamp: TS} = require("firebase-admin/firestore");
// Helpers fleet.js hands back for use here (priceAppRide).
const fleetShared = {};

require("dotenv").config();

admin.initializeApp();
const db = admin.firestore();

/* ======================================
   STRIPE INIT
====================================== */
// Stripe's key lives in Google Secret Manager, like the Resend and Twilio
// ones. Every function that touches Stripe declares it below.
const STRIPE_SECRETS = ["STRIPE_SECRET_KEY"];
// Signing secret of the Connect webhook that reports driver payouts; see
// AUTOMATIC PAYOUTS below.
const PAYOUTS_SECRETS = ["STRIPE_PAYOUT_WEBHOOK_SECRET"];

// The Stripe client is created on first use, not at load time, so the file
// can be analysed and deployed even when the key is only present at run time.
// The key comes from the STRIPE_SECRET_KEY secret, declared by each function
// that needs it.
let stripeClient = null;

/**
 * Returns the Stripe client, creating it on first use.
 * @return {Object} Stripe client.
 */
function getStripe() {
  if (!stripeClient) {
    const key = process.env.STRIPE_SECRET_KEY;
    if (!key) {
      throw new functions.https.HttpsError("failed-precondition",
          "Payments are not configured. STRIPE_SECRET_KEY is missing.");
    }
    // Tests only: STRIPE_API_BASE points the client at a fake Stripe.
    const base = process.env.STRIPE_API_BASE ?
      new URL(process.env.STRIPE_API_BASE) : null;
    stripeClient = base ? require("stripe")(key, {host: base.hostname,
      port: Number(base.port), protocol: base.protocol.replace(":", "")}) :
      require("stripe")(key);
  }
  return stripeClient;
}

// Existing code calls stripe.xxx directly; this forwards each call lazily.
const stripe = new Proxy({}, {
  get: (target, prop) => getStripe()[prop],
});

// Admins' two-step sign-in (twoStep.js).
const {adminAllowed, twoStepFunctions} = require("./twoStep");
// Money problems an admin has to see (paymentAlerts.js).
const paymentAlerts = require("./paymentAlerts")({functions, db});

// Fleet subscriptions: plans, card payments, grace period and pause.
// loadAppConfig and toMillis are function declarations further down.
const privacy = require("./privacy")({functions, db});
// One driver account per phone number (phoneOwners/{e164}).
const phoneOwners = require("./phoneOwners")({functions, admin, db,
  toE164, privacy});
const {inUk} = require("./ukArea");
const fleetBilling = require("./fleetBilling")({
  functions, db, stripe, STRIPE_SECRETS,
  loadAppConfig: (...a) => loadAppConfig(...a),
  toMillis: (...a) => toMillis(...a),
});

/* ======================================
   ADMIN SETTINGS (config/app)
   Edited on the dashboard Settings page. Every value falls back to the
   number used before settings existed.
====================================== */
const CONFIG_DEFAULTS = {
  currency: "GBP",
  waiting: {freeMinutes: 5, ratePerMinute: 0.25, maxCharge: 10},
  subscription: {monthlyPrice: 99.99, weeklyPrice: 25, graceDays: 3},
  drivers: {minimumPayout: 10, instantPayouts: 0, maxShiftHours: 12,
    restHours: 6},
  dispatch: {
    searchRadiusKm: 50, requestTimeoutSeconds: 20, searchTimeoutMinutes: 15,
    // Follow-on jobs (followOn.js): a busy driver is offered a job when they
    // could be at its pickup within this many minutes, and they drop off
    // within followOnKm of it. 0 minutes turns them off.
    followOnMinutes: 10, followOnKm: 3.2,
  },
  // BID JOBs (bidJobs.js): a job nobody is taking is opened to every
  // available driver within radiusKm, after afterSeconds unanswered, and
  // rung again to all of them (decliners too) every ringEverySeconds until
  // someone takes it.
  bidJobs: {enabled: 1, radiusKm: 8.05, afterSeconds: 60, allowCounter: 0,
    maxCounterPercent: 30, ringEverySeconds: 20},
  // earlyEndFullFare: 1 = a passenger who ends the trip early pays the
  // whole agreed fare, not the fare so far (chargeTripEndedEarly). A trip
  // the driver ends early is always charged for the part done.
  fares: {minimumFare: 6, earlyEndFullFare: 0},
  cancellation: {fee: 0, freeMinutes: 2, arrivedFee: 0, noShowWaitMinutes: 5,
    arriveRadiusM: 300,
    driverSharePercent: 100,
    // Card rides: a cancel or no-show costs at least this share of the
    // ride's fare (0 = off). See cancellationTerms.
    farePercent: 0,
    // A driver cancelling a job they accepted (driverPenalty.js).
    // Mode 0 none, 1 money, 2 time off the road. Radius 0 = every cancel.
    driverPenaltyMode: 0, driverPenaltyAmount: 0, driverPenaltyMinutes: 0,
    driverPenaltyRadiusKm: 0},
  // Passenger tips after a trip (tips.js).
  tips: {enabled: 1, preset1: 1, preset2: 2, preset3: 5, maxAmount: 50,
    windowHours: 24},
  // A passenger changing the destination mid-trip: how long the driver has
  // to accept (destinationChange.js).
  destinationChange: {acceptSeconds: 20},
  // Trips completed well past the drop-off are priced for the extra miles,
  // which the passenger approves or disputes (extendedTrips.js); a card
  // trip nobody answers is charged after approveHours. 0 turns it off.
  extendedTrips: {enabled: 1, approveHours: 24},
  // A passenger booked as cash paying by card instead (cardSwitch.js):
  // switched on, how long after the trip it is still offered, and whether
  // taxi firm jobs (phone, web and fleet drivers' jobs) may use it.
  cardSwitch: {enabled: 1, windowMinutes: 30, fleetJobs: 0},
  // Passengers booking a ride for later in the app (bookLater.js): switched
  // on, how soon and how far ahead a pickup may be, how many minutes before
  // the pickup the search for a driver starts, and how many rides one
  // passenger may have booked ahead at once. Off until switched on.
  bookLater: {enabled: 0, minMinutes: 30, maxDays: 7, leadMinutes: 20,
    maxOpen: 3},
  // Invite a friend (referrals.js). Off until the owners choose amounts:
  // ride credit for the new passenger and for the friend who invited them,
  // paid after the new passenger's first card trip of at least minTripFare;
  // at most monthlyCap referrer rewards a month (0 = none); a code can be
  // entered within accountAgeDays of joining.
  referrals: {enabled: 0, newRiderReward: 0, referrerReward: 0, monthlyCap: 5,
    minTripFare: 10, accountAgeDays: 30},
};

/**
 * Reads one numeric setting with a fallback.
 * @param {Object} section The stored section, may be missing.
 * @param {string} key Field name.
 * @param {number} fallback Default value.
 * @return {number} The setting.
 */
function numSetting(section, key, fallback) {
  const value = section ? Number(section[key]) : NaN;
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/**
 * Loads config/app with defaults filled in.
 * @return {Promise<Object>} Settings.
 */
async function loadAppConfig() {
  let data = {};
  try {
    const snap = await db.collection("config").doc("app").get();
    if (snap.exists) data = snap.data() || {};
  } catch (error) {
    console.error("Could not read config/app:", error);
  }
  const d = CONFIG_DEFAULTS;
  return {
    currency: typeof data.currency === "string" && data.currency ?
      data.currency.toUpperCase() : d.currency,
    waiting: {
      freeMinutes: numSetting(data.waiting, "freeMinutes",
          d.waiting.freeMinutes),
      ratePerMinute: numSetting(data.waiting, "ratePerMinute",
          d.waiting.ratePerMinute),
      maxCharge: numSetting(data.waiting, "maxCharge", d.waiting.maxCharge),
    },
    fares: {
      minimumFare: numSetting(data.fares, "minimumFare",
          d.fares.minimumFare),
      earlyEndFullFare: numSetting(data.fares, "earlyEndFullFare",
          d.fares.earlyEndFullFare),
    },
    subscription: {
      monthlyPrice: numSetting(data.subscription, "monthlyPrice",
          d.subscription.monthlyPrice),
      // 0 means the weekly plan is not offered.
      weeklyPrice: numSetting(data.subscription, "weeklyPrice",
          d.subscription.weeklyPrice),
      graceDays: numSetting(data.subscription, "graceDays",
          d.subscription.graceDays),
      // 0 = switched off for everyone (membershipSwitch.js).
      enabled: membershipOn(data) ? 1 : 0,
    },
    drivers: {
      minimumPayout: numSetting(data.drivers, "minimumPayout",
          d.drivers.minimumPayout),
      instantPayouts: numSetting(data.drivers, "instantPayouts",
          d.drivers.instantPayouts) === 1 ? 1 : 0,
      // Most hours a driver may be online in any 24 hours (0 = no limit),
      // and the rest that follows (enforceDriverHours).
      maxShiftHours: Math.min(24, numSetting(data.drivers, "maxShiftHours",
          d.drivers.maxShiftHours)),
      restHours: Math.min(48, numSetting(data.drivers, "restHours",
          d.drivers.restHours)),
    },
    cancellation: {
      fee: numSetting(data.cancellation, "fee", d.cancellation.fee),
      freeMinutes: numSetting(data.cancellation, "freeMinutes",
          d.cancellation.freeMinutes),
      arrivedFee: numSetting(data.cancellation, "arrivedFee",
          d.cancellation.arrivedFee),
      noShowWaitMinutes: numSetting(data.cancellation, "noShowWaitMinutes",
          d.cancellation.noShowWaitMinutes),
      // How close "Arrived" must be to the pickup (arrivalCheck.js).
      arriveRadiusM: numSetting(data.cancellation, "arriveRadiusM",
          d.cancellation.arriveRadiusM),
      driverSharePercent: Math.min(100, numSetting(data.cancellation,
          "driverSharePercent", d.cancellation.driverSharePercent)),
      farePercent: Math.min(100, numSetting(data.cancellation,
          "farePercent", d.cancellation.farePercent)),
      driverPenaltyMode: Math.min(2, Math.round(numSetting(data.cancellation,
          "driverPenaltyMode", d.cancellation.driverPenaltyMode))),
      driverPenaltyAmount: numSetting(data.cancellation,
          "driverPenaltyAmount", d.cancellation.driverPenaltyAmount),
      driverPenaltyMinutes: numSetting(data.cancellation,
          "driverPenaltyMinutes", d.cancellation.driverPenaltyMinutes),
      driverPenaltyRadiusKm: numSetting(data.cancellation,
          "driverPenaltyRadiusKm", d.cancellation.driverPenaltyRadiusKm),
    },
    dispatch: {
      searchRadiusKm: numSetting(data.dispatch, "searchRadiusKm",
          d.dispatch.searchRadiusKm),
      requestTimeoutSeconds: numSetting(data.dispatch,
          "requestTimeoutSeconds", d.dispatch.requestTimeoutSeconds),
      // How long a booking may keep looking for a driver before it is
      // cancelled for the passenger (expireSearchingRides).
      searchTimeoutMinutes: numSetting(data.dispatch,
          "searchTimeoutMinutes", d.dispatch.searchTimeoutMinutes),
      followOnMinutes: numSetting(data.dispatch, "followOnMinutes",
          d.dispatch.followOnMinutes),
      followOnKm: numSetting(data.dispatch, "followOnKm",
          d.dispatch.followOnKm),
    },
    tips: {
      enabled: numSetting(data.tips, "enabled", d.tips.enabled) === 1 ? 1 : 0,
      preset1: numSetting(data.tips, "preset1", d.tips.preset1),
      preset2: numSetting(data.tips, "preset2", d.tips.preset2),
      preset3: numSetting(data.tips, "preset3", d.tips.preset3),
      maxAmount: numSetting(data.tips, "maxAmount", d.tips.maxAmount),
      windowHours: numSetting(data.tips, "windowHours", d.tips.windowHours),
    },
    destinationChange: {
      // The same floor as job offers: under 10 s nobody can read it.
      acceptSeconds: Math.min(120, Math.max(10, Math.round(numSetting(
          data.destinationChange, "acceptSeconds",
          d.destinationChange.acceptSeconds)))),
    },
    extendedTrips: {
      enabled: numSetting(data.extendedTrips, "enabled",
          d.extendedTrips.enabled) === 1 ? 1 : 0,
      approveHours: Math.min(168, Math.max(1, numSetting(data.extendedTrips,
          "approveHours", d.extendedTrips.approveHours))),
    },
    cardSwitch: {
      enabled: numSetting(data.cardSwitch, "enabled",
          d.cardSwitch.enabled) === 1 ? 1 : 0,
      // Stripe's payment page lasts a day at most, so no longer than that.
      windowMinutes: Math.min(1440, numSetting(data.cardSwitch,
          "windowMinutes", d.cardSwitch.windowMinutes)),
      fleetJobs: numSetting(data.cardSwitch, "fleetJobs",
          d.cardSwitch.fleetJobs) === 1 ? 1 : 0,
    },
    bookLater: {
      enabled: numSetting(data.bookLater, "enabled",
          d.bookLater.enabled) === 1 ? 1 : 0,
      minMinutes: Math.min(240, Math.max(15, Math.round(numSetting(
          data.bookLater, "minMinutes", d.bookLater.minMinutes)))),
      // firestore.rules allows a pickup up to 15 days ahead.
      maxDays: Math.min(14, Math.max(1, Math.round(numSetting(
          data.bookLater, "maxDays", d.bookLater.maxDays)))),
      leadMinutes: Math.min(120, Math.max(5, Math.round(numSetting(
          data.bookLater, "leadMinutes", d.bookLater.leadMinutes)))),
      maxOpen: Math.min(10, Math.max(1, Math.round(numSetting(
          data.bookLater, "maxOpen", d.bookLater.maxOpen)))),
    },
    referrals: {
      enabled: numSetting(data.referrals, "enabled",
          d.referrals.enabled) === 1 ? 1 : 0,
      // Capped so a typo cannot hand out a fortune.
      newRiderReward: Math.min(100, numSetting(data.referrals,
          "newRiderReward", d.referrals.newRiderReward)),
      referrerReward: Math.min(100, numSetting(data.referrals,
          "referrerReward", d.referrals.referrerReward)),
      monthlyCap: Math.min(100, Math.floor(numSetting(data.referrals,
          "monthlyCap", d.referrals.monthlyCap))),
      minTripFare: numSetting(data.referrals, "minTripFare",
          d.referrals.minTripFare),
      accountAgeDays: Math.min(365, numSetting(data.referrals,
          "accountAgeDays", d.referrals.accountAgeDays)),
    },
    bidJobs: {
      enabled: numSetting(data.bidJobs, "enabled", d.bidJobs.enabled) === 1 ?
        1 : 0,
      radiusKm: numSetting(data.bidJobs, "radiusKm", d.bidJobs.radiusKm),
      afterSeconds: Math.max(20, numSetting(data.bidJobs, "afterSeconds",
          d.bidJobs.afterSeconds)),
      // M&S, 17 Nov 2026: "minimum 10 seconds". 120 at most, so the
      // trigger that waits for it (bidJobs.js timeBidJobs) can.
      ringEverySeconds: Math.min(120, Math.max(10, numSetting(data.bidJobs,
          "ringEverySeconds", d.bidJobs.ringEverySeconds))),
      allowCounter: numSetting(data.bidJobs, "allowCounter",
          d.bidJobs.allowCounter) === 1 ? 1 : 0,
      maxCounterPercent: Math.min(300, numSetting(data.bidJobs,
          "maxCounterPercent", d.bidJobs.maxCounterPercent)),
    },
  };
}

/**
 * Stripe currency for a ride: the one it was booked in, else GBP.
 * @param {Object} ride Ride document.
 * @return {string} Lowercase ISO code.
 */
function rideCurrency(ride) {
  const fareCurrency = ride && ride.fare ? ride.fare.currency : null;
  const code = (ride && ride.currency) || fareCurrency || "gbp";
  return String(code).toLowerCase();
}

/**
 * The booked pickup time of an app ride booked for later, in ms, or 0. Only
 * a booking the server checked counts (bookedAhead, server-written), so a
 * pickupAt written by an altered app never moves the waiting clock.
 * @param {Object} ride Ride data.
 * @return {number} Milliseconds, or 0.
 */
function bookedPickupMs(ride) {
  if (!ride || !ride.bookedAhead || ride.source === "phone") return 0;
  return toMillis(ride.pickupAt) || 0;
}

/**
 * All the waiting charged on a ride: at the pickup, and at the far end of
 * a return trip (returnTrip.js).
 * @param {Object} ride Ride document.
 * @param {Object} fallback Waiting settings used if the ride has none.
 * @return {number} Charge in major units.
 */
function computeWaitingCharge(ride, fallback) {
  return Math.round((pickupWaitingCharge(ride, fallback) +
    returnWaiting(ride)) * 100) / 100;
}

/**
 * Waiting charge between the driver arriving and the ride starting.
 * Same maths as waitingCharge() in the app's utils/appConfig.js.
 * @param {Object} ride Ride document with arrivedAt and startedAt.
 * @param {Object} fallback Waiting settings used if the ride has none.
 * @return {number} Charge in major units, e.g. 1.25.
 */
function pickupWaitingCharge(ride, fallback) {
  if (!ride || !ride.arrivedAt || !ride.startedAt) return 0;
  // The server could not confirm the driver was at the pickup
  // (arrivalCheck.js): no waiting is charged.
  if (arrivalUnconfirmed(ride)) return 0;
  // A ride booked for later (bookLater.js): a driver who is there before
  // the booked time waits for free until then.
  const arrived = Math.max(ride.arrivedAt.toMillis ?
    ride.arrivedAt.toMillis() : Number(ride.arrivedAt), bookedPickupMs(ride));
  const started = ride.startedAt.toMillis ?
    ride.startedAt.toMillis() : Number(ride.startedAt);
  if (!Number.isFinite(arrived) || !Number.isFinite(started)) return 0;

  const p = ride.waitingPolicy || {};
  const free = numSetting(p, "freeMinutes", fallback.freeMinutes);
  const rate = numSetting(p, "ratePerMinute", fallback.ratePerMinute);
  const max = numSetting(p, "maxCharge", fallback.maxCharge);

  const minutes = Math.max(0, started - arrived) / 60000;
  const chargeable = Math.max(0, Math.ceil(minutes - free));
  const charge = Math.min(chargeable * rate, max);
  return Math.round(charge * 100) / 100;
}
/**
 * Reads a Firestore timestamp or number as milliseconds.
 * @param {*} ts Timestamp, Date, number or nothing.
 * @return {?number} Milliseconds, or null.
 */
function toMillis(ts) {
  if (!ts) return null;
  if (typeof ts.toMillis === "function") return ts.toMillis();
  if (ts instanceof Date) return ts.getTime();
  const n = Number(ts);
  return Number.isFinite(n) ? n : null;
}

/**
 * One calendar month on, clamped to the last day of the month, so
 * 31 January becomes 28 (or 29) February rather than 3 March.
 * @param {Date} date Start date.
 * @return {Date} A new Date one month later.
 */
function addOneMonth(date) {
  return addMonths(date, 1);
}

/**
 * The same day some months on (or back, for a negative count), clamped
 * to the end of a shorter month.
 * @param {Date} date Start date.
 * @param {number} count Months to add.
 * @return {Date} A new Date.
 */
function addMonths(date, count) {
  const d = new Date(date.getTime());
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + count);
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, last));
  return d;
}

/* ---------------- driver membership plans ----------------
   subscription.tier is "monthly" (the original plan) or "weekly". Prices
   always come from config (subscription.monthlyPrice / weeklyPrice), never
   from the app. A weekly price of 0 means the weekly plan is not offered,
   and a weekly membership then renews as monthly. subscription.nextTier is
   a plan change the driver asked for, applied at the next renewal.
   subscription.autoRenew false: the membership ends (status "expired") at
   the end of the period instead of renewing. Keep the wording in step with
   the app's utils/membership.js. */

/**
 * The plan a membership is on.
 * @param {Object} sub Subscription object.
 * @return {string} "weekly" or "monthly".
 */
function membershipTier(sub) {
  return sub && sub.tier === "weekly" ? "weekly" : "monthly";
}

/**
 * Whether the weekly plan is on offer.
 * @param {Object} cfg App config.
 * @return {boolean} Offered.
 */
function weeklyOffered(cfg) {
  return Number(cfg.subscription.weeklyPrice) > 0;
}

/**
 * The plan a period is billed as: weekly only while it is offered.
 * @param {Object} cfg App config.
 * @param {string} tier Requested plan.
 * @return {string} "weekly" or "monthly".
 */
function billedTier(cfg, tier) {
  return tier === "weekly" && weeklyOffered(cfg) ? "weekly" : "monthly";
}

/**
 * Price of one period of a plan.
 * @param {Object} cfg App config.
 * @param {string} tier "weekly" or "monthly".
 * @return {number} Price.
 */
function membershipPrice(cfg, tier) {
  return billedTier(cfg, tier) === "weekly" ?
    Number(cfg.subscription.weeklyPrice) : cfg.subscription.monthlyPrice;
}

/**
 * One billing period on (count 1) or back (count -1).
 * @param {Date} date Start.
 * @param {string} tier Plan.
 * @param {number} count Periods.
 * @return {Date} A new Date.
 */
function addPeriod(date, tier, count = 1) {
  if (tier === "weekly") {
    return new Date(date.getTime() + count * 7 * 24 * 3600 * 1000);
  }
  return addMonths(date, count);
}

/**
 * "Weekly membership" / "Monthly membership".
 * @param {string} tier Plan.
 * @return {string} Label.
 */
function planLabel(tier) {
  return tier === "weekly" ? "Weekly membership" : "Monthly membership";
}

/**
 * A ride's cancellation terms for its fare. With farePercent set, the late
 * cancel fee and the arrived / no-show fee are each at least that share of
 * the fare (M&S 23 Nov 2026: a £30 job cancelled at the pickup costs £15).
 * The amounts are saved on the ride as fee and arrivedFee, which is what
 * both apps already show and cancellationFee charges, so no app update is
 * needed. The dashboard's fixed amounts are kept as fixedFee and
 * fixedArrivedFee, so the terms can be worked out again when the fare
 * changes before pickup (raised offer, counter-offer).
 * @param {Object} policy Settings cancellation, or a ride's saved terms.
 * @param {number} fare The ride's fare.
 * @return {Object} Terms to save on the ride.
 */
function cancellationTerms(policy, fare) {
  const p = Object.assign({}, policy || {});
  const fixedFee = numSetting(p, "fixedFee", numSetting(p, "fee", 0));
  const fixedArrived = numSetting(p, "fixedArrivedFee",
      numSetting(p, "arrivedFee", 0));
  const pct = Math.min(100, numSetting(p, "farePercent", 0));
  const amount = Number(fare);
  const share = pct > 0 && Number.isFinite(amount) && amount > 0 ?
    Math.round(amount * pct) / 100 : 0;
  p.fixedFee = fixedFee;
  p.fixedArrivedFee = fixedArrived;
  p.farePercent = pct;
  p.fareBasis = Number.isFinite(amount) ? Math.round(amount * 100) / 100 : 0;
  p.fee = Math.max(fixedFee, share);
  p.arrivedFee = Math.max(fixedArrived, share);
  return p;
}

/**
 * The fee for a passenger cancelling this ride, in major units, or 0.
 * Same rule as utils/cancellation.js in the app, which warns before anyone
 * confirms. Card rides only, before pickup. Once the driver has arrived the
 * passenger pays arrivedFee for cancelling (free window or not), and the
 * same when the driver reports a no-show after waiting noShowWaitMinutes.
 * Otherwise a passenger cancel costs fee, more than freeMinutes after a
 * driver accepted. The terms are the ride's own (cancellationPolicy, saved
 * at booking).
 * @param {Object} before Ride before the cancel.
 * @param {Object} after Ride after the cancel.
 * @return {number} Fee.
 */
function cancellationFee(before, after) {
  if (after.paymentMethod === "cash") return 0;
  // Trips already under way are charged by chargeTripEndedEarly, not here.
  if (!["accepted", "arrived"].includes(before.status)) return 0;

  const policy = after.cancellationPolicy || {};
  const arrivedFee = numSetting(policy, "arrivedFee", 0);
  const cancelled = toMillis(after.cancelledAt) || Date.now();
  const round2 = (n) => Math.round(n * 100) / 100;

  if (after.cancelledBy === "driver") {
    if (after.cancelReason !== "passenger_no_show") return 0;
    if (before.status !== "arrived" || !(arrivedFee > 0)) return 0;
    if (arrivalUnconfirmed(after)) return 0;
    const arrived = toMillis(after.arrivedAt);
    if (!arrived) return 0;
    // Booked for later: the wait starts at the booked time, not before.
    const waitFrom = Math.max(arrived, bookedPickupMs(after));
    const waitMs = numSetting(policy, "noShowWaitMinutes", 5) * 60000;
    return cancelled - waitFrom >= waitMs ? round2(arrivedFee) : 0;
  }
  if (after.cancelledBy !== "rider") return 0;
  // Not shown to be at the pickup (arrivalCheck.js): no arrival fee, only
  // the ordinary late-cancel fee below.
  if (before.status === "arrived" && arrivedFee > 0 &&
      !arrivalUnconfirmed(after)) {
    return round2(arrivedFee);
  }

  const fee = numSetting(policy, "fee", 0);
  if (!(fee > 0)) return 0;
  const accepted = toMillis(after.acceptedAt);
  if (!accepted) return 0;
  const freeMs = numSetting(policy, "freeMinutes", 2) * 60000;
  return cancelled - accepted > freeMs ? round2(fee) : 0;
}

/**
 * True for the update where the passenger, or the driver ("Cancel trip"),
 * ends a trip that is under way. That ride is not left cancelled:
 * chargeTripEndedEarly completes it at the fare so far, so cancelRidePayment
 * and the cancel push leave it alone. A driver's "Cancel trip" used to
 * leave it cancelled, so a cash fare taken that way paid no platform fee or
 * fleet commission (audit 13 Dec 2026, M5).
 * @param {Object} before Ride before the update.
 * @param {Object} after Ride after the update.
 * @return {boolean} Whether this is a trip ended early.
 */
function passengerEndedEarly(before, after) {
  return before.status === "ongoing" &&
    ["cancelled", "canceled"].includes(after.status) &&
    after.endedEarly === true &&
    ["rider", "driver"].includes(after.cancelledBy);
}

/**
 * The fields that put an ended-early fare on a ride. VAT, subtotal and any
 * promo discount shrink with the fare, so the lines still add up to it.
 * @param {Object} fare The ride's fare before.
 * @param {Object} early From endedEarlyFare.
 * @return {Object} Firestore update, as "fare.x" paths.
 */
function earlyEndFields(fare, early) {
  const r2 = (n) => Math.round(n * 100) / 100;
  const ratio = early.fullTotal > 0 ? early.total / early.fullTotal : 1;
  const fields = {
    "fare.fullTotal": early.fullTotal,
    "fare.total": early.total,
    "fare.endedEarlyPercent": early.percent,
  };
  if (Number.isFinite(Number(fare.subtotal)) && fare.subtotal !== null) {
    const subtotal = r2(Number(fare.subtotal) * ratio);
    fields["fare.subtotal"] = subtotal;
    if (fare.vat !== undefined) fields["fare.vat"] = r2(early.total - subtotal);
  }
  if (Number(fare.discountAmount) > 0) {
    fields["fare.discountAmount"] = r2(Number(fare.discountAmount) * ratio);
  }
  return fields;
}

/**
 * A driver ended the trip away from the drop-off: saves the fare so far,
 * once. Both completion triggers call this (the one that charges an app
 * card and the one that takes a web card hold), because either can run
 * first and each must charge the reduced fare.
 * @param {string} rideId Ride id.
 * @param {Object} ride Ride data from the trigger.
 * @return {Promise<Object>} The ride's fare afterwards.
 */
async function settleDriverEndedEarly(rideId, ride) {
  const rideRef = db.collection("rides").doc(rideId);
  let endPoint = null;
  if (ride.driverId) {
    const driverSnap = await db.collection("drivers").doc(ride.driverId).get();
    endPoint = driverSnap.exists ? driverSnap.data().location : null;
  }
  const cfg = await loadAppConfig();
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(rideRef);
    const fresh = snap.exists ? snap.data() : ride;
    const fare = fresh.fare || {};
    // An extended trip went past the drop-off; it did not end early.
    if (fresh.endedEarlyBy || fare.fullTotal !== undefined ||
        !fresh.completedAwayFromDropoff || fresh.extendedTrip) {
      return fare;
    }
    const early = endedEarlyFare(fresh, endPoint, cfg.fares.minimumFare,
        toMillis(fresh.completedAt) || Date.now(), fresh.completeDistanceKm);
    const fields = earlyEndFields(fare, early);
    tx.update(rideRef, Object.assign({endedEarlyBy: "driver"}, fields));
    const merged = Object.assign({}, fare);
    Object.keys(fields).forEach((k) => {
      merged[k.slice("fare.".length)] = fields[k];
    });
    return merged;
  });
}

/**
 * Settles the fare of a trip just completed, before it is charged: an
 * extended trip (completed well past the drop-off after reaching it,
 * destinationChange.js) or a trip the driver ended before the drop-off.
 * @param {string} rideId Ride id.
 * @param {Object} ride Ride data from the trigger.
 * @return {Promise<?Object>} {fare, cashExtraDue?, extraHolds?} when the
 *     fare was changed here, else null.
 */
async function settleCompletedFare(rideId, ride) {
  try {
    const extended = await destinationChange.settleExtendedTrip(rideId, ride);
    if (extended) return extended;
  } catch (error) {
    // Charge the agreed fare rather than nothing.
    console.error("❌ Extended trip failed, agreed fare:", rideId, error);
  }
  if (ride.completedAwayFromDropoff && !ride.endedEarlyBy &&
      ride.fare && ride.fare.fullTotal === undefined) {
    return {fare: await settleDriverEndedEarly(rideId, ride)};
  }
  return null;
}

/* ======================================
   CREATE STRIPE CUSTOMER
====================================== */
exports.createStripeCustomer = functions
    .runWith({secrets: STRIPE_SECRETS}).https.onCall(async (data, context) => {
      if (!context.auth) {
        throw new functions.https.HttpsError(
            "unauthenticated",
            "User not logged in",
        );
      }


      const uid = context.auth.uid;
      const email = data.email;

      if (!email) {
        throw new functions.https.HttpsError(
            "invalid-argument",
            "Missing email",
        );
      }

      try {
        const customer = await stripe.customers.create({
          email,
          metadata: {uid},
        });

        await db.collection("riders").doc(uid).set(
            {stripeCustomerId: customer.id},
            {merge: true},
        );

        return {success: true, customerId: customer.id};
      } catch (error) {
        console.error("createStripeCustomer error:", error);
        // Stripe's own wording stays in the log (audit 13 Dec 2026).
        throw new functions.https.HttpsError("internal",
            "We couldn't set up card payments just now. Please try again.");
      }
    });

/* ======================================
   EXCHANGE PHONE AUTH -> CUSTOM TOKEN
   The phone OTP is sent/confirmed on the client via the NATIVE
   @react-native-firebase SDK (reCAPTCHA-free). But the rest of the
   app runs on the JS SDK. This verifies the native ID token and mints
   a JS-SDK custom token for the SAME uid so the two stay in sync.
====================================== */
exports.exchangePhoneAuthToken = functions.https.onCall(
    async (data, context) => {
      const idToken = data && data.idToken;

      if (!idToken) {
        throw new functions.https.HttpsError(
            "invalid-argument",
            "Missing idToken",
        );
      }

      try {
        // A signed-out or disabled account's token is refused even within
        // its hour (audit 13 Dec 2026).
        const decoded = await admin.auth().verifyIdToken(idToken, true);

        // Only allow this bridge for genuine phone sign-ins.
        const isPhoneUser =
        (decoded.phone_number) ||
        (decoded.firebase &&
          decoded.firebase.sign_in_provider === "phone");

        if (!isPhoneUser) {
          throw new functions.https.HttpsError(
              "permission-denied",
              "Not a phone authentication token",
          );
        }

        const customToken = await admin.auth().createCustomToken(decoded.uid);

        return {token: customToken};
      } catch (error) {
        console.error("exchangePhoneAuthToken error:", error);

        if (error instanceof functions.https.HttpsError) {
          throw error;
        }

        throw new functions.https.HttpsError(
            "unauthenticated",
            "Invalid or expired token",
        );
      }
    },
);

/* ======================================
   CREATE SETUP INTENT
====================================== */
exports.createSetupIntent = functions
    .runWith({secrets: STRIPE_SECRETS}).https.onCall(async (data, context) => {
      if (!context.auth) {
        throw new functions.https.HttpsError(
            "unauthenticated",
            "User not logged in",
        );
      }

      const uid = context.auth.uid;

      try {
        // A driver-only account has no Stripe customer yet; make one the
        // first time they add a card (for their membership).
        const stripeCustomerId = await ensureStripeCustomer(uid);

        const setupIntent = await stripe.setupIntents.create({
          customer: stripeCustomerId,
          payment_method_types: ["card"],
        });

        return {clientSecret: setupIntent.client_secret};
      } catch (error) {
        console.error("createSetupIntent error:", error);
        throw new functions.https.HttpsError("internal",
            "We couldn't add a card just now. Please try again.");
      }
    });

/* ======================================
   SAVE CARD
====================================== */
exports.saveCard = functions
    .runWith({secrets: STRIPE_SECRETS}).https.onCall(async (data, context) => {
      if (!context.auth) {
        throw new functions.https.HttpsError(
            "unauthenticated",
            "User not logged in",
        );
      }

      const uid = context.auth.uid;
      const {paymentMethodId, cardholderName} = data;

      if (!paymentMethodId) {
        throw new functions.https.HttpsError(
            "invalid-argument",
            "Missing paymentMethodId",
        );
      }

      try {
        const riderRef = db.collection("riders").doc(uid);
        const riderDoc = await riderRef.get();

        if (!riderDoc.exists) {
          throw new functions.https.HttpsError("not-found",
              "Passenger not found");
        }

        const stripeCustomerId = riderDoc.data().stripeCustomerId;

        if (!stripeCustomerId) {
          throw new functions.https.HttpsError(
              "failed-precondition",
              "Stripe customer missing",
          );
        }

        // =================================================
        // 1. Retrieve + attach payment method
        // =================================================
        const paymentMethod =
          await stripe.paymentMethods.retrieve(paymentMethodId);

        await stripe.paymentMethods.attach(paymentMethodId, {
          customer: stripeCustomerId,
        });

        // =================================================
        // 2. Set default payment method
        // =================================================
        await stripe.customers.update(stripeCustomerId, {
          invoice_settings: {
            default_payment_method: paymentMethodId,
          },
        });

        // =================================================
        // 3. STORE CARD IN FIRESTORE
        // =================================================
        await riderRef
            .collection("cards")
            .doc(paymentMethodId)
            .set({
              paymentMethodId,
              brand: paymentMethod.card.brand,
              last4: paymentMethod.card.last4,
              exp_month: paymentMethod.card.exp_month,
              exp_year: paymentMethod.card.exp_year,

              // 👇 IMPORTANT FIX
              cardholderName:
         cardholderName ||
(paymentMethod.billing_details &&
  paymentMethod.billing_details.name) ||
null,
            });

        // =================================================
        // 4. STORE DEFAULT CARD
        // =================================================
        await riderRef.set(
            {
              defaultPaymentMethodId: paymentMethodId,
            },
            {merge: true},
        );

        // 5. A search the old card stopped resumes from resumeAfterNewCard
        // (the default card just changed), as when a saved card is picked.

        return {success: true};
      } catch (error) {
        console.error("saveCard error:", error);

        throw new functions.https.HttpsError(
            "internal",
            error.message || "Failed to save card",
        );
      }
    });

/* ======================================
   HOLD ON RIDE ACCEPTANCE
====================================== */

exports.authorizePaymentOnRideAccept = functions
    .runWith({secrets: STRIPE_SECRETS}).firestore
    .document("rides/{rideId}")
    .onUpdate(async (change, context) => {
      const before = change.before.data();
      const after = change.after.data();
      const rideId = context.params.rideId;

      // Trigger only when status changes to "accepted"
      if (before.status === "accepted" || after.status !== "accepted") {
        return null;
      }

      const riderId = after.riderId;
      const driverId = after.driverId;

      if (!riderId) return null;

      // Cash rides are paid to the driver in person: no card hold.
      if (after.paymentMethod === "cash") return null;

      // A percentage cancellation fee follows the fare agreed at accept
      // (the passenger may have raised their offer, or taken a counter).
      const terms = after.cancellationPolicy || {};
      if (numSetting(terms, "farePercent", 0) > 0 &&
          numSetting(terms, "fareBasis", -1) !==
            Math.round((Number(after.fareEstimate) || 0) * 100) / 100) {
        await db.collection("rides").doc(rideId).update({
          cancellationPolicy: cancellationTerms(terms, after.fareEstimate),
        }).catch((e) => console.error("Cancellation terms:", rideId, e));
      }

      // Re-dispatch: a driver gave the job back and another accepted it.
      // The card hold from the first accept is still valid, so reuse it
      // instead of placing a second hold on the passenger's card.
      // Only a hold the server placed for this ride counts: the payments
      // record is server-written, so a ride that arrived "authorized" with
      // any id (an altered app, audit 19 Nov 2026) gets a real hold here.
      if (after.paymentIntentId && after.paymentStatus === "authorized") {
        let ours = false;
        try {
          const held = await db.collection("payments")
              .doc(String(after.paymentIntentId)).get();
          ours = held.exists && held.data().rideId === rideId &&
            held.data().status === "authorized" &&
            // A hold from booking must still cover the fare: a passenger
            // who raised their offer since gets a new hold for the new
            // price (the old one is released below).
            (Number(held.data().amount) || 0) >=
              Math.round((Number(after.fareEstimate) || 0) * 100);
          if (!ours && held.exists && held.data().rideId === rideId &&
              held.data().status === "authorized") {
            await stripe.paymentIntents.cancel(String(after.paymentIntentId))
                .catch(() => null);
            await held.ref.update({status: "canceled",
              updatedAt: FV.serverTimestamp()}).catch(() => null);
          }
          if (ours) {
            await held.ref.update({
              driverId: driverId || null,
              updatedAt: FV.serverTimestamp(),
            });
          }
        } catch (error) {
          console.error("Could not check the ride's card hold:", error);
        }
        if (ours) return null;
        console.warn("Card hold not this ride's; placing a new one:", rideId);
      }

      // A hold that fails must not leave the ride "accepted": the driver
      // would drive to a pickup that will never pay. The ride goes back to
      // searching without this driver, both sides are told, and the
      // passenger can add a card to keep searching.
      const attempt = Number(after.paymentAttempts) || 0;
      const failHold = async (reason) => {
        const rideRef = db.collection("rides").doc(rideId);
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(rideRef);
          if (!snap.exists) return;
          const ride = snap.data();
          // Only undo the accept this run was authorising.
          if (ride.status !== "accepted" || ride.driverId !== driverId) {
            return;
          }
          // Read before any write (a transaction's rule). A follow-on job
          // ("Next job") is accepted while the driver is still on a trip:
          // its card failing must not free them from that trip, or their
          // location stops, dispatch treats them as free and the trip can be
          // left unpaid (audit 19 Nov 2026).
          const driverRef = driverId ?
            db.collection("drivers").doc(driverId) : null;
          const driverSnap = driverRef ? await tx.get(driverRef) : null;
          const d = driverSnap && driverSnap.exists ? driverSnap.data() : {};
          tx.update(rideRef, {
            status: "searching",
            driverId: null,
            acceptedAt: null,
            paymentStatus: "auth_failed",
            paymentFailure: {
              reason,
              at: admin.firestore.FieldValue.serverTimestamp(),
            },
            paymentAttempts: attempt + 1,
            declinedBy: driverId ?
              admin.firestore.FieldValue.arrayUnion(driverId) :
              ride.declinedBy || [],
            lastDriverCancelAt: admin.firestore.FieldValue.serverTimestamp(),
            // Our doing, not the driver's: no penalty (driverPenalty.js).
            serverReleasedAt: FV.serverTimestamp(),
          });
          // Still on another trip: leave them on it. followOn.forget
          // (notifyRideUpdates) takes this job off them as nextRideId.
          if (driverRef && driverSnap.exists &&
              !(d.currentRideId && d.currentRideId !== rideId)) {
            // Same release as when a driver gives a job back.
            tx.update(driverRef, {
              isOnRide: false,
              currentRideId: null,
              status: "online",
            });
          }
        });
        await sendPush([riderId], {
          title: "Card declined",
          body: "Your card was declined. Add a card to keep searching.",
          channelId: "trip-updates",
          data: {type: "trip", rideId},
        }).catch(() => null);
        if (driverId) {
          await sendPush([driverId], {
            title: "Job cancelled",
            body: "Job cancelled: the passenger's payment failed.",
            channelId: "trip-updates",
            data: {type: "trip", rideId},
          }).catch(() => null);
        }
      };

      let stripeCustomerId = null;
      let defaultPaymentMethodId = null;
      try {
        const riderDoc = await db.collection("riders").doc(riderId).get();
        const rider = riderDoc.exists ? riderDoc.data() : {};
        stripeCustomerId = rider.stripeCustomerId || null;
        defaultPaymentMethodId = rider.defaultPaymentMethodId || null;
      } catch (error) {
        console.error("❌ Could not read rider for hold:", error);
        return null;
      }

      if (!stripeCustomerId || !defaultPaymentMethodId) {
        console.log("❌ Missing Stripe setup, undoing accept:", rideId);
        await failHold("no_card");
        return null;
      }

      const estimatedAmount = Math.round((after.fareEstimate || 0) * 100);
      if (estimatedAmount <= 0) return null;

      try {
        // =========================
        // CREATE PAYMENT INTENT
        // =========================
        // The key changes per attempt: Stripe replays a declined result
        // for a reused key, which would make a new card fail too.
        const paymentIntent = await stripe.paymentIntents.create(
            {
              amount: estimatedAmount,
              currency: rideCurrency(after),
              customer: stripeCustomerId,
              payment_method: defaultPaymentMethodId,
              capture_method: "manual",
              confirm: true,
              off_session: true,
              metadata: {
                rideId,
                riderId,
                driverId: driverId || "",
              },
            },
            {
              idempotencyKey: attempt ?
                `auth_${rideId}_${attempt}` : `auth_${rideId}`,
            },
        );

        const paymentIntentId = paymentIntent.id;

        // =========================
        // CREATE PAYMENT RECORD
        // =========================
        await db.collection("payments").doc(paymentIntentId).set({
          rideId,
          riderId,
          driverId: driverId || null,

          stripePaymentIntentId: paymentIntentId,

          amount: estimatedAmount,
          currency: rideCurrency(after),

          status: "authorized",

          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });

        // =========================
        // UPDATE RIDE (MINIMAL)
        // =========================
        // A cold start can take most of a minute, and the passenger may
        // cancel meanwhile. cancelRidePayment found no hold to release then,
        // so this run releases it rather than stamping a hold on a ride that
        // has ended (it would sit on the card for up to 7 days).
        const rideRef = db.collection("rides").doc(rideId);
        const stillActive = await db.runTransaction(async (tx) => {
          const snap = await tx.get(rideRef);
          const ride = snap.exists ? snap.data() : null;
          const live = ["accepted", "arrived", "ongoing"];
          if (!ride || !live.includes(ride.status)) {
            return false;
          }
          tx.update(rideRef, {
            paymentIntentId,
            paymentStatus: "authorized",
            paymentFailure: admin.firestore.FieldValue.delete(),
          });
          return true;
        });

        if (!stillActive) {
          console.log("Ride ended during the hold, releasing:", rideId);
          await stripe.paymentIntents.cancel(paymentIntentId).catch((error) => {
            console.error("Could not release late hold:", rideId,
                error.message);
          });
          await db.collection("payments").doc(paymentIntentId).update({
            status: "canceled",
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          }).catch(() => null);
          return null;
        }

        console.log("✅ PAYMENT AUTHORIZED:", rideId);
        return null;
      } catch (error) {
        console.error("❌ AUTH FAILED:", rideId, error.message);
        await failHold(error.code || error.message || "declined");
        return null;
      }
    });

/* ======================================
   CHARGE ON RIDE COMPLETION
====================================== */

exports.chargeOnRideCompletion = functions
    .runWith({secrets: STRIPE_SECRETS}).firestore
    .document("rides/{rideId}")
    .onUpdate(async (change, context) => {
      const before = change.before.data();
      const after = change.after.data();
      const rideId = context.params.rideId;

      // Trigger only when completed
      if (before.status === "completed" || after.status !== "completed") {
        return null;
      }

      // The driver ended the trip away from the drop-off because the
      // passenger got out: charge the fare so far (as when the passenger
      // ends it early), using how far from the drop-off the driver's app
      // said they were. A passenger's early end already set its fare. Or
      // the trip went on past the drop-off: an extended trip, charged for
      // the extra miles (destinationChange.js).
      try {
        const settled = await settleCompletedFare(rideId, after);
        if (settled && settled.fare) {
          after.fare = settled.fare;
          console.log("🛑 Fare settled at completion:", rideId,
              after.fare.total);
        }
      } catch (error) {
        // Charge the agreed fare rather than nothing.
        console.error("❌ Fare so far failed, full fare:", rideId, error);
      }
      // A destination change accepted during the trip may have added a
      // second card hold, or cash for the driver to collect, after the
      // trigger's copy was taken.
      try {
        const fresh = await db.collection("rides").doc(rideId).get();
        if (fresh.exists) {
          const f = fresh.data();
          after.fare = f.fare || after.fare;
          after.extraHolds = f.extraHolds || [];
          after.cashExtraDue = f.cashExtraDue || 0;
        }
      } catch (error) {
        console.error("Could not re-read ride before charging:", rideId);
      }

      // Taxi firm jobs paid online are taken by fleetWeb.js, not here.
      if (after.source === "phone" && after.collectBy === "online") {
        return null;
      }

      // Cash: nothing to charge. Record the final amount, waiting included,
      // so the receipt and the passenger's screen show what was paid.
      if (after.paymentMethod === "cash") {
        const cfg = await loadAppConfig();
        const waiting = computeWaitingCharge(after, cfg.waiting);
        const base = after.fare && after.fare.total ?
          Number(after.fare.total) : 0;
        await db.collection("rides").doc(rideId).update({
          "paymentStatus": "cash",
          "fare.waitingCharge": waiting,
          "fare.finalTotal": Math.round((base + waiting) * 100) / 100,
        });
        return null;
      }

      const paymentIntentId = after.paymentIntentId;

      if (!paymentIntentId) {
        // A 100% promo: nothing was held because nothing is owed. That is
        // not a failed payment. creditPromoTopUp pays the driver the fare.
        const owedFare = Number((after.fare && after.fare.total) ||
          after.fareEstimate || 0);
        if (!(owedFare > 0)) {
          await db.collection("rides").doc(rideId).update({
            "paymentStatus": "no_charge",
            "fare.finalTotal": 0,
          });
          return null;
        }
        // No card hold was ever placed (no card on file, or authorisation
        // did not run). Say so on the ride instead of leaving it "pending"
        // for ever, so the passenger and support can see it.
        console.log("❌ Missing paymentIntentId");
        await db.collection("rides").doc(rideId).update({
          paymentStatus: "failed",
          paymentError: "no_card_hold",
        });
        await tellDriverUnpaid(after, rideId);
        await paymentAlerts.raise("card_capture_failed", rideId, {
          title: "Card trip finished with no card hold",
          detail: "Nothing was held on the passenger's card, so nothing " +
            "could be charged.",
          amount: owedFare, currency: rideCurrency(after).toUpperCase(),
          rideId, driverId: after.driverId || null,
          fleetId: after.fleetId || null,
        }).catch((e) => console.error("Alert failed:", rideId, e));
        return null;
      }

      // The hold must be one the server placed for this ride (payments is
      // server-written): never capture another ride's hold.
      const heldSnap = await db.collection("payments")
          .doc(String(paymentIntentId)).get().catch(() => null);
      if (!heldSnap || !heldSnap.exists ||
          heldSnap.data().rideId !== rideId) {
        console.error("❌ Card hold is not this ride's:", rideId,
            paymentIntentId);
        await db.collection("rides").doc(rideId).update({
          paymentStatus: "failed",
          paymentError: "hold_not_for_ride",
        });
        await tellDriverUnpaid(after, rideId);
        await paymentAlerts.raise("card_capture_failed", rideId, {
          title: "Card trip with a hold that is not its own",
          detail: "The trip's card hold was not placed for this trip, so " +
            "nothing was charged.",
          amount: Number((after.fare && after.fare.total) || 0),
          currency: rideCurrency(after).toUpperCase(),
          rideId, driverId: after.driverId || null,
          fleetId: after.fleetId || null, paymentIntentId,
        }).catch((e) => console.error("Alert failed:", rideId, e));
        return null;
      }

      // Ride credit taken off this charge (referrals.js), and whether any
      // card money was taken, so a failure can give the credit back.
      let creditMinor = 0;
      let cardCaptured = false;
      try {
      // =========================
      // MARK PROCESSING
      // =========================
        await heldSnap.ref.update({
          status: "processing",
          updatedAt: FV.serverTimestamp(),
        });

        let finalAmount = 0;
        const baseTotal = after.fare && after.fare.total ?
          Number(after.fare.total) : 0;

        // Waiting time at pickup, charged per the ride's booking terms.
        const appConfig = await loadAppConfig();
        const waitingFee = computeWaitingCharge(after, appConfig.waiting);
        const finalTotal = Math.round((baseTotal + waitingFee) * 100) / 100;

        // Part of a raised fare the card would not cover is paid to the
        // driver in cash (cashExtraDue, destinationChange.js): the card is
        // charged the rest.
        const cashMinor = Math.max(0,
            Math.round((Number(after.cashExtraDue) || 0) * 100));
        const extraHolds = Array.isArray(after.extraHolds) ?
          after.extraHolds : [];
        if (baseTotal > 0) {
          finalAmount = Math.max(0, Math.round(finalTotal * 100) - cashMinor);
        }
        // Ride credit from invite-a-friend comes off the card part, never
        // all of it (referrals.takeRideCredit leaves Stripe's smallest
        // charge). The driver is still credited the whole fare.
        if (finalAmount > 0) {
          try {
            creditMinor = await referrals.takeRideCredit(rideId, after,
                finalAmount, rideCurrency(after));
          } catch (error) {
            console.error("Ride credit not applied:", rideId, error.message);
            creditMinor = 0;
          }
          finalAmount -= creditMinor;
        }

        if (finalAmount <= 0) {
          // Nothing to take: free the hold and close the records.
          console.log("Nothing to charge, releasing hold:", rideId);
          await stripe.paymentIntents.cancel(paymentIntentId).catch((e) => {
            console.error("Could not release hold:", rideId, e.message);
          });
          await destinationChange.releaseExtraHolds(rideId, extraHolds);
          await db.collection("payments").doc(paymentIntentId).update({
            status: "canceled",
            updatedAt: FV.serverTimestamp(),
          });
          await db.collection("rides").doc(rideId).update({
            "paymentStatus": "no_charge",
            "fare.finalTotal": 0,
          });
          return null;
        }

        const paymentIntent = await stripe.paymentIntents.retrieve(
            paymentIntentId,
            {expand: ["payment_method"]},
        );

        // The card actually charged, so the app and the emailed receipt can
        // both name it instead of guessing at the rider's current default.
        const chargedCard = paymentIntent.payment_method &&
          paymentIntent.payment_method.card ?
          paymentIntent.payment_method.card : null;
        const cardLast4 = chargedCard ? chargedCard.last4 : null;
        const cardBrand = chargedCard ? chargedCard.brand : null;

        let capturedIntent;
        let extraChargeFailed = false;
        let extraChargeError = null;

        // =========================
        // NORMAL CAPTURE
        // =========================
        if (finalAmount <= paymentIntent.amount) {
          capturedIntent = await stripe.paymentIntents.capture(
              paymentIntentId,
              {
                amount_to_capture: finalAmount,
              },
              {
                idempotencyKey: `capture_${rideId}`,
              },
          );
          cardCaptured = true;
          // Any second hold is not needed.
          await destinationChange.releaseExtraHolds(rideId, extraHolds);
        } else {
        // =========================
        // OVERAGE HANDLING
        // =========================
          console.log("⚠️ Extra charge required");

          // Idempotent, so a retried run cannot capture twice.
          capturedIntent = await stripe.paymentIntents.capture(
              paymentIntentId,
              {amount_to_capture: paymentIntent.amount},
              {idempotencyKey: `capture_base_${rideId}`},
          );
          cardCaptured = true;

          // A second hold placed when the fare went up mid-trip covers the
          // next part; only what is still left is charged on its own.
          const fromHolds = await destinationChange.captureExtraHolds(rideId,
              extraHolds, finalAmount - paymentIntent.amount);
          const extraAmount = finalAmount - paymentIntent.amount - fromHolds;
          const pm = paymentIntent.payment_method &&
            paymentIntent.payment_method.id ?
            paymentIntent.payment_method.id : paymentIntent.payment_method;

          try {
            if (extraAmount > 0) {
              const extra = await stripe.paymentIntents.create(
                  {
                    amount: extraAmount,
                    currency: rideCurrency(after),
                    customer: paymentIntent.customer,
                    payment_method: pm,
                    confirm: true,
                    off_session: true,
                    metadata: {
                      rideId,
                      type: "extra_charge",
                    },
                  },
                  {
                    idempotencyKey: `extra_${rideId}`,
                  },
              );
              capturedIntent = extra;
            }
          } catch (extraError) {
            // The hold amount was taken; only the waiting charge failed.
            // Never mark a ride the passenger paid for as failed.
            console.error("⚠️ Extra charge failed:", rideId,
                extraError.message);
            extraChargeFailed = true;
            extraChargeError = extraError.message || "declined";
            finalAmount = paymentIntent.amount + fromHolds;
          }
        }

        // =========================
        // UPDATE PAYMENT SUCCESS
        // =========================
        await db.collection("payments").doc(paymentIntentId).update({
          status: "captured",
          capturedAt: FV.serverTimestamp(),
          amount: finalAmount,
          transactionId: capturedIntent.id,
          extraChargeFailed,
          extraChargeError,
          updatedAt: FV.serverTimestamp(),
        });

        // =========================
        // UPDATE RIDE (UI ONLY)
        // =========================
        // If the extra charge failed, the total actually taken is the
        // hold amount, and the waiting charge is recorded as unpaid.
        // fare.finalTotal stays the trip's price, ride credit included: the
        // driver's wallet is credited from it (TakeARoute pays the credit).
        await db.collection("rides").doc(rideId).update({
          "paymentStatus": "captured",
          "fare.waitingCharge": waitingFee,
          "fare.finalTotal": extraChargeFailed ?
            Math.round(finalAmount + cashMinor + creditMinor) / 100 :
            finalTotal,
          // The card and cash parts, when the driver collected some in cash.
          ...(cashMinor > 0 ? {"fare.cashExtra": cashMinor / 100} : {}),
          ...(cashMinor > 0 || creditMinor > 0 ?
            {"fare.cardTotal": finalAmount / 100} : {}),
          ...(creditMinor > 0 ? {"fare.creditApplied": creditMinor / 100} :
            {}),
          "extraChargeFailed": extraChargeFailed,
          "extraChargeError": extraChargeError,
          "cardLast4": cardLast4,
          "cardBrand": cardBrand,
        });

        console.log("✅ PAYMENT CAPTURED:", rideId);
        return null;
      } catch (error) {
        console.error("❌ PAYMENT FAILED:", error);

        // Nothing was taken from the card: the ride credit goes back.
        if (creditMinor > 0 && !cardCaptured) {
          await referrals.restoreRideCredit(rideId, after.riderId)
              .catch((e) => console.error("Credit not restored:", rideId, e));
        }

        await paymentAlerts.raise("card_capture_failed", rideId, {
          title: "Card payment failed after a trip",
          detail: String(error && error.message || error).slice(0, 300),
          amount: Number((after.fare && after.fare.total) || 0),
          currency: rideCurrency(after).toUpperCase(),
          rideId, driverId: after.driverId || null,
          fleetId: after.fleetId || null, paymentIntentId,
        });

        // The ride is marked failed whatever else goes wrong here.
        await db.collection("payments").doc(String(paymentIntentId)).set({
          status: "failed",
          error: String(error && error.message || error),
          updatedAt: FV.serverTimestamp(),
        }, {merge: true}).catch((e) =>
          console.error("Could not mark the payment failed:", rideId, e));

        await db.collection("rides").doc(rideId).update({
          paymentStatus: "failed",
        });
        await tellDriverUnpaid(after, rideId);

        return null;
      }
    });


/**
 * Tells the driver their last card trip was not paid: their completed
 * screen and earnings otherwise looked as if it would arrive (audit 19 Nov
 * 2026). The office has a payment alert for the same trip. Never throws.
 * @param {Object} ride Ride data.
 * @param {string} rideId Ride id.
 * @return {Promise<void>}
 */
async function tellDriverUnpaid(ride, rideId) {
  if (!ride || !ride.driverId) return;
  await sendPush([ride.driverId], {
    title: "Card payment didn't go through",
    body: "The passenger's card payment for your last trip didn't go " +
      "through. The office has been told and will sort it out; it's added " +
      "to your wallet once paid.",
    channelId: "trip-updates",
    data: {type: "trip", rideId},
  }).catch(() => null);
}

exports.stripeWebhook = functions
    .runWith({secrets: STRIPE_SECRETS.concat(["STRIPE_WEBHOOK_SECRET"])})
    .https.onRequest(async (req, res) => {
      const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET;

      let event;

      try {
        const sig = req.headers["stripe-signature"];

        event = stripe.webhooks.constructEvent(
            req.rawBody,
            sig,
            endpointSecret,
        );
      } catch (err) {
        console.log("❌ Signature verification failed:", err.message);
        return res.status(400).send("Webhook Error");
      }

      try {
        const type = event.type;
        const data = event.data;
        const object = data.object;

        // A cash trip paid by card instead (cardSwitch.js). Its
        // PaymentIntents carry a rideId too, so the lines below still run.
        await cardSwitch.onStripeEvent(event);

        // Safely extract rideId WITHOUT optional chaining
        let rideId = null;

        if (object.metadata && object.metadata.rideId) {
          rideId = object.metadata.rideId;
        }

        switch (type) {
          // ===========================
          // PAYMENT SUCCESS
          // ===========================
          case "payment_intent.succeeded": {
            // A fleet paying its subscription (fleetBilling.js).
            if (await fleetBilling.handleWebhookPayment(object)) break;
            if (!rideId) break;

            // Deliberately does NOT touch walletProcessed. That field is the
            // guard creditDriverWalletOnRideCompletion uses to decide whether
            // the driver has already been paid for this ride. Stripe fires
            // this webhook off the same capture that sets paymentStatus, so
            // whichever landed first won: if the webhook won, the credit
            // function saw walletProcessed already true and skipped, and the
            // driver was never paid for a ride the passenger was charged for.
            await db.collection("rides").doc(rideId).update({
              "payment.status": "paid",
              "payment.transactionId": object.id,
            });

            console.log("✅ Payment succeeded:", rideId);
            break;
          }

          // ===========================
          // PAYMENT FAILED
          // ===========================
          case "payment_intent.payment_failed": {
            if (!rideId) break;

            let errorMessage = "Payment failed";

            if (
              object.last_payment_error &&
          object.last_payment_error.message
            ) {
              errorMessage = object.last_payment_error.message;
            }

            await db.collection("rides").doc(rideId).update({
              "payment.status": "failed",
              "payment.error": errorMessage,
            });

            console.log("❌ Payment failed:", rideId);
            break;
          }

          // ===========================
          // PAYMENT CANCELED
          // ===========================
          case "payment_intent.canceled": {
            if (!rideId) break;

            await db.collection("rides").doc(rideId).update({
              "payment.status": "canceled",
            });

            console.log("🧯 Payment canceled:", rideId);
            break;
          }

          // ===========================
          // CAPTURABLE UPDATED
          // ===========================
          case "payment_intent.amount_capturable_updated": {
            console.log("📌 Capturable updated:", object.id);
            break;
          }

          default:
            console.log("Unhandled event:", type);
        }

        return res.json({received: true});
      } catch (error) {
        console.error("❌ Webhook error:", error);
        return res.status(500).send("Webhook failed");
      }
    });


/* ======================================
   PASSENGER ENDS THE TRIP EARLY
   The passenger's app marks the ride cancelled with endedEarly. Here it is
   completed instead, at the fare so far (endedEarlyFare), so the usual
   completion path charges the card (or records the cash due), pays the
   driver and sends the receipt. The trip ends where the driver's phone
   last reported.
====================================== */
exports.chargeTripEndedEarly = functions
    .runWith({secrets: STRIPE_SECRETS}).firestore
    .document("rides/{rideId}")
    .onUpdate(async (change, context) => {
      const before = change.before.data();
      const after = change.after.data();
      const rideId = context.params.rideId;
      if (!passengerEndedEarly(before, after)) return null;

      try {
        let endPoint = null;
        if (after.driverId) {
          const driverSnap = await db.collection("drivers")
              .doc(after.driverId).get();
          endPoint = driverSnap.exists ? driverSnap.data().location : null;
        }
        const cfg = await loadAppConfig();
        const fare = endedEarlyFare(after, endPoint, cfg.fares.minimumFare,
            toMillis(after.cancelledAt) || Date.now());
        const byDriver = after.cancelledBy === "driver";
        // Settings > Fares > "Passenger ends the trip early": the whole
        // agreed fare is due (percent still records how far they got).
        // Not when the driver ended it.
        const fullFare = !byDriver && Number(cfg.fares.earlyEndFullFare) > 0;
        if (fullFare) fare.total = fare.fullTotal;
        // FV, as admin.firestore.FieldValue is missing in the emulator.
        const FieldValue = FV;

        await db.collection("rides").doc(rideId).update({
          "status": "completed",
          "completedAt": FieldValue.serverTimestamp(),
          "expiresAt": FieldValue.serverTimestamp(),
          "endedEarlyBy": byDriver ? "driver" : "rider",
          "completedAwayFromDropoff": true,
          "endedAtLocation": endPoint && endPoint.latitude ?
            {latitude: endPoint.latitude, longitude: endPoint.longitude} :
            null,
          ...earlyEndFields(after.fare || {}, fare),
          ...(fullFare ? {"fare.endedEarlyFullFare": true} : {}),
          "cancelledBy": FieldValue.delete(),
          "cancelReason": FieldValue.delete(),
          "cancelledAt": FieldValue.delete(),
        });

        if (byDriver && after.riderId) {
          const amount = emailMoney(fare.total, rideCurrency(after));
          await sendPush([after.riderId], {
            channelId: "trip-updates",
            data: {type: "trip", rideId},
            title: "Your driver ended the trip early",
            body: after.paymentMethod === "cash" ?
              `You pay the fare so far: ${amount}.` :
              `You pay the fare so far: ${amount}, charged to your card.`,
          }).catch(() => null);
        } else if (after.driverId) {
          const amount = emailMoney(fare.total, rideCurrency(after));
          await sendPush([after.driverId], {
            channelId: "trip-updates",
            data: {type: "trip", rideId},
            title: "Passenger ended the trip early",
            body: after.paymentMethod === "cash" ?
              `${fullFare ? "Full fare" : "Fare so far"}: ${amount} ` +
              "(waiting time extra). Collect it in cash before they leave." :
              `${fullFare ? "Full fare" : "Fare so far"}: ${amount}. ` +
              "It is charged to their card.",
          }).catch(() => null);
        }
        console.log("🛑 Trip ended early:", rideId, fare);
      } catch (error) {
        // Better no charge than a hold left on the card.
        console.error("❌ Ended-early fare failed, releasing hold:", rideId,
            error);
        if (after.paymentIntentId) {
          await stripe.paymentIntents.cancel(after.paymentIntentId)
              .catch(() => null);
        }
      }
      return null;
    });

exports.cancelRidePayment = functions
    .runWith({secrets: STRIPE_SECRETS}).firestore
    .document("rides/{rideId}")
    .onUpdate(async (change, context) => {
      const before = change.before.data();
      const after = change.after.data();
      const rideId = context.params.rideId;

      // The app writes "cancelled", Stripe uses "canceled". Accept both.
      const cancelWords = ["canceled", "cancelled"];
      if (cancelWords.includes(before.status) ||
          !cancelWords.includes(after.status)) {
        return null;
      }

      // chargeTripEndedEarly charges the fare so far from this hold.
      if (passengerEndedEarly(before, after)) return null;

      // A second hold placed when the fare went up mid-trip
      // (destinationChange.js) is released with the trip.
      if (Array.isArray(after.extraHolds) && after.extraHolds.length) {
        await destinationChange.releaseExtraHolds(rideId, after.extraHolds);
      }

      const paymentIntentId = after.paymentIntentId;
      if (!paymentIntentId) return null;

      // A late cancel by the passenger: capture the fee from the hold and
      // release the rest, then pay the driver their share.
      const fee = cancellationFee(before, after);
      if (fee > 0) {
        let feeCaptured = false;
        try {
          const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
          const feeMinor = Math.min(Math.round(fee * 100), intent.amount);
          await stripe.paymentIntents.capture(paymentIntentId,
              {amount_to_capture: feeMinor},
              {idempotencyKey: `cancel_fee_${rideId}`});
          feeCaptured = true;

          const charged = feeMinor / 100;
          const policy = after.cancellationPolicy || {};
          const sharePct = Math.min(100,
              numSetting(policy, "driverSharePercent", 100));
          const driverShare = Math.round(charged * sharePct) / 100;

          await db.collection("payments").doc(paymentIntentId).update({
            status: "captured",
            capturedAt: FV.serverTimestamp(),
            amount: feeMinor,
            type: "cancellation_fee",
            updatedAt: FV.serverTimestamp(),
          });
          await db.collection("rides").doc(rideId).update({
            paymentStatus: "cancellation_fee",
            cancellationFee: charged,
            cancellationFeeDriverShare: driverShare,
          });

          // The receipt follows from this status. A no-show is told in
          // notifyRideUpdates.
          if (after.cancelledBy === "rider") {
            await sendPush([after.riderId], {
              channelId: "trip-updates",
              data: {type: "trip", rideId},
              title: "Cancellation fee charged",
              body: "A cancellation fee of " +
                emailMoney(charged, rideCurrency(after)) + " was charged, " +
                "as shown when you cancelled.",
            }).catch(() => null);
          }

          const driverId = after.driverId;
          if (driverId && driverShare > 0) {
            // A fleet driver's share goes to the fleet, like their fares.
            const walletRef = after.fleetId ?
              db.collection("fleetWallets").doc(after.fleetId) :
              db.collection("driverWallets").doc(driverId);
            await db.runTransaction(async (tx) => {
              const rideRef = db.collection("rides").doc(rideId);
              const rideSnap = await tx.get(rideRef);
              const paid = rideSnap.exists &&
                rideSnap.data().cancellationFeePaid;
              if (paid) return;
              const walletSnap = await tx.get(walletRef);
              if (walletSnap.exists) {
                tx.update(walletRef, {
                  availableBalance:
                    FV.increment(driverShare),
                  totalEarned:
                    FV.increment(driverShare),
                  updatedAt: FV.serverTimestamp(),
                });
              } else {
                tx.set(walletRef, {
                  availableBalance: driverShare,
                  totalEarned: driverShare,
                  pendingBalance: 0,
                  currency: rideCurrency(after).toUpperCase(),
                  walletStatus: "active",
                  createdAt: FV.serverTimestamp(),
                  updatedAt: FV.serverTimestamp(),
                });
              }
              tx.set(walletRef.collection("transactions").doc(), {
                type: "cancellation_fee",
                amount: driverShare,
                rideId,
                driverId,
                paymentIntentId,
                status: "cleared",
                description: "Cancellation fee for ride " + rideId,
                createdAt: FV.serverTimestamp(),
              });
              tx.update(db.collection("rides").doc(rideId),
                  {cancellationFeePaid: true});
            });
          }
          console.log("💷 Cancellation fee taken:", rideId, charged);
          return null;
        } catch (error) {
          if (feeCaptured) {
            // The fee is taken, so the hold is already settled: releasing it
            // would fail. What's left is the records or the driver's share,
            // kept here to be put right by hand.
            console.error("❌ Fee captured, bookkeeping failed:", rideId,
                error);
            await db.collection("failedWalletCredits").add({
              rideId,
              paymentIntentId,
              driverId: after.driverId || null,
              type: "cancellation_fee",
              error: String(error && error.message || error),
              createdAt: FV.serverTimestamp(),
            }).catch(() => null);
            await paymentAlerts.raise("cancellation_fee_records", rideId, {
              title: "Cancellation fee taken, records not updated",
              detail: "The fee was charged but the driver's share or the " +
                "records may be missing. " +
                String(error && error.message || error).slice(0, 200),
              amount: fee, currency: rideCurrency(after).toUpperCase(),
              rideId, driverId: after.driverId || null,
              fleetId: after.fleetId || null, paymentIntentId,
            });
            return null;
          }
          // Fall through and release the hold: better no fee than a stuck one.
          console.error("❌ Cancellation fee failed, releasing hold:", error);
        }
      }

      try {
      // 1. Cancel Stripe hold
        await stripe.paymentIntents.cancel(paymentIntentId);

        // 2. Update payments collection
        await db.collection("payments").doc(paymentIntentId).update({
          status: "canceled",
          updatedAt: FV.serverTimestamp(),
        });

        console.log("🧯 Payment canceled:", rideId);
        return null;
      } catch (error) {
        console.error("❌ Cancel failed:", error);
        return null;
      }
    });

exports.createWalletOnOnboardingComplete = functions.firestore
    .document("drivers/{driverId}")
    .onUpdate(async (change, context) => {
      const before = change.before.data();
      const after = change.after.data();

      // This trigger already runs on every position the driver's phone
      // saves, so it also notes when a car on a trip reaches the drop-off
      // (extended trips, destinationChange.js) and keeps the route driven
      // (routeTrail.js) without another function. The ride is read once,
      // and only while the driver is on a job and moved.
      const rideSnap = await routeTrail.rideFor(before, after);
      await destinationChange.notePosition(context.params.driverId, before,
          after, rideSnap).catch((error) => console.error(
          "Drop-off check failed:", context.params.driverId, error.message));
      await routeTrail.recordPosition(context.params.driverId, before, after,
          rideSnap, Date.parse(context.timestamp)).catch((error) =>
        console.error("Route trail failed:", context.params.driverId,
            error.message));

      const driverId = context.params.driverId;

      if (
        before.onboardingComplete !== true &&
      after.onboardingComplete === true
      ) {
        const walletRef = admin.firestore()
            .collection("driverWallets")
            .doc(driverId);

        try {
          const currency = (await loadAppConfig()).currency;
          await walletRef.create({
            availableBalance: 0,
            pendingBalance: 0,
            currency,
            walletStatus: "active",
            totalEarned: 0,
            totalWithdrawn: 0,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        } catch (error) {
        // already exists → ignore safely
          console.log("Wallet already exists for driver:", driverId);
        }
      }
    });


exports.creditDriverWalletOnRideCompletion = functions.firestore
    .document("rides/{rideId}")
    .onUpdate(async (change, context) => {
      const before = change.before.data();
      const after = change.after.data();
      const rideId = context.params.rideId;

      console.log("🔄 Checking ride:", rideId);

      const beforePaymentStatus = before && before.paymentStatus ?
      before.paymentStatus : null;
      const afterPaymentStatus = after && after.paymentStatus ?
      after.paymentStatus : null;

      const paymentJustCaptured =
      beforePaymentStatus !== "captured" &&
      afterPaymentStatus === "captured";

      const rideIsCompleted = after && after.status === "completed";
      const notProcessed = !(after && after.walletProcessed);

      console.log({
        beforePaymentStatus,
        afterPaymentStatus,
        paymentJustCaptured,
        rideIsCompleted,
        notProcessed,
      });

      if (!(paymentJustCaptured && rideIsCompleted && notProcessed)) {
        console.log("⛔ Conditions not met, skipping");
        return null;
      }

      const driverId = after && after.driverId ? after.driverId : null;
      if (!driverId) {
        console.error("❌ No driverId found on ride:", rideId);
        return null;
      }

      // Final total includes any waiting charge; older rides only have total.
      // Part the passenger paid the driver in cash (the card would not cover
      // a raised fare, destinationChange.js) is already in the driver's
      // hand, so only the card part is credited.
      const cashExtra = after && after.fare ?
        Math.max(0, Number(after.fare.cashExtra) || 0) : 0;
      const driverEarning = after && after.fare ?
        Math.round((Number(after.fare.finalTotal || after.fare.total || 0) -
          cashExtra) * 100) / 100 : 0;
      if (driverEarning <= 0) {
        console.error("❌ Invalid fare amount:", driverEarning);
        return null;
      }

      // FV (firebase-admin/firestore) rather than admin.firestore.FieldValue,
      // which the functions emulator leaves out, so the tests can run this.
      const db = admin.firestore();
      // A fleet driver's card earnings go to the fleet (tagFleetRides in
      // fleet.js sets fleetId when they accept), not to their own wallet.
      const fleetId = after.fleetId || null;
      const walletRef = fleetId ?
        db.collection("fleetWallets").doc(fleetId) :
        db.collection("driverWallets").doc(driverId);
      const rideRef = db.collection("rides").doc(rideId);

      try {
        await db.runTransaction(async (transaction) => {
          // Re-read the ride inside the transaction. The walletProcessed check
          // above is on the trigger's snapshot, which is a point-in-time copy;
          // Cloud Functions delivers at least once, so two deliveries of the
          // same event can both see it false and both credit the driver. This
          // is the check that actually makes the credit happen once.
          const rideSnap = await transaction.get(rideRef);
          if (!rideSnap.exists || rideSnap.data().walletProcessed === true) {
            console.log("Wallet already credited for", rideId, "— skipping");
            return;
          }

          const walletSnap = await transaction.get(walletRef);

          if (!walletSnap.exists) {
            transaction.set(walletRef, {
              availableBalance: driverEarning,
              totalEarned: driverEarning,
              pendingBalance: 0,
              currency: rideCurrency(rideSnap.data()).toUpperCase(),
              walletStatus: "active",
              createdAt: FV.serverTimestamp(),
              updatedAt: FV.serverTimestamp(),
            });
          } else {
            transaction.update(walletRef, {
              availableBalance: FV.increment(driverEarning),
              totalEarned: FV.increment(driverEarning),
              updatedAt: FV.serverTimestamp(),
            });
          }

          const walletTxRef = walletRef.collection("transactions").doc();
          transaction.set(walletTxRef, {
            type: "ride_earning",
            amount: driverEarning,
            rideId: rideId,
            driverId: driverId,
            paymentIntentId: after &&
            after.paymentIntentId ? after.paymentIntentId : null,
            status: "cleared",
            description: "Earnings from ride " + rideId,
            createdAt: FV.serverTimestamp(),
          });

          transaction.update(rideRef, {
            "walletProcessed": true,
            "earnings.driverEarning": driverEarning,
            "earnings.cashExtra": cashExtra,
            "earnings.paidTo": fleetId ? "fleet" : "driver",
            "earnings.creditedAt": FV.serverTimestamp(),
          });
        });

        console.log("✅ Wallet credited successfully:",
            rideId, "Amount:", driverEarning);
        return null;
      } catch (error) {
        console.error("❌ Wallet credit failed:", error);

        try {
          await db.collection("failedWalletCredits").add({
            rideId: rideId,
            driverId: driverId,
            amount: driverEarning,
            error: error.message,
            createdAt: FV.serverTimestamp(),
          });
        } catch (logError) {
          console.error("❌ Failed to log failure:", logError);
        }
        await paymentAlerts.raise("wallet_credit_failed", rideId, {
          title: "Trip paid, but the earnings were not credited",
          detail: String(error && error.message || error).slice(0, 300),
          amount: driverEarning,
          currency: rideCurrency(after).toUpperCase(),
          rideId, driverId, fleetId,
        });

        return null;
      }
    });

/* ---------------- promo codes are paid for by TakeARoute ----------------
   A promo code is TakeARoute's offer, so the driver is not out of pocket:
   once the trip is settled (card taken, cash, or nothing to take on a 100%
   code) the discount, VAT included, goes into the same wallet as the fare
   (the fleet's for a fleet driver). Its own wallet line, so the driver sees
   it and admin can add up what promos cost. Once per ride
   (promoTopUpProcessed, checked inside the transaction). */

/**
 * What TakeARoute owes the driver for a ride's promo, VAT included.
 * @param {Object} ride Ride data.
 * @return {number} Pounds, 2 dp; 0 when there is nothing to pay.
 */
function promoTopUpAmount(ride) {
  const fare = ride.fare || {};
  // An agreed (offered) price is what was charged; no promo applies to it,
  // nor to a bidding ride, whose price is the passenger's own offer.
  if (!fare.promoCode || fare.agreedPrice != null || ride.bidding === true) {
    return 0;
  }
  // Only a booking the server priced (checkAppFare wrote the discount), and
  // never a driver's own booking: TakeARoute pays this money itself.
  if (ride.pricing !== "checked" || !ride.priceCheck ||
      typeof ride.priceCheck.discountAmount !== "number") {
    return 0;
  }
  if (ride.riderId && ride.riderId === ride.driverId) return 0;
  // The server's own figures from the price check (priceCheck, which only
  // the server writes), never the booking's (audit 13 Dec 2026, C2). Checks
  // from before 13 Dec carry no VAT figure: the fare's, within 0-20%.
  const discount = Number(ride.priceCheck.discountAmount) || 0;
  if (!(discount > 0)) return 0;
  const vat = typeof ride.priceCheck.vatPercent === "number" ?
    ride.priceCheck.vatPercent :
    Math.min(20, Math.max(0, Number(fare.vatPercent) || 0));
  return Math.round(discount * (1 + vat / 100) * 100) / 100;
}

exports.creditPromoTopUp = functions.firestore
    .document("rides/{rideId}")
    .onUpdate(async (change, context) => {
      const before = change.before.data() || {};
      const after = change.after.data() || {};
      const rideId = context.params.rideId;
      const settled = ["captured", "cash", "no_charge"];
      if (after.status !== "completed" || after.promoTopUpProcessed ||
          !settled.includes(after.paymentStatus) ||
          settled.includes(before.paymentStatus) ||
          !after.driverId) {
        return null;
      }
      const amount = promoTopUpAmount(after);
      if (!(amount > 0)) return null;
      // Only a code the server took for this ride: the passenger's use of
      // it names the ride (checkNewRide). A code written on a ride some
      // other way is never paid (audit 13 Dec 2026, C2).
      const code = after.fare && after.fare.promoCode;
      const useSnap = promoCodeOk(code) && after.riderId ?
        await db.collection("promoCodes").doc(code).collection("uses")
            .doc(after.riderId).get().catch(() => null) : null;
      if (!useSnap || !useSnap.exists || useSnap.data().rideId !== rideId) {
        console.warn("Promo top-up: code not taken for this ride", rideId);
        return null;
      }

      const fleetId = after.fleetId || null;
      const walletRef = fleetId ?
        db.collection("fleetWallets").doc(fleetId) :
        db.collection("driverWallets").doc(after.driverId);
      const rideRef = db.collection("rides").doc(rideId);
      try {
        await db.runTransaction(async (tx) => {
          const rideSnap = await tx.get(rideRef);
          if (!rideSnap.exists || rideSnap.data().promoTopUpProcessed) return;
          const walletSnap = await tx.get(walletRef);
          if (!walletSnap.exists) {
            tx.set(walletRef, {
              availableBalance: amount, totalEarned: amount, pendingBalance: 0,
              currency: rideCurrency(after).toUpperCase(),
              walletStatus: "active",
              createdAt: FV.serverTimestamp(), updatedAt: FV.serverTimestamp(),
            });
          } else {
            tx.update(walletRef, {
              availableBalance: FV.increment(amount),
              totalEarned: FV.increment(amount),
              updatedAt: FV.serverTimestamp(),
            });
          }
          tx.set(walletRef.collection("transactions").doc(), {
            type: "promo_top_up", amount, rideId, driverId: after.driverId,
            promoCode: String(after.fare.promoCode), status: "cleared",
            description: "Promo paid by TakeARoute, ride " + rideId,
            createdAt: FV.serverTimestamp(),
          });
          tx.update(rideRef, {
            "promoTopUpProcessed": true,
            "earnings.promoTopUp": amount,
            "earnings.promoPaidTo": fleetId ? "fleet" : "driver",
          });
        });
        console.log("Promo top-up credited:", rideId, amount);
      } catch (error) {
        console.error("Promo top-up failed:", rideId, error);
        await paymentAlerts.raise("promo_top_up_failed", rideId, {
          title: "Promo not paid to the driver",
          detail: String(error && error.message || error).slice(0, 300),
          amount, currency: rideCurrency(after).toUpperCase(),
          rideId, driverId: after.driverId, fleetId,
        });
      }
      return null;
    });


exports.requestDriverPayout = functions
    .runWith({secrets: STRIPE_SECRETS})
    .https.onCall(async (data, context) => {
      const {amount} = data;
      const driverId = context.auth ? context.auth.uid : null;

      // Must be authenticated
      if (!driverId) {
        throw new functions.https.HttpsError("unauthenticated",
            "Login required");
      }

      const requestedAmount = Number(amount);

      if (!requestedAmount || requestedAmount <= 0) {
        throw new functions.https.HttpsError("invalid-argument",
            "Invalid amount");
      }

      // Minimum and currency come from the dashboard settings.
      const appConfig = await loadAppConfig();
      const MIN_PAYOUT = appConfig.drivers.minimumPayout;
      if (requestedAmount < MIN_PAYOUT) {
        throw new functions.https.HttpsError("failed-precondition",
            "Minimum payout is " + MIN_PAYOUT.toFixed(2));
      }

      const walletRef = db.collection("driverWallets").doc(driverId);
      const driverRef = db.collection("drivers").doc(driverId);

      // Company drivers in a fleet are paid by their fleet: their earnings
      // go to the fleet's wallet, so they cannot withdraw here.
      // Self-employed drivers (fleetDriverType "self") withdraw as normal.
      const who = await driverRef.get();
      if (who.exists && who.data().fleetId &&
          who.data().fleetDriverType !== "self") {
        throw new functions.https.HttpsError("failed-precondition",
            `Your earnings are paid to ${who.data().fleetName ||
              "your fleet"}. Please speak to your fleet about payment.`);
      }

      try {
        const result = await db.runTransaction(async (transaction) => {
          const walletSnap = await transaction.get(walletRef);
          const driverSnap = await transaction.get(driverRef);
          const secretSnap =
              await transaction.get(privacy.privateRef(driverId));

          if (!walletSnap.exists) {
            throw new functions.https.HttpsError("not-found",
                "Wallet not found");
          }

          if (!driverSnap.exists) {
            throw new functions.https.HttpsError("not-found",
                "Driver not found");
          }

          const wallet = walletSnap.data();
          const driver = Object.assign({}, driverSnap.data(),
              secretSnap.exists ? secretSnap.data() : {});
          // Only an approved driver is paid out (audit 13 Dec 2026, H5). A
          // suspended one can still ask, but an admin always checks it
          // (never paid automatically, below).
          if (driverSnap.data().approved !== true) {
            throw new functions.https.HttpsError("failed-precondition",
                "Payouts start once your application is approved.");
          }

          // Check sufficient balance
          if (wallet.availableBalance < requestedAmount) {
            throw new functions.https.HttpsError("failed-precondition",
                "Insufficient balance");
          }

          // Check bank details exist
          const accountDetails = driver.accountDetails || {};
          if (!accountDetails.sortCode || !accountDetails.accountNumber) {
            throw new functions.https.HttpsError("failed-precondition",
                "Bank details not provided");
          }

          const payoutId = db.collection("driverPayouts").doc().id;
          const payoutRef = db.collection("driverPayouts").doc(payoutId);
          const now = admin.firestore.FieldValue.serverTimestamp();

          // Deduct from available balance
          transaction.update(walletRef, {
            availableBalance: admin.firestore.FieldValue.
                increment(-requestedAmount),
            updatedAt: now,
          });

          // Create payout record
          transaction.set(payoutRef, {
            driverId: driverId,
            amount: requestedAmount,
            currency: appConfig.currency,
            status: "pending_admin",
            method: "bank_transfer",
            bankDetails: {
              accountHolder: accountDetails.accountHolder || "",
              accountNumber: accountDetails.accountNumber || "",
              sortCode: accountDetails.sortCode || "",
            },
            requestedAt: now,
            createdAt: now,
            updatedAt: now,
          });

          // Add transaction record to wallet
          const walletTxRef = walletRef.collection("transactions").doc();
          transaction.set(walletTxRef, {
            type: "payout_request",
            amount: -requestedAmount,
            payoutId: payoutId,
            status: "pending",
            description: "Payout request #" + payoutId,
            createdAt: now,
          });

          return {payoutId: payoutId, amount:
        requestedAmount, status: "pending_admin",
          autoPayout: driver.autoPayout === true && driver.blocked !== true,
          driver};
        });

        console.log("New payout request:", result.payoutId,
            "Driver:", driverId, "Amount:", requestedAmount);

        // Drivers an admin has switched to automatic payouts are paid straight
        // to their bank; anything that stops that leaves the request in the
        // admin queue with a note saying why.
        if (result.autoPayout) {
          const outcome = await autoSettlePayout(result.payoutId, driverId,
              requestedAmount, appConfig.currency, result.driver,
              appConfig.drivers.instantPayouts === 1);
          return {payoutId: result.payoutId, amount: requestedAmount,
            status: outcome.status};
        }

        return {payoutId: result.payoutId, amount: requestedAmount,
          status: "pending_admin"};
      } catch (error) {
        console.error("Payout request failed:", error);
        throw error;
      }
    });

/* ======================================
   ADMIN GUARD
   Caller must have an active admins/{uid} document.
====================================== */
/**
 * Throws unless the caller is a signed-in, active admin.
 * @param {object} context Callable function context.
 * @return {Promise<string>} The admin uid.
 */
async function assertAdmin(context) {
  const uid = context.auth ? context.auth.uid : null;
  if (!uid) {
    throw new functions.https.HttpsError("unauthenticated", "Login required");
  }
  // Also refuses an admin who must sign in with a code and didn't
  // (twoStep.js).
  const me = await adminAllowed(db, context, functions.https.HttpsError);
  if (!me) {
    throw new functions.https.HttpsError("permission-denied", "Admin only");
  }
  return uid;
}

/**
 * Marks a pending payout as paid and settles the wallet ledger. Shared by
 * the admin's "Mark paid" and automatic Stripe transfers.
 * @param {FirebaseFirestore.Transaction} transaction Open transaction.
 * @param {FirebaseFirestore.DocumentReference} payoutRef Payout document.
 * @param {Object} payout Payout data as read inside the transaction.
 * @param {Object} fields Extra fields to record on the payout.
 * @param {FirebaseFirestore.QuerySnapshot} walletTxQuery Wallet transaction
 *   rows for this payout, read before the transaction's writes.
 */
function settlePayout(transaction, payoutRef, payout, fields, walletTxQuery) {
  const now = admin.firestore.FieldValue.serverTimestamp();

  transaction.update(payoutRef, {
    status: "completed",
    completedAt: now,
    updatedAt: now,
    ...fields,
  });

  if (walletTxQuery && !walletTxQuery.empty) {
    transaction.update(walletTxQuery.docs[0].ref, {
      status: "completed",
      updatedAt: now,
    });
  }

  const walletRef = db.collection("driverWallets").doc(payout.driverId);
  transaction.update(walletRef, {
    totalWithdrawn: admin.firestore.FieldValue.increment(payout.amount),
    lastPayoutAt: now,
    updatedAt: now,
  });
}

/* ======================================
   AUTOMATIC PAYOUTS
   Drivers an admin switches to automatic payouts are paid straight to the
   bank details they gave us. Each such driver gets a Stripe connected
   account that TakeARoute controls completely (no Stripe dashboard, no
   Stripe onboarding for the driver): it is built from the details the app
   already collected, and the driver agrees to the Stripe Connected Account
   Agreement in the app when adding their bank details. A withdrawal is a
   transfer from our Stripe balance to that account, then a payout from it
   to the driver's bank, instant when the dashboard setting allows.
   TakeARoute is responsible for checking who each driver is.
   Anything that stops a payout leaves it in the admin queue with a note.
====================================== */

/**
 * Stable fingerprint of the bank details an external account was made from,
 * so a change of account adds a new one.
 * @param {Object} accountDetails Driver's accountDetails.
 * @return {string} Fingerprint.
 */
function bankFingerprint(accountDetails) {
  const digits = (value) => String(value || "").replace(/\D/g, "");
  return digits(accountDetails.sortCode) + ":" +
    digits(accountDetails.accountNumber);
}

/**
 * Splits the single-line UK address the app collects ("house, street,
 * town, postcode") into what Stripe needs.
 * @param {string} raw Address as typed.
 * @return {Object} Stripe address.
 */
function splitUkAddress(raw) {
  const text = String(raw || "").replace(/\s+/g, " ").trim();
  const postcodeMatch =
    /([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})\s*$/i.exec(text);
  const postcode = postcodeMatch ?
    `${postcodeMatch[1]} ${postcodeMatch[2]}`.toUpperCase() : undefined;
  const rest = (postcodeMatch ? text.slice(0, postcodeMatch.index) : text)
      .replace(/[,\s]+$/, "");
  const parts = rest.split(",").map((p) => p.trim()).filter(Boolean);
  let city = parts.length > 1 ? parts.pop() : undefined;
  if (!city && parts.length === 1) {
    // No commas ("7 Park Road Leeds"): the last word is most likely the town.
    const words = parts[0].split(" ");
    if (words.length > 2) {
      city = words.pop();
      parts[0] = words.join(" ");
    }
  }
  return {
    line1: parts.join(", ") || undefined,
    city,
    postal_code: postcode,
    country: "GB",
  };
}

/**
 * DD/MM/YYYY (as the app collects it) to Stripe's date parts.
 * @param {string} value Date of birth.
 * @return {Object|undefined} {day, month, year}.
 */
function splitDob(value) {
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(value || ""));
  if (!match) return undefined;
  return {day: Number(match[1]), month: Number(match[2]),
    year: Number(match[3])};
}

/**
 * Stripe's wording for requirements, made readable for the admin note.
 * @param {Array<string>} due requirements.currently_due.
 * @return {string} Short list.
 */
function describeRequirements(due) {
  const labels = {
    "individual.first_name": "first name",
    "individual.last_name": "last name",
    "individual.dob.day": "date of birth",
    "individual.address.line1": "home address",
    "individual.address.city": "town in the home address",
    "individual.address.postal_code": "postcode in the home address",
    "tos_acceptance.date": "acceptance of the Stripe agreement",
    "external_account": "bank details",
  };
  const named = [...new Set(due.map((key) => labels[key] ||
    (key.startsWith("individual.dob") ? "date of birth" : null) ||
    (key.startsWith("individual.verification") ? "identity document" :
      key)))];
  return named.join(", ");
}

/**
 * The driver agrees to the Stripe Connected Account Agreement when adding
 * bank details (or on the Withdraw screen if they added them before this
 * existed). Stripe needs the time and IP of that agreement.
 */
exports.recordPayoutTermsAcceptance = functions.https.onCall(
    async (data, context) => {
      const driverId = context.auth ? context.auth.uid : null;
      if (!driverId) {
        throw new functions.https.HttpsError("unauthenticated",
            "Login required");
      }
      const req = context.rawRequest || {};
      const forwarded = String((req.headers &&
        req.headers["x-forwarded-for"]) || "").split(",")[0].trim();
      await privacy.privateRef(driverId).set({
        payoutTermsAcceptance: {
          date: Math.floor(Date.now() / 1000),
          ip: forwarded || req.ip || null,
          userAgent: (req.headers && req.headers["user-agent"]) || null,
          agreement: "stripe_connected_account_agreement",
        },
      }, {merge: true});
      return {ok: true};
    });

/**
 * Makes sure the driver has a TakeARoute-controlled Stripe account that can
 * receive payouts to their current bank details, creating or updating it
 * from what the app collected.
 * @param {string} driverId Driver uid.
 * @param {Object} driver Driver document.
 * @return {Promise<string>} Connected account id.
 */
async function ensurePayoutAccount(driverId, driver) {
  const details = driver.accountDetails || {};
  if (!details.sortCode || !details.accountNumber) {
    throw new Error("No bank details on file.");
  }
  const terms = driver.payoutTermsAcceptance;
  if (!terms || !terms.date || !terms.ip) {
    throw new Error("The driver has not agreed to the Stripe Connected " +
      "Account Agreement yet. They can do it on the Withdraw screen.");
  }

  const secretRef = privacy.privateRef(driverId);
  const bank = {
    object: "bank_account",
    country: "GB",
    currency: "gbp",
    account_holder_name: String(details.accountHolder ||
      driver.fullName || "").trim(),
    routing_number: String(details.sortCode).replace(/\D/g, ""),
    account_number: String(details.accountNumber).replace(/\D/g, ""),
  };
  const fingerprint = bankFingerprint(details);
  const individual = {
    first_name: driver.firstName || undefined,
    last_name: driver.lastName || undefined,
    dob: splitDob(driver.dob),
    address: splitUkAddress(driver.address),
    email: driver.email || undefined,
    phone: driver.phoneNumber || driver.phone || undefined,
  };

  let accountId = driver.payoutAccountId || null;
  let account;
  if (!accountId) {
    account = await stripe.accounts.create({
      country: "GB",
      business_type: "individual",
      controller: {
        stripe_dashboard: {type: "none"},
        fees: {payer: "application"},
        losses: {payments: "application"},
        requirement_collection: "application",
      },
      capabilities: {transfers: {requested: true}},
      business_profile: {
        mcc: "4121",
        url: "https://www.takearoute.co.uk",
        product_description: "Private hire driver on TakeARoute",
      },
      individual,
      external_account: bank,
      tos_acceptance: {
        date: terms.date,
        ip: terms.ip,
        user_agent: terms.userAgent || undefined,
      },
      settings: {payouts: {schedule: {interval: "manual"}}},
      metadata: {driverId},
    }, {idempotencyKey: "payout_account_" + driverId});
    accountId = account.id;
    await secretRef.set({
      payoutAccountId: accountId,
      payoutAccountFingerprint: fingerprint,
    }, {merge: true});
  } else {
    account = await stripe.accounts.update(accountId, {individual});
    if (driver.payoutAccountFingerprint !== fingerprint) {
      await stripe.accounts.createExternalAccount(accountId, {
        external_account: bank,
        default_for_currency: true,
      });
      await secretRef.set({payoutAccountFingerprint: fingerprint},
          {merge: true});
      account = await stripe.accounts.retrieve(accountId);
    }
  }

  const due = (account.requirements && account.requirements.currently_due) ||
    [];
  if (due.length) {
    throw new Error("Stripe needs more details before paying this driver: " +
      describeRequirements(due) + ".");
  }
  if (!account.payouts_enabled) {
    throw new Error("Stripe has not enabled payouts for this driver yet " +
      "(details are being checked).");
  }
  return accountId;
}

/**
 * Pays a fresh payout request straight to the driver's bank. On any
 * problem the request stays pending_admin with a note saying why.
 * @param {string} payoutId Payout document id.
 * @param {string} driverId Driver uid.
 * @param {number} amount Major units.
 * @param {string} currency ISO code.
 * @param {Object} driver Driver document as read at request time.
 * @param {boolean} instant Whether instant payouts are switched on.
 * @return {Promise<{status: string}>} Resulting payout status.
 */
async function autoSettlePayout(payoutId, driverId, amount, currency, driver,
    instant) {
  const payoutRef = db.collection("driverPayouts").doc(payoutId);
  const leaveForAdmin = async (note, outcome) => {
    await payoutRef.update({
      autoPayout: outcome || "skipped",
      autoPayoutNote: note,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return {status: "pending_admin"};
  };

  if (String(currency || "GBP").toUpperCase() !== "GBP") {
    return leaveForAdmin("Automatic payouts are only available in GBP.");
  }

  let accountId;
  try {
    accountId = await ensurePayoutAccount(driverId,
        await privacy.withPrivate(driverId, driver));
  } catch (error) {
    console.error("Payout account setup failed:", payoutId, error);
    return leaveForAdmin(
        error.message || "Could not set up the payout account.", "failed");
  }

  const pence = Math.round(amount * 100);
  // From here money can move, so the request must never look untouched.
  // Staff cannot mark it paid or reject it while this says in_progress.
  let transfer = null;
  let payout = null;
  try {
    await payoutRef.update({
      autoPayout: "in_progress",
      autoPayoutStartedAt: admin.firestore.FieldValue.serverTimestamp(),
      payoutAccountId: accountId,
    });
    transfer = await stripe.transfers.create({
      amount: pence,
      currency: "gbp",
      destination: accountId,
      description: "TakeARoute payout " + payoutId,
      metadata: {payoutId, driverId},
    }, {idempotencyKey: "payout_transfer_" + payoutId});
    await payoutRef.update({transferId: transfer.id, stripeFundsHeld: true});

    const sendPayout = (method) => stripe.payouts.create({
      amount: pence,
      currency: "gbp",
      method,
      statement_descriptor: "TAKEAROUTE PAYOUT",
      metadata: {payoutId, driverId},
    }, {
      stripeAccount: accountId,
      idempotencyKey: `payout_${method}_${payoutId}`,
    });

    if (instant) {
      try {
        payout = await sendPayout("instant");
      } catch (error) {
        // Not every bank takes instant payouts; standard always works.
        console.log("Instant payout unavailable, using standard:",
            error.message);
      }
    }
    if (!payout) payout = await sendPayout("standard");

    const walletTxQuery = await db
        .collection("driverWallets").doc(driverId)
        .collection("transactions")
        .where("payoutId", "==", payoutId)
        .limit(1)
        .get();

    await db.runTransaction(async (transaction) => {
      const snap = await transaction.get(payoutRef);
      const record = snap.data();
      if (!snap.exists || record.status !== "pending_admin") return;
      settlePayout(transaction, payoutRef, record, {
        method: "bank_transfer",
        payoutSpeed: payout.method,
        processedBy: "auto",
        processedAt: admin.firestore.FieldValue.serverTimestamp(),
        transactionReference: transfer.id,
        stripePayoutId: payout.id,
        payoutAccountId: accountId,
        transferId: transfer.id,
        stripeFundsHeld: false,
        expectedArrival: payout.arrival_date ?
          new Date(payout.arrival_date * 1000).toISOString() : null,
        adminNotes: "Sent automatically to the driver's bank.",
        autoPayout: "completed",
      }, walletTxQuery);
    });

    await sendPush([driverId], {
      title: "Payout sent",
      body: payout.method === "instant" ?
        "Your withdrawal is on its way and should arrive in minutes." :
        "Your withdrawal is on its way to your bank.",
      channelId: "general",
      data: {type: "payout"},
    }).catch(() => null);
    return {status: "completed"};
  } catch (error) {
    console.error("Automatic payout failed:", payoutId, error);
    const why = error.message || "The bank transfer could not be sent.";
    if (!transfer) {
      // A dropped connection can hide a transfer that did go through, so
      // that stays in_progress and resolveHeldDriverPayout looks in Stripe.
      if (["StripeConnectionError", "StripeAPIError"].includes(error.type)) {
        await payoutRef.update({autoPayoutNote: `${why} Do not mark this ` +
          "as paid until Stripe has been checked (Retry does that).",
        updatedAt: admin.firestore.FieldValue.serverTimestamp()})
            .catch(() => null);
        return {status: "pending_admin"};
      }
      return leaveForAdmin(why, "failed");
    }
    await payoutRef.update({
      autoPayout: "failed",
      stripeFundsHeld: true,
      transferId: transfer.id,
      stripePayoutId: payout ? payout.id : null,
      autoPayoutNote: payout ?
        "The bank payout was sent but could not be recorded. Do not mark " +
          "this as paid: use Retry to record it." :
        `The money is in the driver's Stripe account but did not reach ` +
          `their bank (${why}). Do not mark this as paid: use Retry or ` +
          "Reverse.",
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }).catch((e) => console.error("Could not flag payout:", payoutId, e));
    await paymentAlerts.raise("payout_stuck", payoutId, {
      title: "Driver payout stuck in Stripe",
      detail: why.slice(0, 300), amount, currency: "GBP",
      driverId, payoutId,
    });
    return {status: "pending_admin"};
  }
}

/**
 * Stripe tells us when a driver's payout reaches their bank, fails or is
 * cancelled. Add a Connect webhook endpoint ("Events on connected
 * accounts") for payout.paid, payout.failed and payout.canceled pointing at
 * this function, and set its signing secret as STRIPE_PAYOUT_WEBHOOK_SECRET.
 */
exports.stripePayoutWebhook = functions
    .runWith({secrets: STRIPE_SECRETS.concat(PAYOUTS_SECRETS)})
    .https.onRequest(async (req, res) => {
      let event;
      try {
        const secret = process.env.STRIPE_PAYOUT_WEBHOOK_SECRET || "";
        if (!secret.startsWith("whsec_")) {
          throw new Error("STRIPE_PAYOUT_WEBHOOK_SECRET is not set");
        }
        event = stripe.webhooks.constructEvent(req.rawBody,
            req.headers["stripe-signature"], secret);
      } catch (err) {
        console.log("Payout webhook signature failed:", err.message);
        return res.status(400).send("Webhook Error");
      }
      try {
        if (!["payout.paid", "payout.failed", "payout.canceled"]
            .includes(event.type)) {
          return res.status(200).send("ignored");
        }
        const stripePayout = event.data.object;
        const match = await db.collection("driverPayouts")
            .where("stripePayoutId", "==", stripePayout.id).limit(1).get();
        if (match.empty) return res.status(200).send("no payout");
        const payoutRef = match.docs[0].ref;
        const record = match.docs[0].data();
        const now = admin.firestore.FieldValue.serverTimestamp();

        if (event.type === "payout.paid") {
          await payoutRef.update({settledAt: now, updatedAt: now});
          return res.status(200).send("ok");
        }

        // The money did not reach the bank. It is back in the driver's
        // Stripe account; the request returns to the admin queue and the
        // wallet's paid-out total no longer counts it.
        // Stripe can send this event twice: only the first one counts.
        const undone = await db.runTransaction(async (transaction) => {
          const fresh = await transaction.get(payoutRef);
          if (!fresh.exists || fresh.data().status !== "completed") {
            return false;
          }
          transaction.update(payoutRef, {
            status: "pending_admin",
            autoPayout: "failed",
            stripeFundsHeld: true,
            transferId: record.transferId || record.transactionReference ||
              null,
            autoPayoutNote: `The bank ${event.type === "payout.failed" ?
              "rejected" : "did not receive"} the payout` +
              (stripePayout.failure_message ?
                `: ${stripePayout.failure_message}` : ".") +
              " The money is in the driver's Stripe account. Do not mark " +
              "this as paid: use Retry once the bank details are right, " +
              "or Reverse to take the money back.",
            completedAt: null,
            updatedAt: now,
          });
          transaction.update(
              db.collection("driverWallets").doc(record.driverId), {
                totalWithdrawn: admin.firestore.FieldValue
                    .increment(-(record.amount || 0)),
                updatedAt: now,
              });
          return true;
        });
        if (!undone) return res.status(200).send("already handled");
        await paymentAlerts.raise("payout_bounced", stripePayout.id, {
          title: "Driver payout came back from the bank",
          detail: String(stripePayout.failure_message ||
            "The bank did not accept it.").slice(0, 300),
          amount: record.amount || 0, currency: record.currency || "GBP",
          driverId: record.driverId, payoutId: payoutRef.id,
        });
        await sendPush([record.driverId], {
          title: "Payout delayed",
          body: "Your bank returned the transfer. Our team will sort it.",
          channelId: "general",
          data: {type: "payout"},
        });
        return res.status(200).send("ok");
      } catch (error) {
        console.error("Payout webhook failed:", error);
        return res.status(500).send("error");
      }
    });

/**
 * Why a payout request cannot be marked paid or rejected by hand, if so.
 * Paying by hand while the money sits in the driver's Stripe account pays
 * them twice; rejecting puts it in their wallet as well.
 * @param {Object} payout Payout data.
 * @return {?string} Message for the admin, or null when it is safe.
 */
function payoutHeldReason(payout) {
  if (payout.stripeFundsHeld === true) {
    return "This payout's money is in the driver's Stripe account. Retry it " +
      "or Reverse it instead.";
  }
  if (payout.autoPayout === "in_progress") {
    return "An automatic payout started for this request and has not " +
      "finished. Wait a few minutes, then use Retry to check Stripe.";
  }
  return null;
}

// A position older than this is not where the driver is now (app closed, no
// signal). Longer than the zone queues' limit because a phone in the
// background can still answer a ring.
const OFFER_STALE_MS = 15 * 60 * 1000;

/**
 * Whether a driver's membership stops them working: suspended for not
 * paying, or ended because they switched auto-renew off.
 * @param {Object} driver Driver document.
 * @return {boolean} Suspended or expired.
 */
function membershipSuspended(driver) {
  return Boolean(driver && driver.subscription &&
    ["suspended", "expired"].includes(driver.subscription.status));
}

/**
 * Whether a driver's last reported position is too old to offer them a job.
 * @param {Object} driver Driver document.
 * @return {boolean} Stale.
 */
function positionStale(driver) {
  const seen = toMillis(driver && driver.lastUpdated);
  return seen !== null && Date.now() - seen > OFFER_STALE_MS;
}

/**
 * True when any of a driver's dated documents has passed its expiry.
 * @param {Object} driver Driver document.
 * @return {boolean} Expired.
 */
function hasExpiredDocument(driver) {
  const expiry = (driver && driver.documentExpiry) || {};
  const today = new Date().toISOString().slice(0, 10);
  return Object.values(expiry).some((raw) => {
    const value = raw && raw.toDate ?
      raw.toDate().toISOString().slice(0, 10) : String(raw || "");
    return /^\d{4}-\d{2}-\d{2}$/.test(value) && value < today;
  });
}

exports.completeDriverPayout = functions.https.onCall(async (data, context) => {
  const {payoutId, transactionReference, adminNotes} = data;
  const adminId = await assertAdmin(context);

  if (!transactionReference) {
    throw new functions.https.HttpsError("invalid-argument",
        "Transaction reference required");
  }

  const payoutRef = db.collection("driverPayouts").doc(payoutId);

  try {
    await db.runTransaction(async (transaction) => {
      const payoutSnap = await transaction.get(payoutRef);

      if (!payoutSnap.exists) {
        throw new functions.https.HttpsError("not-found", "Payout not found");
      }

      const payout = payoutSnap.data();

      if (payout.status !== "pending_admin") {
        throw new functions.https.HttpsError("failed-precondition",
            "Payout not in pending status");
      }
      if (payoutHeldReason(payout)) {
        throw new functions.https.HttpsError("failed-precondition",
            payoutHeldReason(payout));
      }

      const walletTxQuery = await db
          .collection("driverWallets")
          .doc(payout.driverId)
          .collection("transactions")
          .where("payoutId", "==", payoutId)
          .limit(1)
          .get();

      settlePayout(transaction, payoutRef, payout, {
        processedBy: adminId,
        processedAt: admin.firestore.FieldValue.serverTimestamp(),
        transactionReference: transactionReference,
        adminNotes: adminNotes || "",
      }, walletTxQuery);
    });

    return {success: true, payoutId: payoutId};
  } catch (error) {
    console.error("Complete payout failed:", error);
    throw error;
  }
});

/* An automatic payout got stuck with the money in the driver's Stripe
   account (stripeFundsHeld) or stopped part way (autoPayout "in_progress").
   retry sends it to their bank again, or records one that did go; reverse
   takes the money back to TakeARoute, after which the request can be paid
   by hand or rejected as usual. */
exports.resolveHeldDriverPayout = functions
    .runWith({secrets: STRIPE_SECRETS})
    .https.onCall(async (data, context) => {
      const {HttpsError} = functions.https;
      const adminId = await assertAdmin(context);
      const payoutId = String((data && data.payoutId) || "");
      const action = data && data.action;
      if (!payoutId || !["retry", "reverse"].includes(action)) {
        throw new HttpsError("invalid-argument", "Choose retry or reverse.");
      }
      const payoutRef = db.collection("driverPayouts").doc(payoutId);
      const snap = await payoutRef.get();
      const record = snap.exists ? snap.data() : null;
      if (!record) throw new HttpsError("not-found", "Payout not found");
      if (record.status !== "pending_admin" || !payoutHeldReason(record)) {
        throw new HttpsError("failed-precondition",
            "No money is held in Stripe for this payout.");
      }
      if (record.stripeFundsHeld !== true && Date.now() -
          (toMillis(record.autoPayoutStartedAt) || 0) < 15 * 60 * 1000) {
        throw new HttpsError("failed-precondition",
            "This payout is still running. Try again in a few minutes.");
      }
      const now = FV.serverTimestamp();
      const driverSnap = await db.collection("drivers")
          .doc(record.driverId).get();
      const driver = driverSnap.exists ? driverSnap.data() : {};
      let accountId = record.payoutAccountId || driver.payoutAccountId || null;

      try {
        let transferId = record.transferId || null;
        if (!transferId && accountId) {
          const list = await stripe.transfers.list(
              {destination: accountId, limit: 100});
          const found = list.data.find((t) =>
            t.metadata && t.metadata.payoutId === payoutId);
          transferId = found ? found.id : null;
        }
        if (!transferId) {
          await payoutRef.update({autoPayout: "failed", stripeFundsHeld: false,
            autoPayoutNote: "Stripe shows no money was moved for this " +
              "request. It can be paid by hand or rejected.",
            updatedAt: now});
          return {result: "no_money_moved"};
        }
        const sent = record.stripePayoutId ?
          await stripe.payouts.retrieve(record.stripePayoutId,
              {stripeAccount: accountId}) : null;
        const onItsWay = sent && !["failed", "canceled"].includes(sent.status);

        if (action === "reverse") {
          if (onItsWay) {
            throw new HttpsError("failed-precondition",
                "This money has already been sent to the driver's bank.");
          }
          const reversal = await stripe.transfers.createReversal(transferId,
              {metadata: {payoutId}},
              {idempotencyKey: `reverse_${payoutId}_${transferId}`});
          await payoutRef.update({autoPayout: "reversed",
            stripeFundsHeld: false, transferReversalId: reversal.id,
            transferReversedAt: now, transferReversedBy: adminId,
            autoPayoutNote: "The money was taken back from the driver's " +
              "Stripe account. This request can now be paid by hand or " +
              "rejected.",
            updatedAt: now});
          return {result: "reversed"};
        }

        accountId = await ensurePayoutAccount(record.driverId,
            await privacy.withPrivate(record.driverId, driver));
        const attempt = Number(record.payoutRetries || 0) + 1;
        const payout = onItsWay ? sent : await stripe.payouts.create({
          amount: Math.round(Number(record.amount) * 100),
          currency: "gbp",
          method: "standard",
          statement_descriptor: "TAKEAROUTE PAYOUT",
          metadata: {payoutId, driverId: record.driverId},
        }, {
          stripeAccount: accountId,
          idempotencyKey: `payout_retry_${attempt}_${payoutId}`,
        });
        const walletTxQuery = await db
            .collection("driverWallets").doc(record.driverId)
            .collection("transactions")
            .where("payoutId", "==", payoutId)
            .limit(1)
            .get();
        await db.runTransaction(async (tx) => {
          const fresh = await tx.get(payoutRef);
          if (!fresh.exists || fresh.data().status !== "pending_admin") return;
          settlePayout(tx, payoutRef, fresh.data(), {
            method: "bank_transfer",
            payoutSpeed: payout.method,
            processedBy: adminId,
            processedAt: now,
            transactionReference: transferId,
            transferId,
            stripePayoutId: payout.id,
            payoutAccountId: accountId,
            stripeFundsHeld: false,
            autoPayout: "completed",
            payoutRetries: attempt,
            adminNotes: "Sent again from the driver's Stripe account.",
          }, walletTxQuery);
        });
        await sendPush([record.driverId], {
          title: "Payout sent",
          body: "Your withdrawal is on its way to your bank.",
          channelId: "general",
          data: {type: "payout"},
        }).catch(() => null);
        return {result: "sent"};
      } catch (error) {
        if (error instanceof HttpsError) throw error;
        console.error("Resolve payout failed:", payoutId, error);
        await payoutRef.update({
          payoutRetries: FV.increment(1),
          autoPayoutNote: `${action === "retry" ? "Retry" : "Reverse"} ` +
            `failed: ${String(error.message).slice(0, 200)}`,
          updatedAt: now,
        }).catch(() => null);
        throw new HttpsError("failed-precondition",
            error.message || "Stripe could not do that.");
      }
    });

exports.rejectDriverPayout = functions.https.onCall(async (data, context) => {
  const {payoutId, reason} = data;
  const adminId = await assertAdmin(context);

  if (!reason) {
    throw new functions.https.HttpsError("invalid-argument",
        "Rejection reason required");
  }

  const payoutRef = db.collection("driverPayouts").doc(payoutId);

  let rejected = null;
  try {
    await db.runTransaction(async (transaction) => {
      const payoutSnap = await transaction.get(payoutRef);

      if (!payoutSnap.exists) {
        throw new functions.https.HttpsError("not-found", "Payout not found");
      }

      const payout = payoutSnap.data();
      rejected = payout;

      if (payout.status !== "pending_admin") {
        throw new functions.https.HttpsError("failed-precondition",
            "Payout not in pending status");
      }

      if (payoutHeldReason(payout)) {
        throw new functions.https.HttpsError("failed-precondition",
            payoutHeldReason(payout));
      }

      const now = FV.serverTimestamp();
      const walletRef = db.collection("driverWallets").doc(payout.driverId);

      transaction.update(payoutRef, {
        status: "rejected",
        processedBy: adminId,
        processedAt: now,
        rejectionReason: reason,
        rejectedAt: now,
        updatedAt: now,
      });

      transaction.update(walletRef, {
        availableBalance: FV.increment(payout.amount),
        updatedAt: now,
      });

      const walletTxQuery = await db
          .collection("driverWallets")
          .doc(payout.driverId)
          .collection("transactions")
          .where("payoutId", "==", payoutId)
          .limit(1)
          .get();

      if (!walletTxQuery.empty) {
        transaction.update(walletTxQuery.docs[0].ref, {
          status: "rejected",
          rejectionReason: reason,
          updatedAt: now,
        });
      }
    });

    // The money is back in the wallet; tell the driver why it wasn't sent.
    if (rejected && rejected.driverId) {
      await sendPush([rejected.driverId], {
        title: "Withdrawal not sent",
        body: `${emailMoney(rejected.amount, rejected.currency || "GBP")} ` +
          `is back in your wallet. Reason: ${String(reason).slice(0, 120)}`,
        channelId: "general",
        data: {type: "payout"},
      }).catch((error) => console.error("Payout rejection push", error));
    }

    return {success: true, payoutId: payoutId};
  } catch (error) {
    console.error("Reject payout failed:", error);
    throw error;
  }
});


exports.detachPaymentMethod = functions
    .runWith({secrets: STRIPE_SECRETS}).https.onCall(async (data, context) => {
      const {paymentMethodId} = data;

      // Verify auth
      if (!context.auth) {
        throw new functions.https.HttpsError("unauthenticated",
            "Login required");
      }

      if (!paymentMethodId) {
        throw new functions.https.HttpsError("invalid-argument",
            "Missing paymentMethodId");
      }

      const uid = context.auth.uid;

      try {
        const riderSnap = await db.collection("riders").doc(uid).get();
        const stripeCustomerId = riderSnap.exists ?
          riderSnap.data().stripeCustomerId : null;

        if (!stripeCustomerId) {
          throw new functions.https.HttpsError("failed-precondition",
              "No payment profile for this account.");
        }

        const pm = await stripe.paymentMethods.retrieve(paymentMethodId);

        if (!pm || !pm.customer) {
          throw new functions.https.HttpsError("not-found",
              "Payment method not found");
        }

        // The card must belong to the caller. Without this, any signed-in
        // user who knew or guessed a pm_... id could detach somebody else's
        // card, and the owner's next booking would fail at the hold with no
        // explanation. Stripe expands `customer` to an object in some API
        // versions, so compare against either shape.
        const owner = typeof pm.customer === "string" ?
          pm.customer : pm.customer.id;

        if (owner !== stripeCustomerId) {
          console.warn(
              `Refused detach of ${paymentMethodId} by ${uid}: card belongs ` +
              "to another customer",
          );
          // Deliberately the same error as a card that does not exist, so
          // this cannot be used to test whether a given id is real.
          throw new functions.https.HttpsError("not-found",
              "Payment method not found");
        }

        await stripe.paymentMethods.detach(paymentMethodId);

        // If this was the card rides are charged to, stop pointing at it.
        // The app reassigns the default, but if that half fails the record
        // would otherwise reference a detached card and every booking would
        // fail when the hold is attempted.
        if (riderSnap.data().defaultPaymentMethodId === paymentMethodId) {
          await db.collection("riders").doc(uid).set(
              {defaultPaymentMethodId: null},
              {merge: true},
          ).catch(() => null);
        }

        return {success: true};
      } catch (error) {
        if (error instanceof functions.https.HttpsError) throw error;
        console.error("Stripe detach error:", error);
        throw new functions.https.HttpsError("internal",
            "We couldn't remove that card just now. Please try again.");
      }
    });


exports.autoDeductSubscription = functions
    .region("europe-west2")
    .runWith({secrets: STRIPE_SECRETS})
    .firestore.document("driverWallets/{driverId}")
    .onUpdate(async (change, context) => {
      const before = change.before.data();
      const after = change.after.data();
      const driverId = context.params.driverId;

      // Only when money has landed in the wallet.
      const prevBalance = before.availableBalance || 0;
      const newBalance = after.availableBalance || 0;
      if (newBalance <= prevBalance) return null;

      const driverSnap = await db.collection("drivers").doc(driverId).get();
      if (!driverSnap.exists) return null;
      const sub = driverSnap.data().subscription || {};
      if (!["active", "past_due", "suspended"].includes(sub.status) ||
        sub.paymentMethod !== "wallet_deduction") {
        return null;
      }

      // collectMembership decides inside its own transaction whether
      // anything is due, and takes it with an increment, so a ride credit
      // or payout landing at the same moment is never overwritten.
      const result = await collectMembership(driverId);
      if (result.paid) {
        console.log("Membership taken from wallet:", driverId, result.amount);
      }
      return null;
    });


/* ======================================
   DRIVER MEMBERSHIP: RENEWAL, CARD PAYMENT, GRACE
   The membership is paid from the driver's wallet. A driver who works
   mostly in cash may not have enough there, so a due renewal falls back to
   the card saved on the account, then to a grace period (days set on the
   dashboard) with a notification, and only then to suspension. Renewals
   are checked daily, not only when money lands in the wallet.
====================================== */

/**
 * Stripe customer for an account, created if it does not exist yet.
 * Cards live on riders/{uid} whichever side of the app added them.
 * @param {string} uid Account id.
 * @return {Promise<string>} Stripe customer id.
 */
async function ensureStripeCustomer(uid) {
  const ref = db.collection("riders").doc(uid);
  const snap = await ref.get();
  const existing = snap.exists ? snap.data().stripeCustomerId : null;
  if (existing) return existing;
  const customer = await stripe.customers.create({metadata: {uid}},
      {idempotencyKey: `customer_${uid}`});
  await ref.set({stripeCustomerId: customer.id}, {merge: true});
  return customer.id;
}

/**
 * Whether a membership has anything to collect right now.
 * @param {Object} sub The driver's subscription object.
 * @param {number} now Milliseconds.
 * @return {boolean} True when money is owed.
 */
function membershipDue(sub, now) {
  const debt = Number(sub.debtAmount) || 0;
  if (debt > 0) return true;
  if (sub.status && sub.status !== "active") return true;
  const next = toMillis(sub.nextBillingDate);
  return !!next && next <= now;
}

/* ======================================
   MEMBERSHIP PAYMENT RECORDS
   membershipPayments/{id}: one per membership payment, kept for the books
   and for disputes. Unlike the wallet (driverWallets/{id}/transactions),
   it is not removed when the person deletes their account
   (fleet.js deleteMyAccount marks it accountDeleted). It holds no name or
   number: phoneHash links it to whoever signs up again with the same
   number, which is how the dashboard shows a re-registered driver's
   earlier payments. Admins read it; nobody writes it from an app.
====================================== */

/**
 * The phone link on a payment record: a one-way hash of the E.164 number.
 * Same as phoneHash() in the dashboard (src/web/AdminTools.jsx).
 * @param {?string} e164 Phone number, +44...
 * @return {?string} Hex digest, or null without a number.
 */
function membershipPhoneHash(e164) {
  if (!e164) return null;
  return require("crypto").createHash("sha256")
      .update(`takearoute-membership:${e164}`).digest("hex");
}

/**
 * The record for one membership payment, from the plan collectMembership
 * charged for.
 * @param {string} driverId Driver id.
 * @param {?string} phoneHash membershipPhoneHash of their number.
 * @param {Object} p {amount, tier, periodStart, periodEnd}.
 * @param {Object} extra {method, paymentIntentId, walletTransactionId}.
 * @return {Object} Fields for membershipPayments/{id}.
 */
function membershipPaymentRecord(driverId, phoneHash, p, extra) {
  return {
    driverId,
    phoneHash: phoneHash || null,
    amount: p.amount,
    plan: p.tier,
    periodStart: TS.fromDate(p.periodStart),
    periodEnd: TS.fromDate(p.periodEnd),
    method: extra.method,
    paymentIntentId: extra.paymentIntentId || null,
    walletTransactionId: extra.walletTransactionId || null,
    accountDeleted: false,
    createdAt: FV.serverTimestamp(),
  };
}

/**
 * Takes one membership payment for a driver: wallet first, then card.
 * The wallet leg runs in a transaction that re-reads the driver, so two
 * runs (the daily job and the wallet trigger) cannot both take a month.
 * @param {string} driverId Driver id.
 * @param {Object} opts {cardOnly: pay by card even if the wallet could}.
 * @return {Promise<Object>} {paid, method, amount, reason}.
 */
async function collectMembership(driverId, opts = {}) {
  const cfg = await loadAppConfig();
  const driverRef = db.collection("drivers").doc(driverId);
  const walletRef = db.collection("driverWallets").doc(driverId);
  const now = FV.serverTimestamp();
  const phoneHash = membershipPhoneHash(
      await phoneFor("drivers", driverId).catch(() => null));
  const records = db.collection("membershipPayments");

  /**
   * What is owed and the fields that mark it paid, from a fresh read.
   * @param {Object} sub Subscription object.
   * @return {?Object} {amount, tier, periodStart, periodEnd, paidFields}
   *   or null when nothing is due.
   */
  const plan = (sub) => {
    const nowMs = Date.now();
    if (!membershipDue(sub, nowMs)) return null;
    const tier = billedTier(cfg, membershipTier(sub));
    const price = membershipPrice(cfg, tier);
    const debt = Number(sub.debtAmount) || 0;
    const amount = Math.round((debt > 0 ? debt : price) * 100) / 100;
    if (!(amount > 0)) return null;
    // Keep a billing date that is still ahead; only advance one that
    // has passed, so paying late never gifts an extra period.
    const next = toMillis(sub.nextBillingDate);
    // Auto-renew off and paying off a period already used: that pays the
    // debt only. The date stays where it is, so the daily job then ends
    // the membership rather than handing them a fresh period.
    const settlingOnly = sub.autoRenew === false && debt > 0 && !!next &&
      sub.status !== "expired";
    const nextDate = (next && next > nowMs) || settlingOnly ?
      new Date(next) : addPeriod(new Date(nowMs), tier);
    const periodStart = addPeriod(nextDate, tier, -1);
    return {
      amount,
      tier,
      periodStart,
      periodEnd: nextDate,
      paidFields: {
        "subscription.status": "active",
        "subscription.tier": tier,
        "subscription.amount": price,
        "subscription.debtAmount": 0,
        "subscription.lastPaidAt": now,
        "subscription.graceUntil": null,
        "subscription.endedAt": null,
        "subscription.nextBillingDate":
          TS.fromDate(nextDate),
      },
    };
  };
  // What a purchase record says it bought (Recent purchases in the app).
  const bought = (p) => ({
    plan: p.tier,
    periodStart: TS.fromDate(p.periodStart),
    periodEnd: TS.fromDate(p.periodEnd),
  });

  // 1. Wallet, in a transaction: re-read the driver, then the wallet.
  let owed = null;
  if (!opts.cardOnly) {
    const outcome = await db.runTransaction(async (tx) => {
      const d = await tx.get(driverRef);
      if (!d.exists) return {reason: "no_driver"};
      const p = plan(d.data().subscription || {});
      if (!p) return {reason: "nothing_due"};
      const w = await tx.get(walletRef);
      const balance = w.exists ? Number(w.data().availableBalance) || 0 : 0;
      if (balance < p.amount) return {owed: p};
      tx.update(walletRef, {
        availableBalance: FV.increment(-p.amount),
        totalFees: FV.increment(p.amount),
        updatedAt: now,
      });
      const txRef = walletRef.collection("transactions").doc();
      tx.set(txRef, {
        amount: -p.amount,
        description: planLabel(p.tier),
        type: "subscription_deduction",
        ...bought(p),
        status: "completed",
        createdAt: now,
        updatedAt: now,
      });
      tx.set(records.doc(), membershipPaymentRecord(driverId, phoneHash, p,
          {method: "wallet", walletTransactionId: txRef.id}));
      tx.update(driverRef, p.paidFields);
      return {paid: true, amount: p.amount};
    });
    if (outcome.paid) {
      return {paid: true, method: "wallet", amount: outcome.amount};
    }
    if (outcome.reason) return {paid: false, reason: outcome.reason};
    owed = outcome.owed;
  } else {
    const d = await driverRef.get();
    if (!d.exists) return {paid: false, reason: "no_driver"};
    owed = plan(d.data().subscription || {});
    if (!owed) return {paid: false, reason: "nothing_due"};
  }
  const amount = owed.amount;

  // 2. The card saved on the account.
  const riderSnap = await db.collection("riders").doc(driverId).get();
  const r = riderSnap.exists ? riderSnap.data() : {};
  if (!r.stripeCustomerId || !r.defaultPaymentMethodId) {
    return {paid: false, reason: "no_card", amount};
  }
  try {
    // One key per period paid for (a week or a month), so two weekly
    // payments in the same month are not mistaken for one retried.
    const period = owed.tier + "_" +
      owed.periodEnd.toISOString().slice(0, 10);
    const intent = await stripe.paymentIntents.create({
      amount: Math.round(amount * 100),
      currency: cfg.currency.toLowerCase(),
      customer: r.stripeCustomerId,
      payment_method: r.defaultPaymentMethodId,
      confirm: true,
      off_session: true,
      metadata: {driverId, type: "membership"},
      // Per card: Stripe replays a declined result for a reused key, which
      // would make a new card fail too. The same card is still charged once.
    }, {idempotencyKey: `membership_${driverId}_${period}_${amount}_` +
      r.defaultPaymentMethodId});
    await driverRef.update(owed.paidFields);
    const txRef = walletRef.collection("transactions").doc();
    await txRef.set({
      amount: 0,
      cardAmount: amount,
      description: `${planLabel(owed.tier)}, paid by card`,
      type: "subscription_card_payment",
      ...bought(owed),
      paymentIntentId: intent.id,
      status: "completed",
      createdAt: now,
      updatedAt: now,
    });
    // Keyed by the PaymentIntent, so a retry never records it twice.
    await records.doc(`pi_${intent.id}`).set(membershipPaymentRecord(
        driverId, phoneHash, owed, {method: "card",
          paymentIntentId: intent.id, walletTransactionId: txRef.id}));
    return {paid: true, method: "card", amount};
  } catch (error) {
    console.error("Membership card charge failed:", driverId, error.message);
    return {paid: false, reason: "card_declined", amount};
  }
}

/**
 * A billing date has come round: add the next period's price to what is
 * owed and move the date on, once, so an unpaid period is never forgiven
 * and the daily job never adds it twice. A plan change the driver asked
 * for (nextTier) starts here. With auto-renew off nothing is added and the
 * membership ends instead, unless an earlier period is still owed (that
 * goes through the usual grace and pause).
 * @param {FirebaseFirestore.DocumentReference} driverRef Driver.
 * @param {Object} cfg App config.
 * @return {Promise<?string>} "rolled", "ended", "owed" or null.
 */
async function rollMembershipPeriod(driverRef, cfg) {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(driverRef);
    if (!snap.exists) return null;
    const sub = snap.data().subscription || {};
    const next = toMillis(sub.nextBillingDate);
    if (!next || next > Date.now()) return null;
    const debt = Number(sub.debtAmount) || 0;
    if (sub.autoRenew === false) {
      // Owed for a period they drove in: collect it as usual.
      if (debt > 0 && sub.lastPaidAt) return "owed";
      if (sub.status !== "active") return null;
      tx.update(driverRef, {
        "subscription.status": "expired",
        // A first period never paid (they could not go online) is dropped.
        "subscription.debtAmount": 0,
        "subscription.graceUntil": null,
        "subscription.endedAt": FV.serverTimestamp(),
      });
      return "ended";
    }
    const tier = billedTier(cfg, sub.nextTier || membershipTier(sub));
    const price = membershipPrice(cfg, tier);
    tx.update(driverRef, {
      "subscription.tier": tier,
      "subscription.amount": price,
      "subscription.nextTier": FV.delete(),
      "subscription.debtAmount": Math.round((debt + price) * 100) / 100,
      "subscription.nextBillingDate":
        TS.fromDate(addPeriod(new Date(next), tier)),
    });
    return "rolled";
  });
}

// The daily job does not start at exactly the same second each day, so a
// grace period that ends "about now" counts as over. Without this, 1 day of
// grace could become 2.
const GRACE_SLACK_MS = 2 * 60 * 60 * 1000;

/* Daily: renew due memberships, and suspend when a grace period has run
   out. Runs whether or not the wallet has moved. */
exports.renewDriverMemberships = functions
    .runWith({secrets: STRIPE_SECRETS})
    .pubsub.schedule("every day 06:00").timeZone("Europe/London")
    .onRun(async () => {
      const cfg = await loadAppConfig();
      const graceMs = cfg.subscription.graceDays * 24 * 3600 * 1000;
      const now = Date.now();
      const ownPlan = (sub) => !sub.paymentMethod ||
        sub.paymentMethod === "wallet_deduction";

      // 0. Auto-renew off and ending within a day: remind them once.
      const ending = await db.collection("drivers")
          .where("subscription.nextBillingDate", ">",
              TS.fromMillis(now))
          .where("subscription.nextBillingDate", "<=",
              TS.fromMillis(now + DAY_MS))
          .get();
      for (const doc of ending.docs) {
        const sub = doc.data().subscription || {};
        const endsAt = toMillis(sub.nextBillingDate);
        if (sub.autoRenew !== false || sub.status !== "active" ||
            !ownPlan(sub) || Number(sub.endReminderFor) === endsAt) {
          continue;
        }
        await doc.ref.update({"subscription.endReminderFor": endsAt})
            .catch(() => null);
        await sendPush([doc.id], {
          data: {type: "membership"},
          title: "Membership ends tomorrow",
          body: "Auto-renew is off, so you can't go online after it ends. " +
            "Switch auto-renew on or buy again under Membership.",
          channelId: "general",
        }).catch(() => null);
      }

      // 1. Memberships whose period has come round.
      const due = await db.collection("drivers")
          .where("subscription.nextBillingDate", "<=",
              TS.fromMillis(now))
          .get();

      for (const doc of due.docs) {
        const sub = doc.data().subscription || {};
        if (!["active", "past_due"].includes(sub.status)) continue;
        if (!ownPlan(sub)) continue;

        const rolled = await rollMembershipPeriod(doc.ref, cfg);
        if (rolled === "ended") {
          await sendPush([doc.id], {
            data: {type: "membership"},
            title: "Membership ended",
            body: "Auto-renew was off, so nothing was charged. Buy a new " +
              "membership under Membership to go online again.",
            channelId: "general",
          }).catch(() => null);
          continue;
        }
        const result = await collectMembership(doc.id);
        if (result.paid) {
          const fresh = await doc.ref.get();
          const week = membershipTier(
              (fresh.data() || {}).subscription) === "weekly";
          await sendPush([doc.id], {
            data: {type: "membership"},
            title: "Membership renewed",
            body: result.method === "card" ?
              "Your wallet was short, so we charged your card." :
              "Taken from your wallet. You're all set for another " +
                (week ? "week." : "month."),
            channelId: "general",
          }).catch(() => null);
          continue;
        }

        if (sub.status === "active" || !toMillis(sub.graceUntil)) {
          await doc.ref.update({
            "subscription.status": "past_due",
            "subscription.graceUntil":
              TS.fromMillis(now + graceMs),
          });
          await sendPush([doc.id], {
            data: {type: "membership"},
            title: "Membership payment due",
            body: "Add a card, or complete card rides, within " +
              `${cfg.subscription.graceDays} days to keep driving.`,
            channelId: "general",
          }).catch(() => null);
        }
      }

      // 2. Grace periods that have run out. Queried separately, because
      // rolling the month moves the billing date past today.
      const overdue = await db.collection("drivers")
          .where("subscription.status", "==", "past_due")
          .get();
      for (const doc of overdue.docs) {
        const sub = doc.data().subscription || {};
        const graceUntil = toMillis(sub.graceUntil);
        if (!graceUntil || graceUntil > now + GRACE_SLACK_MS) continue;
        // Off the road now. A driver on a trip finishes it; the two-minute
        // check in enforceDriverHours takes them offline after that.
        const suspended = await db.runTransaction(async (tx) => {
          const fresh = await tx.get(doc.ref);
          if (!fresh.exists ||
              (fresh.data().subscription || {}).status !== "past_due") {
            return false;
          }
          tx.update(doc.ref, Object.assign(
              {"subscription.status": "suspended"},
              fresh.data().status === "online" ? {
                status: "offline", shiftStartedAt: null,
                lastShiftEndedAt: FV.serverTimestamp(),
              } : {}));
          return true;
        });
        if (!suspended) continue;
        await sendPush([doc.id], {
          data: {type: "membership"},
          title: "Account paused",
          body: "Your membership is unpaid. Pay from the Membership " +
            "screen to go online again.",
          channelId: "general",
        }).catch(() => null);
      }
      return null;
    });

/* First activation, from the Membership screen. This used to be done by
   the app writing the driver's own wallet balance and subscription, which
   the phone should never be trusted to do. Now the server sets the
   membership up and takes the first month the same way as a renewal:
   wallet, then saved card. If neither covers it, the membership starts with
   the month owed, taken as soon as the wallet can pay it (as before). */
exports.activateDriverMembership = functions
    .runWith({secrets: STRIPE_SECRETS})
    .https.onCall(async (data, context) => {
      if (!context.auth) {
        throw new functions.https.HttpsError("unauthenticated",
            "Please sign in.");
      }
      const uid = context.auth.uid;
      const driverRef = db.collection("drivers").doc(uid);
      const snap = await driverRef.get();
      if (!snap.exists) {
        throw new functions.https.HttpsError("not-found",
            "Driver profile not found.");
      }
      if (snap.data().approved !== true) {
        throw new functions.https.HttpsError("failed-precondition",
            "Your application has not been approved yet.");
      }
      const cfg = await loadAppConfig();
      const existing = snap.data().subscription || null;
      // Switched off for everyone (membershipSwitch.js): free, nothing to
      // pay. A driver whose fleet pays, or already free, is left alone.
      if (!cfg.subscription.enabled) {
        const own = !existing || !existing.paymentMethod ||
          existing.paymentMethod === "wallet_deduction";
        if (own) {
          await driverRef.update(membershipSwitch.freeFields(snap.data()));
        }
        return {alreadyActive: true, free: true, amount: 0};
      }

      const current = (existing || {}).status;
      if (["active", "past_due"].includes(current)) {
        return {alreadyActive: true};
      }

      const sub = snap.data().subscription || {};
      // The plan the driver picked; the price is always the server's.
      const tier = requestedTier(cfg, data, membershipTier(sub));
      const price = membershipPrice(cfg, tier);

      // Suspended for not paying: what is owed stays owed, and they come
      // back only when it is paid (collectMembership reactivates them).
      if (current === "suspended") {
        const owed = Number(sub.debtAmount) || price;
        const result = await collectMembership(uid);
        return {paid: result.paid, method: result.method || null,
          amount: result.amount || owed, stillSuspended: !result.paid};
      }

      // Ended with auto-renew off: buying again pays one period of the
      // chosen plan now (wallet, then card). Nothing is owed if it fails.
      if (current === "expired") {
        await driverRef.update({
          "subscription.tier": tier,
          "subscription.nextTier": FV.delete(),
          "subscription.debtAmount": 0,
        });
        const result = await collectMembership(uid);
        return {paid: result.paid, method: result.method || null,
          amount: result.amount || price, tier,
          stillExpired: !result.paid, reason: result.reason || null};
      }

      const next = addPeriod(new Date(), tier);
      await driverRef.set({
        subscription: {
          status: "active",
          tier,
          amount: price,
          autoRenew: true,
          paymentMethod: "wallet_deduction",
          debtAmount: price,
          lastPaidAt: null,
          graceUntil: null,
          nextBillingDate: TS.fromDate(next),
          activatedAt: FV.serverTimestamp(),
        },
        onboardingComplete: true,
      }, {merge: true});

      const result = await collectMembership(uid);
      return {paid: result.paid, method: result.method || null, amount: price,
        tier};
    });

/**
 * The plan a driver asked for in a call ({tier}), or the fallback.
 * @param {Object} cfg App config.
 * @param {Object} data Call data.
 * @param {string} fallback Plan when none was asked for.
 * @return {string} "weekly" or "monthly".
 */
function requestedTier(cfg, data, fallback) {
  const asked = data && (data.tier === "weekly" || data.tier === "monthly") ?
    data.tier : fallback;
  if (asked === "weekly" && !weeklyOffered(cfg)) {
    if (data && data.tier === "weekly") {
      throw new functions.https.HttpsError("failed-precondition",
          "The weekly plan is not available right now.");
    }
    return "monthly";
  }
  return asked;
}

/* The driver changes their own membership from the Membership screen:
   {autoRenew: true|false} and/or {tier: "weekly"|"monthly"}. Drivers
   cannot write their subscription themselves (firestore.rules). A plan
   change on a paid, running membership starts at the next renewal
   (nextTier); before anything has been paid it applies straight away. */
exports.updateDriverMembership = functions.https.onCall(
    async (data, context) => {
      if (!context.auth) {
        throw new functions.https.HttpsError("unauthenticated",
            "Please sign in.");
      }
      const driverRef = db.collection("drivers").doc(context.auth.uid);
      const cfg = await loadAppConfig();
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(driverRef);
        const sub = snap.exists ? snap.data().subscription : null;
        if (!sub || !sub.status) {
          throw new functions.https.HttpsError("failed-precondition",
              "Start a membership first.");
        }
        if (sub.paymentMethod && sub.paymentMethod !== "wallet_deduction") {
          throw new functions.https.HttpsError("failed-precondition",
              "Your membership is paid for you, so there is nothing to " +
              "change.");
        }
        const fields = {};
        if (data && typeof data.autoRenew === "boolean") {
          fields["subscription.autoRenew"] = data.autoRenew;
        }
        if (data && data.tier !== undefined) {
          if (data.tier !== "weekly" && data.tier !== "monthly") {
            throw new functions.https.HttpsError("invalid-argument",
                "Pick weekly or monthly.");
          }
          const tier = requestedTier(cfg, data, "monthly");
          const current = membershipTier(sub);
          const debt = Number(sub.debtAmount) || 0;
          const nothingPaid = !sub.lastPaidAt && debt > 0 &&
            sub.status === "active";
          if (sub.status === "expired") {
            fields["subscription.tier"] = tier;
            fields["subscription.nextTier"] = FV.delete();
          } else if (nothingPaid) {
            // The first period is still unpaid: re-price it as the new plan.
            const price = membershipPrice(cfg, tier);
            fields["subscription.tier"] = tier;
            fields["subscription.amount"] = price;
            fields["subscription.debtAmount"] = price;
            fields["subscription.nextTier"] = FV.delete();
            fields["subscription.nextBillingDate"] =
              TS.fromDate(addPeriod(new Date(), tier));
          } else if (tier === current) {
            fields["subscription.nextTier"] = FV.delete();
          } else {
            fields["subscription.nextTier"] = tier;
          }
        }
        if (!Object.keys(fields).length) {
          throw new functions.https.HttpsError("invalid-argument",
              "Nothing to change.");
        }
        tx.update(driverRef, fields);
        return {ok: true};
      });
    });

/* The driver pays now, by card, from the Membership screen. */
exports.payDriverMembership = functions
    .runWith({secrets: STRIPE_SECRETS})
    .https.onCall(async (data, context) => {
      if (!context.auth) {
        throw new functions.https.HttpsError("unauthenticated",
            "Please sign in.");
      }
      const driverSnap = await db.collection("drivers")
          .doc(context.auth.uid).get();
      if (!driverSnap.exists || driverSnap.data().approved !== true) {
        throw new functions.https.HttpsError("failed-precondition",
            "Your application has not been approved yet.");
      }
      const result = await collectMembership(context.auth.uid,
          {cardOnly: data && data.cardOnly === true});
      if (result.paid) return result;
      const message = {
        no_card: "Add a card first, then try again.",
        card_declined: "Your card was declined. Try another card.",
        nothing_due: "Nothing is due right now.",
      }[result.reason] || "Payment did not go through. Please try again.";
      throw new functions.https.HttpsError("failed-precondition", message);
    });

/* ======================================
   PUSH NOTIFICATIONS
   Phones save their FCM token to pushTokens/{uid} (see the app's
   utils/notifications.js). Android channels decide sound and importance:
   job-ring, trip-updates, messages, general.
====================================== */

/* Job offers and follow-on offers carry Accept / Decline buttons in app
   builds that have them (the app's utils/offerAlerts.js), so a driver with
   Google Maps in front can answer without switching apps.
     category  iPhone: aps.category names the button set the app
               registered. An app without it shows the push as before.
     alertTag  Android: the notification tag. Android shows the push itself
               while the app is in the background (no buttons are possible
               on that copy), and the app replaces it, by this tag, with
               the same alert plus buttons. Also the iPhone apns-collapse-id.
               Older apps ignore both; a new offer for the same job replaces
               the last one instead of stacking. */
const OFFER_ALERTS = {
  job_offer: {category: "job_offer", prefix: "offer"},
  follow_on_offer: {category: "follow_on_offer", prefix: "followon"},
};

/**
 * Sends one notification to every saved phone for the given users and
 * removes tokens Firebase says are no longer valid.
 * @param {Array<string>} uids User ids.
 * @param {Object} msg {title, body, channelId, data, ttlSeconds, sound}.
 * @return {Promise<number>} Number of phones reached.
 */
async function sendPush(uids, msg) {
  const unique = [...new Set((uids || []).filter(Boolean))];
  if (!unique.length) return 0;

  const tokenOwners = [];
  const snaps = await Promise.all(
      unique.map((uid) => db.collection("pushTokens").doc(uid).get()),
  );
  snaps.forEach((snap, i) => {
    const tokens = snap.exists ? snap.data().tokens || [] : [];
    tokens.forEach((token) => tokenOwners.push({uid: unique[i], token}));
  });
  if (!tokenOwners.length) {
    const m = msg.data || {};
    if (msg.channelId === "job-ring" || OFFER_ALERTS[m.type]) {
      console.log(`Push ${m.type || "job"} ${m.rideId || ""}: no phone ` +
        `saved for ${unique.join(", ")}`);
    }
    return 0;
  }

  const data = {};
  Object.entries(msg.data || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null) data[k] = String(v);
  });
  const offer = data.rideId ? OFFER_ALERTS[data.type] : null;
  if (offer) {
    data.category = offer.category;
    data.alertTag = `${offer.prefix}_${data.rideId}`.slice(0, 64);
  }

  let reached = 0;
  for (let i = 0; i < tokenOwners.length; i += 500) {
    const batch = tokenOwners.slice(i, i + 500);
    const res = await admin.messaging().sendEachForMulticast({
      tokens: batch.map((t) => t.token),
      notification: {title: msg.title, body: msg.body},
      data,
      android: {
        priority: "high",
        ttl: (msg.ttlSeconds || 3600) * 1000,
        notification: Object.assign({channelId: msg.channelId || "general"},
            offer ? {tag: data.alertTag} : {}),
      },
      // Same limit as Android's ttl, so a ring for a job that has gone is
      // not delivered late to an iPhone.
      apns: Object.assign({headers: Object.assign({},
          msg.ttlSeconds ? {"apns-expiration":
            String(Math.floor(Date.now() / 1000) + msg.ttlSeconds)} : {},
          offer ? {"apns-collapse-id": data.alertTag} : {})},
      // Job offers are time-sensitive on iPhone so they ring through Focus
      // modes, as the high-importance job-ring channel does on Android.
      {payload: {aps: Object.assign({sound: msg.sound || "default"},
          msg.channelId === "job-ring" ?
            {"interruption-level": "time-sensitive"} : {},
          offer ? {category: offer.category} : {})}}),
    });
    reached += res.successCount;
    // A job ring: say whether each phone took it, so "did the driver get
    // the offer?" can be answered (INSTAXI, 23 Dec 2026). Accepted by
    // Apple or Google, not proof the driver saw it.
    if (offer || msg.channelId === "job-ring") {
      res.responses.forEach((r, j) => console.log(
          `Push ${data.type || "job"} ${data.rideId || ""} to ` +
          `${batch[j].uid}: ${r.success ? "sent" :
            `failed (${(r.error && r.error.code) || "unknown"})`}`));
    }

    const dead = [];
    res.responses.forEach((r, j) => {
      const code = r.error && r.error.code;
      if (code === "messaging/registration-token-not-registered" ||
          code === "messaging/invalid-registration-token" ||
          code === "messaging/invalid-argument") {
        dead.push(batch[j]);
      }
    });
    await Promise.all(dead.map((d) =>
      db.collection("pushTokens").doc(d.uid).update({
        tokens: admin.firestore.FieldValue.arrayRemove(d.token),
      }).catch(() => null),
    ));
  }
  return reached;
}

/**
 * Straight-line distance in km.
 * @param {Object} a {latitude, longitude}.
 * @param {Object} b {latitude, longitude}.
 * @return {number} Kilometres, or Infinity if a point is missing.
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

/* ======================================
   VEHICLE CLASSES
   A passenger who books and pays for Executive must not be sent a Mini. The
   ride carries the class they paid for as rideType, the driver carries the
   class their vehicle was approved as as vehicleType, and both use the same
   ids. Keep this table in step with the app's constants/vehicleClasses.js.
====================================== */
// Any car can do Normal (RouteMini), Priority and Urgent jobs. Only a 6
// seater is sent XL work and only an Executive is sent Executive work. Plus
// and Eco are no longer booked or registered; they stay so old jobs and
// drivers still match, and those drivers count as Normal.
const EVERY_CAR = ["RouteMini", "RoutePriority", "RouteUrgent"];
const SERVES = {
  RouteMini: [...EVERY_CAR],
  RoutePlus: ["RoutePlus", ...EVERY_CAR],
  RouteEco: ["RouteEco", ...EVERY_CAR],
  RouteXL: ["RouteXL", "RoutePlus", ...EVERY_CAR],
  RouteExecutive: ["RouteExecutive", "RoutePlus", ...EVERY_CAR],
  RouteWheelchair: ["RouteWheelchair", ...EVERY_CAR],
};
const KNOWN_RIDE_TYPES = new Set([].concat(...Object.values(SERVES)));
const BOOKED_TYPES = ["RouteMini", "RoutePriority", "RouteUrgent", "RouteXL",
  "RouteExecutive", "RouteWheelchair"];
const DEFAULT_CLASS = "RouteMini";

/**
 * Whether a vehicle of this class may be offered this ride.
 * Drivers approved before classes were matched have no vehicleType and are
 * treated as the entry class, so they keep getting ordinary work but stop
 * being sent Executive and XL jobs.
 * @param {string} vehicleType Driver's approved class.
 * @param {string} rideType Class the passenger paid for.
 * @return {boolean} True when the vehicle qualifies.
 */
function canServe(vehicleType, rideType) {
  const vehicle = SERVES[vehicleType] ? vehicleType : DEFAULT_CLASS;
  const ride = KNOWN_RIDE_TYPES.has(rideType) ? rideType : DEFAULT_CLASS;
  return SERVES[vehicle].includes(ride);
}

/**
 * Whether the driver ticked this job category in the app (drivers.jobTypes).
 * No choice saved means every category their car allows. Old Plus and Eco
 * jobs count as Normal. Same rule as wantsJobType in the app's
 * constants/vehicleClasses.js.
 * @param {Array<string>|undefined} jobTypes Driver's ticked categories.
 * @param {string} rideType Category the passenger booked.
 * @return {boolean} True when the driver wants it.
 */
function wantsJobType(jobTypes, rideType) {
  if (!Array.isArray(jobTypes)) return true;
  return jobTypes.includes(BOOKED_TYPES.includes(rideType) ? rideType :
    DEFAULT_CLASS);
}

/**
 * The price a driver's app shows on a job offer (fareEstimate, as
 * DriverHomeScreen's fareOf): the checked price of an app job, the
 * passenger's own offer on a bidding job, a phone job's quoted fare.
 * @param {Object} ride Ride or offer data.
 * @return {number} Pounds, or 0 when it has no price.
 */
function jobFareOf(ride) {
  return Number(ride && ride.fareEstimate) ||
    Number(ride && ride.offeredFare) ||
    Number(ride && ride.fare && ride.fare.total) || 0;
}

/**
 * Whether a job pays less than the lowest fare the driver chose in the app
 * (drivers.minJobFare, pounds; null or 0 means any). A job with no price
 * yet is not held back. Same rule as belowMinFare in the app's
 * constants/vehicleClasses.js. Like cash jobs off, it only stops the job
 * being offered: the office can still send one by name, and the driver can
 * still take a job they see.
 * @param {*} minJobFare Driver's minimum.
 * @param {Object} ride Ride or offer data.
 * @return {boolean} True when it is under their minimum.
 */
function belowMinFare(minJobFare, ride) {
  const min = Number(minJobFare);
  if (!Number.isFinite(min) || min <= 0) return false;
  const fare = jobFareOf(ride);
  return fare > 0 && fare < min;
}

/**
 * Whether a driver and a job are on different sides of the App Review line:
 * jobs booked by Apple's review passenger go to review drivers only, and
 * review drivers never get real jobs (drivers/{id}.appReview,
 * rides/{id}.appReview set by checkNewRide).
 * @param {Object} d Driver data.
 * @param {Object} ride Ride data.
 * @return {boolean} True when they must not be matched.
 */
function reviewMismatch(d, ride) {
  return (d.appReview === true) !== (ride.appReview === true);
}

/**
 * Every available online driver who may take this app job, with how far
 * they are from the pickup (no radius applied). Drivers who declined it,
 * blocked ones and those the passenger blocked are left out. Used by
 * offerRideToDrivers, appOffers.js and BID JOBs (bidJobs.js).
 * The list carries `skipped`, how many online drivers were left out and
 * why, for poolNote: only online drivers are read, so offline ones are not
 * counted.
 * @param {Object} ride Ride document.
 * @return {Promise<Array<{id: string, km: number}>>} Drivers.
 */
async function appDriverPool(ride) {
  const declined = new Set(ride.declinedBy || []);
  const blockedByRider = new Set(ride.blockedDriverIds || []);
  const online = await db.collection("drivers")
      .where("status", "==", "online").get();
  const pool = [];
  const skipped = {declined: 0, blocked: 0, docs: 0, membership: 0,
    stale: 0, busy: 0, filters: 0};
  online.forEach((snap) => {
    const d = snap.data();
    const why = declined.has(snap.id) ? "declined" :
      blockedByRider.has(snap.id) || d.blocked === true ? "blocked" :
      d.approved !== true || hasExpiredDocument(d) ? "docs" :
      membershipSuspended(d) ? "membership" :
      positionStale(d) ? "stale" :
      d.isOnRide === true ? "busy" :
      // The vehicle can't do it; job categories the driver unticked in
      // the app; a driver who chose a working city only gets that city's
      // jobs (same rule as servesCity() in the app's utils/cities.js); a
      // passenger who asked for a female driver gets verified female
      // drivers only; the driver switched cash jobs off or set a minimum
      // fare.
      !canServe(d.vehicleType, ride.rideType) ||
      !wantsJobType(d.jobTypes, ride.rideType) ||
      (d.workingCityId && d.workingCityId !== ride.cityId) ||
      (ride.femaleDriverOnly === true && d.femaleVerified !== true) ||
      ((d.cashJobs === false || feeBlocked(d)) &&
        ride.paymentMethod === "cash") ||
      // ...or the job pays less than the lowest fare they chose.
      belowMinFare(d.minJobFare, ride) ||
      // Apple's App Review accounts only ever meet each other.
      reviewMismatch(d, ride) ? "filters" :
      null;
    if (why) {
      skipped[why]++;
      return;
    }
    pool.push({id: snap.id, km: distanceKm(d.location, ride.pickupLocation)});
  });
  pool.skipped = skipped;
  return pool;
}

/**
 * One line on who could be offered a job, so a job "offered to 0 drivers"
 * in the logs says why: "2 in range; skipped busy 1, stale 3, distance 4".
 * @param {Array} pool From appDriverPool or fleet.js fleetPool.
 * @param {number} radiusKm The radius asked out to.
 * @return {string} Summary.
 */
function poolNote(pool, radiusKm) {
  const counts = Object.assign({}, pool.skipped || {});
  counts.distance = pool.filter((p) => !(p.km <= radiusKm)).length;
  const parts = Object.keys(counts).filter((k) => counts[k] > 0)
      .map((k) => `${k} ${counts[k]}`);
  return `${pool.length - counts.distance} in range` +
    (parts.length ? `; skipped ${parts.join(", ")}` : "");
}

/**
 * Offers an app job. Ordinarily to one driver at a time, nearest first
 * (appOffers.js). A BID JOB or a bidding job rings every eligible online
 * driver near the pickup at once; a BID JOB (ride.bidJob) rings out to its
 * own radius, saying how far away it is.
 * @param {string} rideId Ride id.
 * @param {Object} ride Ride document.
 * @param {Object} opts {bidRing: rung by bidJobs.openApp; open: rung to
 *   everyone because the one-at-a-time offers ran out with BID JOBs off;
 *   skip: driver ids left out of that ring; restart: the search starts
 *   again (given back, or a new card), so everyone may be asked again}.
 * @return {Promise<null>} Nothing.
 */
async function offerRideToDrivers(rideId, ride, opts = {}) {
  const cfg = await loadAppConfig();
  if (!opts.bidRing && !opts.open && appOffers.sequentialFor(ride)) {
    await appOffers.offerNext(rideId, {cfg, restart: opts.restart === true});
    return null;
  }
  const radiusKm = ride.bidJob ?
    Math.max(cfg.dispatch.searchRadiusKm, Number(ride.bidJob.radiusKm) || 0) :
    cfg.dispatch.searchRadiusKm;
  const pool = await appDriverPool(ride);
  const skip = new Set(opts.skip || []);
  const nearby = pool.filter((p) => p.km <= radiusKm && !skip.has(p.id));
  const freeKm = nearby.length ?
    Math.min(...nearby.map((p) => p.km)) : null;

  const pickup = ride.pickupLocation && ride.pickupLocation.address ?
    ride.pickupLocation.address : "a nearby pickup";
  const ring = {
    // "job-ring" replaced "job-offers" in the app
    // (see utils/notifications.js).
    // Phones on an older build without it show the push on their default
    // channel instead, so it still arrives.
    channelId: "job-ring",
    sound: "job_ring.wav",
    ttlSeconds: Math.max(10, cfg.dispatch.requestTimeoutSeconds || 20),
    data: {type: "job_offer", rideId},
  };
  const fareAmount = Number(ride.fare && ride.fare.total) ||
    Number(ride.fareEstimate) || 0;
  const fare = emailMoney(fareAmount, rideCurrency(ride).toUpperCase());
  // A ride booked for later: its pickup time, which older driver apps do
  // not show on the offer.
  const booked = bookLater.driverNote(ride);
  if (ride.bidJob) {
    const short = pickup.split(",")[0];
    await Promise.all(nearby.map((p) => sendPush([p.id], {...ring,
      title: `BID JOB: ${short}`,
      body: `${booked}${bidJobs.milesText(p.km)} away, ${fare}. ` +
        "Open TakeARoute to take it."}).catch(() => null)));
  } else {
    // Each driver is told how far the pickup is from them.
    await Promise.all(nearby.map((p) => sendPush([p.id], {...ring,
      title: fareAmount > 0 ? `New job offer · ${fare}` : "New job offer",
      body: `${booked}Pickup at ${pickup}, ${bidJobs.milesText(p.km)} ` +
        "away. Open TakeARoute to accept.",
    }).catch(() => null)));
  }
  console.log(`Job ${rideId} offered to ${nearby.length} driver(s)` +
    (ride.bidJob ? " as a BID JOB" : "") + `; ${poolNote(pool, radiusKm)}`);
  if (opts.bidRing || opts.open) return null;
  // A busy driver about to drop off nearby, if they would be quicker.
  // Nobody to ask now is not yet a BID JOB: the first offer stays a normal
  // one, and openBidJobs opens it after bidJobs.afterSeconds.
  await followOn.offerFor(rideId, ride, {cfg, freeKm});
  return null;
}

/* ---------------- new app bookings: city and promo code ----------------
   The passenger app writes the booking itself, so the server checks the two
   things the app can be wrong about before any driver is offered it:
   - working cities: once any city is switched on, pickups outside every
     city are refused (same "nearest city whose radius covers it" rule as
     cityFor() in the app's utils/cities.js);
   - promo codes: switched on, in date, the same discount, uses left
     (maxUses, counted in `used`), and once per passenger
     (promoCodes/{CODE}/uses/{riderId}; a use whose ride was cancelled does
     not count). A booking that fails is cancelled with the reason in
     cancelMessage, never re-priced behind the passenger's back. */

/**
 * Why a code cannot be used, or null when it can.
 * @param {?Object} promo promoCodes/{CODE} data.
 * @param {?Object} use promoCodes/{CODE}/uses/{riderId} data.
 * @param {boolean} useCounts Whether that earlier use still counts.
 * @return {?string} Reason, as a sentence for the passenger.
 */
function promoProblem(promo, use, useCounts) {
  const percent = Number(promo && promo.percent);
  if (!promo || promo.active === false || !(percent > 0 && percent <= 100)) {
    return "This code is not valid.";
  }
  if (promo.expiresAt &&
      Date.now() > Date.parse(`${promo.expiresAt}T23:59:59Z`)) {
    return "This code has expired.";
  }
  const max = Number(promo.maxUses);
  if (Number.isFinite(max) && max > 0 && Number(promo.used || 0) >= max) {
    return "This code has been fully used.";
  }
  if (use && useCounts) return "You have already used this code.";
  return null;
}

/**
 * Whether a passenger's earlier use of a code still counts: it does unless
 * that ride was cancelled.
 * @param {?Object} use Use record.
 * @param {string} rideId The ride being booked now.
 * @param {Function} read Reads a doc ref (tx.get inside a transaction).
 * @return {Promise<boolean>} Counts.
 */
async function useStillCounts(use, rideId, read) {
  if (!use) return false;
  if (use.rideId === rideId) return false;
  if (!use.rideId) return true;
  const earlier = await read(db.collection("rides").doc(use.rideId));
  const status = earlier.exists ? earlier.data().status : "cancelled";
  return status !== "cancelled" && status !== "canceled";
}

/* The app checks a code here before showing the discount. */
exports.checkPromoCode = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Login required");
  }
  const code = String((data && data.code) || "").toUpperCase()
      .replace(/[^A-Z0-9]/g, "").slice(0, 40);
  if (code.length < 3) return {ok: false, message: "This code is not valid."};
  // So codes cannot be guessed by the thousand (audit 13 Dec 2026).
  if (await limits.overLimit(db, `promocheck_${context.auth.uid}`, 30)) {
    return {ok: false, message: "Too many tries today. Please try again " +
      "tomorrow."};
  }
  const ref = db.collection("promoCodes").doc(code);
  const [promoSnap, useSnap] = await Promise.all([ref.get(),
    ref.collection("uses").doc(context.auth.uid).get()]);
  const promo = promoSnap.exists ? promoSnap.data() : null;
  const use = useSnap.exists ? useSnap.data() : null;
  const counts = await useStillCounts(use, null, (r) => r.get());
  const problem = promoProblem(promo, use, counts);
  if (problem) return {ok: false, message: problem};
  return {ok: true, code, percent: Number(promo.percent)};
});

/**
 * Cancels a new booking the server will not take, and tells the passenger.
 * @param {string} rideId Ride id.
 * @param {Object} ride Ride data.
 * @param {string} reason Code for the record.
 * @param {string} message What the passenger is told.
 * @return {Promise<null>} Nothing.
 */
async function refuseNewRide(rideId, ride, reason, message) {
  const rideRef = db.collection("rides").doc(rideId);
  const done = await db.runTransaction(async (tx) => {
    const snap = await tx.get(rideRef);
    // "scheduled": a ride booked for later (bookLater.js).
    if (!snap.exists ||
        !["searching", "scheduled"].includes(snap.data().status)) {
      return false;
    }
    const riderRef = ride.riderId ?
      db.collection("riders").doc(ride.riderId) : null;
    const rider = riderRef ? await tx.get(riderRef) : null;
    tx.update(rideRef, {
      status: "cancelled",
      cancelledBy: "system",
      cancelReason: reason,
      cancelMessage: message,
      cancelledAt: FV.serverTimestamp(),
    });
    if (rider && rider.exists && rider.data().currentRideId === rideId) {
      tx.update(riderRef, {currentRideId: null});
    }
    return true;
  });
  if (done && ride.riderId) {
    await sendPush([ride.riderId], {
      title: "Booking not accepted",
      body: message,
      channelId: "trip-updates",
      data: {type: "trip", rideId},
    }).catch(() => null);
  }
  return null;
}

/**
 * Checks the price, payment method and terms the passenger app wrote on a
 * new booking against the server's own sums, and stamps pricing: "checked"
 * (drivers cannot take the job before that: firestore.rules). The waiting
 * and cancellation terms are replaced with the current settings.
 * @param {string} rideId Ride id.
 * @param {Object} ride Ride data.
 * @return {Promise<boolean>} Go ahead.
 */
async function checkAppFare(rideId, ride) {
  const refuse = (reason, message) =>
    refuseNewRide(rideId, ride, reason, message).then(() => false);
  const again = "Please check the price and book again.";
  if (!fleetShared.RIDE_TYPES[ride.rideType]) {
    return refuse("bad_ride_type", "That car type is not available. " + again);
  }
  if (!ride.pickupLocation || !ride.dropoffLocation ||
      (Array.isArray(ride.stops) && ride.stops.length > 20)) {
    return refuse("bad_route", "We could not read this route. " + again);
  }
  // A promo code is letters and numbers only, as the app's code box makes
  // it (checkPromoCode): anything else names no code (audit 13 Dec 2026, C2).
  const code = ride.fare && ride.fare.promoCode;
  if (code != null && code !== "" && !promoCodeOk(code)) {
    return refuse("promo_invalid", "That promo code isn't valid. Please " +
      "book again without it.");
  }
  const [priced, cfg] = await Promise.all([
    fleetShared.priceAppRide(ride), loadAppConfig()]);
  const raw = priced.raw || {};
  const method = ride.paymentMethod;
  const cashOn = Number(raw.payments && raw.payments.cashEnabled) === 1;
  if (method !== "card" && !(method === "cash" && cashOn)) {
    return refuse("bad_payment", "That way of paying is not available. " +
      again);
  }
  const isReturn = ride.returnTrip === true;
  const noReturn = isReturn ? returnRefusal(ride, raw, distanceKm) : null;
  if (noReturn) {
    return refuse("return_" + noReturn, noReturn === "off" ?
      "Return trips are not available right now. Please book one way." :
      "We could not read this return trip. " + again);
  }
  const biddingOn = Number(raw.bidding && raw.bidding.enabled) === 1;
  if (ride.bidding === true && !biddingOn) {
    return refuse("bidding_off", "Offering your own price is not " +
      "available right now. " + again);
  }

  // The app's sums: the fare before VAT, less any promo, plus VAT. The promo
  // itself is checked next (checkNewRide). App builds from before per-stop
  // prices write no fare.stopCharge and leave stops out of the
  // price, so they are checked against the fare without it rather than
  // having every booking with a stop refused until the passenger updates.
  const chargesStops = typeof (ride.fare && ride.fare.stopCharge) ===
    "number";
  // App builds from before mile prices (1.0.46 and older) write no
  // fare.mileRates and charge every mile after the first at the per-mile
  // price; they are checked against that sum until passengers update,
  // rather than having their bookings refused.
  const mileApp = Array.isArray(ride.fare && ride.fare.mileRates);
  // Once every live app prices this way (config/app pricing.oldAppPrices
  // set to 0), only the current formula is accepted: the old ones let an
  // altered app pick whichever of the four was cheapest (audit 13 Dec 2026,
  // M8). Until then, older apps keep booking.
  const oldApps = numSetting(raw.pricing, "oldAppPrices", 1) !== 0;
  const fare = !oldApps || isReturn ? priced.fare : chargesStops ?
    (mileApp ? priced.fare : priced.fareLegacy) :
    (mileApp ? priced.fareNoStopCharge : priced.fareLegacyNoStopCharge);
  // A discount only counts with a promo code (checked below). Without
  // this, an altered app could book with discount 1 and no code: a free
  // ride, nothing held, nothing paid to the driver.
  const discount = ride.fare && ride.fare.promoCode ?
    Math.min(1, Math.max(0, Number(ride.fare.discount) || 0)) : 0;
  const expected = fare.subtotal * (1 - discount) * (1 + fare.vatPercent / 100);
  const minPercent = numSetting(raw.bidding, "minOfferPercent", 100) / 100;
  const lowest = ride.bidding === true ? expected * minPercent : expected;
  const price = Number(ride.bidding === true ? ride.offeredFare :
    ride.fare && ride.fare.total);
  // Room for an app that loaded the settings a little earlier, or a route
  // Google worked out slightly differently a moment ago: 5% and 25p (was
  // 10% and 50p; audit 13 Dec 2026, M8).
  const floor = Math.round((lowest * 0.95 - 0.25) * 100) / 100;
  const check = {
    expectedTotal: Math.round(expected * 100) / 100,
    distanceKm: Math.round(priced.distanceKm * 100) / 100,
    durationMinutes: Math.round(priced.durationMinutes),
    source: priced.source,
    // Whose prices and which list (fleet.js appPricing): later changes to
    // the trip are priced from the same ones.
    tariff: raw.tariff || "day",
    priceArea: raw.priceArea || null,
    at: FV.serverTimestamp(),
  };
  if (!Number.isFinite(price) || price < floor) {
    console.warn("App booking under-priced", rideId, price, check);
    await db.collection("rides").doc(rideId).update({priceCheck: check})
        .catch(() => null);
    return refuse("price_changed", "The price for this trip has changed. " +
      again);
  }
  // The promo's money is the server's own sum, never the app's: the
  // promo top-up (creditPromoTopUp) pays the driver fare.discountAmount, so
  // an altered app that wrote its own figure would be paid it (audit 19 Nov
  // 2026). Same sum as the app's (FareEstimationScreen): the fare before VAT
  // times the code's percentage; the code itself is checked next.
  const discountAmount = Math.round(fare.subtotal * discount * 100) / 100;
  check.discountAmount = discountAmount;
  // VAT is the server's figure too: the promo top-up adds it to the
  // discount, so an app's own fare.vatPercent would be paid (audit 13 Dec
  // 2026, C2).
  check.vatPercent = Number(fare.vatPercent) || 0;
  // One driver at a time: on nobody's list until the first driver is chosen
  // (appOffers.pendingOffer), in the same write that lets drivers see it.
  const held = appOffers.sequentialFor(ride) && !ride.offer ?
    {offer: appOffers.pendingOffer()} : {};
  // What lets drivers see the job. With a promo code it is written only
  // once the code has been taken for this ride (checkNewRide), so a code
  // that fails, or a check that breaks half way, never leaves a discounted
  // job out for drivers.
  const live = {...held, "pricing": "checked"};
  await db.collection("rides").doc(rideId).update({
    ...(code ? {} : live),
    "priceCheck": check,
    "fareEstimate": price,
    // A bidding ride is charged its offer: the fare follows it, so a
    // booking with a small fare.total and a large offer is charged the
    // offer the driver saw (audit 13 Dec 2026, H9).
    ...(ride.bidding === true ? {"fare.total": price} : {}),
    "fare.discountAmount": discountAmount,
    "fare.vatPercent": check.vatPercent,
    "fare.tariff": check.tariff,
    "fare.priceArea": check.priceArea,
    "currency": cfg.currency,
    "waitingPolicy": cfg.waiting,
    // A return trip: what waiting at the far end costs, and how much of the
    // price is the way back if it ends early (returnTrip.js).
    ...(isReturn ? {"returnWaitingPolicy": returnSettings(raw),
      "fare.returnShare": fare.returnShare} : {}),
    "cancellationPolicy": cancellationTerms(cfg.cancellation, price),
  });
  return code ? {live} : {live: null};
}

/**
 * Whether a promo code is in the form the app sends: 3 to 40 capital
 * letters and numbers.
 * @param {*} code fare.promoCode.
 * @return {boolean}
 */
function promoCodeOk(code) {
  return typeof code === "string" && /^[A-Z0-9]{3,40}$/.test(code);
}

/**
 * Checks a new app booking. Returns false when it was refused.
 * @param {string} rideId Ride id.
 * @param {Object} ride Ride data (cityId may be corrected in place).
 * @return {Promise<boolean>} Go ahead.
 */
async function checkNewRide(rideId, ride) {
  // A check that breaks half way refuses the booking rather than leaving it
  // as it is (audit 13 Dec 2026, C2): the passenger is told to book again.
  try {
    return await checkNewRideSteps(rideId, ride);
  } catch (error) {
    console.error("New booking check failed", rideId, error);
    await refuseNewRide(rideId, ride, "check_failed",
        "We couldn't take this booking just now. Please try again.")
        .catch((e) => console.error("Refuse failed", rideId, e));
    return false;
  }
}

/**
 * The checks themselves (checkNewRide).
 * @param {string} rideId Ride id.
 * @param {Object} ride Ride data.
 * @return {Promise<boolean>} Go ahead.
 */
async function checkNewRideSteps(rideId, ride) {
  const rideRef = db.collection("rides").doc(rideId);

  if (ride.riderId) {
    const riderSnap = await db.collection("riders").doc(ride.riderId).get();
    if (riderSnap.exists && riderSnap.data().blocked === true) {
      await refuseNewRide(rideId, ride, "account_suspended",
          "Your passenger account has been suspended. Please contact support.");
      return false;
    }
    // Apple's App Review passenger: keep the job among review drivers.
    if (riderSnap.exists && riderSnap.data().appReview === true) {
      ride.appReview = true;
      await rideRef.update({appReview: true});
    }
    // Booked for someone else: the driver and the person riding see who
    // booked it, by first name, from the account rather than the app.
    if (ride.passengerFor) {
      const r = riderSnap.exists ? riderSnap.data() : {};
      const first = String(r.firstName || r.fullName || r.name || "")
          .trim().split(/\s+/)[0].slice(0, 30);
      ride.bookedByName = first || null;
      await rideRef.update({bookedByName: ride.bookedByName});
    }
  }

  const citySnap = await db.collection("cities")
      .where("active", "==", true).get();
  const cities = citySnap.docs.map((d) => ({id: d.id, ...d.data()}));
  // "All of the UK" (config/serviceArea): any UK pickup may book, in a
  // city or not; pickups outside the UK are refused.
  const areaSnap = await db.collection("config").doc("serviceArea").get();
  const wholeUk = areaSnap.exists && areaSnap.data().wholeUk === true;
  if (wholeUk && !inUk(ride.pickupLocation)) {
    await refuseNewRide(rideId, ride, "outside_service_area",
        "TakeARoute doesn't operate at this pickup yet. We currently cover" +
        " the UK.");
    return false;
  }
  if (cities.length) {
    let best = null;
    let bestKm = Infinity;
    for (const c of cities) {
      const km = distanceKm(ride.pickupLocation,
          {latitude: Number(c.latitude), longitude: Number(c.longitude)});
      if (km <= Number(c.radiusKm || 0) && km < bestKm) {
        best = c;
        bestKm = km;
      }
    }
    if (!best && wholeUk) {
      // In the UK but in no city: drivers who haven't picked a city get it.
      if (ride.cityId) {
        ride.cityId = null;
        ride.cityName = null;
        await rideRef.update({cityId: null, cityName: null});
      }
    } else if (!best) {
      const names = cities.map((c) => c.name).filter(Boolean).sort();
      await refuseNewRide(rideId, ride, "outside_service_area",
          "TakeARoute doesn't operate at this pickup yet." +
          (names.length ? ` We currently cover ${names.join(", ")}.` : ""));
      return false;
    }
    if (best && ride.cityId !== best.id) {
      ride.cityId = best.id;
      ride.cityName = best.name || null;
      await rideRef.update({cityId: best.id, cityName: best.name || null});
    }
  }

  let live = null;
  if (ride.pricing !== "checked") {
    const checked = await checkAppFare(rideId, ride);
    if (!checked) return false;
    live = checked.live;
  }

  const code = ride.fare && ride.fare.promoCode;
  if (code) {
    if (!promoCodeOk(code)) {
      await refuseNewRide(rideId, ride, "promo_invalid",
          "That promo code isn't valid. Please book again without it.");
      return false;
    }
    const promoRef = db.collection("promoCodes").doc(code);
    const useRef = promoRef.collection("uses").doc(ride.riderId);
    let problem = null;
    await db.runTransaction(async (tx) => {
      const [promoSnap, useSnap] = await Promise.all([tx.get(promoRef),
        tx.get(useRef)]);
      const promo = promoSnap.exists ? promoSnap.data() : null;
      const use = useSnap.exists ? useSnap.data() : null;
      const counts = await useStillCounts(use, rideId, (r) => tx.get(r));
      problem = promoProblem(promo, use, counts);
      if (!problem && Math.abs(Number(promo.percent) / 100 -
          Number(ride.fare.discount || 0)) > 0.0001) {
        problem = "The discount on this code has changed.";
      }
      if (problem) return;
      // Counted once per passenger, even if they cancel and book again.
      const fresh = !use;
      tx.set(useRef, {rideId, riderId: ride.riderId,
        usedAt: FV.serverTimestamp()});
      if (fresh) {
        tx.update(promoRef, {used: FV.increment(1)});
      }
      if (live) tx.update(rideRef, live);
    });
    if (problem) {
      await refuseNewRide(rideId, ride, "promo_invalid",
          `The promo code ${code} couldn't be used: ${problem} ` +
          "Please book again without it.");
      return false;
    }
  }
  return true;
}

/**
 * What a declined card means for the passenger, in a line, from Stripe's
 * error. Shown on the searching screen and in the push.
 * @param {Object} error Stripe error (or {code}).
 * @return {string} Plain words.
 */
function declineText(error) {
  const code = String((error && (error.decline_code || error.code)) || "");
  if (code === "insufficient_funds") {
    return "Insufficient funds on your card. Try a different card.";
  }
  if (code === "no_card") return "Add a card to book this trip.";
  if (code === "expired_card") {
    return "Your card has expired. Try a different card.";
  }
  if (code === "authentication_required") {
    return "Your bank needs you to confirm this card. Try a different card.";
  }
  return "Your card was declined. Try a different card.";
}

/**
 * A card booking's hold, placed as soon as the booking is checked and
 * before any driver is asked. The passenger hears at once that their card
 * was declined (e.g. insufficient funds) instead of a driver accepting and
 * then being told (M&S, 20 Nov 2026). The hold is the ride's from then on:
 * authorizePaymentOnRideAccept reuses it, cancelRidePayment releases it.
 * Returns false when the card was declined: the ride stays "searching" with
 * paymentStatus "auth_failed" (no driver is offered it, appOffers.js and
 * bidJobs.js) until a new card is saved (saveCard).
 * @param {string} rideId Ride id.
 * @param {Object} ride Ride data.
 * @return {Promise<boolean>} Go ahead and offer it.
 */
async function holdAtBooking(rideId, ride) {
  if (ride.paymentMethod !== "card" || !ride.riderId ||
      (ride.source && ride.source !== "app")) {
    return true;
  }
  const rideRef = db.collection("rides").doc(rideId);
  const fresh = (await rideRef.get()).data() || ride;
  if (fresh.status !== "searching" || fresh.paymentIntentId) return true;
  const amount = Math.round((Number(fresh.fareEstimate) || 0) * 100);
  // A 100% promo: nothing to hold (chargeOnRideCompletion: no_charge).
  if (!(amount > 0)) return true;

  const declined = async (error) => {
    const message = declineText(error);
    await rideRef.update({
      paymentStatus: "auth_failed",
      paymentFailure: {
        reason: String((error && error.code) || "declined"),
        declineCode: (error && error.decline_code) || null,
        message,
        atBooking: true,
        at: FV.serverTimestamp(),
      },
      paymentAttempts: FV.increment(1),
    }).catch((e) => console.error("Could not mark declined:", rideId, e));
    await sendPush([fresh.riderId], {
      title: "Card declined",
      body: message,
      channelId: "trip-updates",
      data: {type: "trip", rideId},
    }).catch(() => null);
    return false;
  };

  let customer = null;
  let card = null;
  try {
    const rider = (await db.collection("riders").doc(fresh.riderId).get())
        .data() || {};
    customer = rider.stripeCustomerId || null;
    card = rider.defaultPaymentMethodId || null;
  } catch (error) {
    // The accept will try again, as before.
    console.error("Booking hold: could not read rider:", rideId, error);
    return true;
  }
  // No card on file: the app does not book by card without one
  // (FareEstimationScreen), so leave it to the accept, as before.
  if (!customer || !card) return true;

  let intent;
  try {
    intent = await stripe.paymentIntents.create({
      amount,
      currency: rideCurrency(fresh),
      customer,
      payment_method: card,
      capture_method: "manual",
      confirm: true,
      off_session: true,
      metadata: {rideId, riderId: fresh.riderId, driverId: "", at: "booking"},
    }, {idempotencyKey: `auth_${rideId}_book_${card}`});
  } catch (error) {
    if (error && error.type === "StripeCardError") {
      console.log("Booking hold declined:", rideId, error.code,
          error.decline_code);
      return declined(error);
    }
    // Stripe unreachable or similar: not the passenger's fault. The accept
    // places the hold, as it always did.
    console.error("Booking hold failed:", rideId, error && error.message);
    return true;
  }

  await db.collection("payments").doc(intent.id).set({
    rideId, riderId: fresh.riderId, driverId: null,
    stripePaymentIntentId: intent.id, amount, currency: rideCurrency(fresh),
    status: "authorized", type: "booking_hold",
    createdAt: FV.serverTimestamp(), updatedAt: FV.serverTimestamp(),
  });
  // The passenger may have cancelled while the bank answered.
  const kept = await db.runTransaction(async (tx) => {
    const snap = await tx.get(rideRef);
    const cur = snap.exists ? snap.data() : null;
    if (!cur || cur.status !== "searching" || cur.paymentIntentId) return false;
    tx.update(rideRef, {
      paymentIntentId: intent.id,
      paymentStatus: "authorized",
      paymentFailure: FV.delete(),
    });
    return true;
  });
  if (!kept) {
    await stripe.paymentIntents.cancel(intent.id).catch(() => null);
    await db.collection("payments").doc(intent.id).update({
      status: "canceled", updatedAt: FV.serverTimestamp(),
    }).catch(() => null);
  }
  return true;
}

/* A passenger whose card was declined picked another: a new card (saveCard)
   or a saved one (Wallet, "Use this card"). Both set
   riders/{uid}.defaultPaymentMethodId. Any search the declined card stopped
   is held again on the new card and, if that works, offered to drivers
   with its search clock restarted. Before, only a brand new card resumed it,
   and without checking the card first. */
exports.resumeAfterNewCard = functions
    .runWith({secrets: STRIPE_SECRETS}).firestore
    .document("riders/{riderId}")
    .onUpdate(async (change, context) => {
      const before = change.before.data() || {};
      const after = change.after.data() || {};
      if (!after.defaultPaymentMethodId ||
          after.defaultPaymentMethodId === before.defaultPaymentMethodId) {
        return null;
      }
      const waiting = await db.collection("rides")
          .where("riderId", "==", context.params.riderId)
          .where("status", "==", "searching")
          .get();
      for (const rideDoc of waiting.docs) {
        const ride = rideDoc.data();
        if (ride.paymentStatus !== "auth_failed") continue;
        try {
          await rideDoc.ref.update({
            paymentStatus: "pending",
            paymentFailure: FV.delete(),
            lastDriverCancelAt: FV.serverTimestamp(),
          });
          const fresh = {...ride, paymentStatus: "pending"};
          delete fresh.paymentFailure;
          if (!(await holdAtBooking(rideDoc.id, fresh))) continue;
          await offerRideToDrivers(rideDoc.id, fresh, {restart: true});
        } catch (error) {
          console.error("Could not resume search after card change:",
              rideDoc.id, error);
        }
      }
      return null;
    });

exports.notifyDriversOfNewRide = functions
    .runWith({secrets: STRIPE_SECRETS}).firestore
    .document("rides/{rideId}")
    .onCreate(async (snap, context) => {
      const ride = snap.data();
      // Booked for later in the app: checked now, sent out at its time
      // (bookLater.js). No card hold yet.
      if (ride.status === "scheduled" && ride.riderId &&
          (ride.source || "app") === "app") {
        return bookLater.checkBooking(context.params.rideId, ride);
      }
      if (ride.status !== "searching") return null;
      if (ride.riderId && !(await checkNewRide(context.params.rideId, ride))) {
        return null;
      }
      if (!(await holdAtBooking(context.params.rideId, ride))) return null;
      return offerRideToDrivers(context.params.rideId, ride);
    });

/* Bidding: a driver countered the passenger's offer. Tell the passenger,
   since they may have put the phone down while waiting. */
exports.notifyRiderOfCounterOffer = functions.firestore
    .document("rides/{rideId}/offers/{driverId}")
    .onWrite(async (change, context) => {
      const offer = change.after.exists ? change.after.data() : null;
      if (!offer || offer.status !== "pending") return null;
      const before = change.before.exists ? change.before.data() : null;
      if (before && before.price === offer.price) return null;

      const rideSnap = await db.collection("rides")
          .doc(context.params.rideId).get();
      const ride = rideSnap.exists ? rideSnap.data() : null;
      if (!ride || ride.status !== "searching" || !ride.riderId) return null;

      // The app writes the driver's first name on the offer; a display name
      // set by an admin (driverName.js) replaces it, for the offer list too.
      // Rewriting the name keeps the price, so it does not push again.
      let who = offer.driverName || "A driver";
      const driverSnap = await db.collection("drivers")
          .doc(context.params.driverId).get().catch(() => null);
      const driver = driverSnap && driverSnap.exists ? driverSnap.data() : null;
      if (driver && typeof driver.displayName === "string" &&
          driver.displayName.trim()) {
        who = passengerName(driver, who);
        if (offer.driverName !== who) {
          await change.after.ref.update({driverName: who}).catch((error) =>
            console.error("Offer name not updated:", error.message));
        }
      }

      await sendPush([ride.riderId], {
        title: `${who} offered ` +
          emailMoney(offer.price, rideCurrency(ride).toUpperCase()),
        body: "Open TakeARoute to accept or wait for more offers.",
        channelId: "trip-updates",
        data: {type: "counter_offer", rideId: context.params.rideId},
      });
      return null;
    });

/* The passenger gave up on a female driver: offer the job to everyone who
   was held back the first time. A driver declined a searching job: if
   nobody else available is in range, open it as a BID JOB (bidJobs.js). */
exports.reofferWhenPreferenceDropped = functions.firestore
    .document("rides/{rideId}")
    .onUpdate(async (change, context) => {
      const before = change.before.data();
      const after = change.after.data();
      if (after.status !== "searching") return null;
      const dropped = before.femaleDriverOnly === true &&
        after.femaleDriverOnly !== true;
      if (!dropped) {
        // One at a time: the driver being asked said no, so the next one
        // is asked (appOffers.js). Otherwise the BID JOB check.
        if (await appOffers.afterDecline(context.params.rideId, before,
            after)) {
          return null;
        }
        return bidJobs.afterDecline(context.params.rideId, before, after);
      }
      // One at a time, this asks the next driver once nobody is being
      // asked, now from everyone the preference held back.
      return offerRideToDrivers(context.params.rideId, after);
    });

exports.notifyRideUpdates = functions.firestore
    .document("rides/{rideId}")
    .onUpdate(async (change, context) => {
      const before = change.before.data();
      const after = change.after.data();
      const rideId = context.params.rideId;
      if (before.status === after.status) return null;

      const cancelled = ["cancelled", "canceled"];
      // A follow-on job that ended or went back before it started.
      await followOn.forget(before, after, rideId);
      const trip = {channelId: "trip-updates", data: {type: "trip", rideId}};

      // A ride that ends frees its driver here too, not only from the
      // driver's app: if that app was closed or missed the update, the
      // driver stayed "on_ride" and got no new job pushes.
      const endedDriver = before.driverId || after.driverId;
      if ((after.status === "completed" || cancelled.includes(after.status)) &&
          endedDriver) {
        const driverRef = db.collection("drivers").doc(endedDriver);
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(driverRef);
          if (!snap.exists || snap.data().currentRideId !== rideId) return;
          tx.update(driverRef, {
            isOnRide: false,
            currentRideId: null,
            status: snap.data().status === "on_ride" ?
              "online" : snap.data().status,
          });
        }).catch((error) => {
          console.error("Could not free driver:", endedDriver, error.message);
        });
        // A follow-on job they accepted becomes their job now.
        await followOn.switchAfter(endedDriver, rideId);
      }

      // A ride booked for later whose time has come: bookLater.js
      // (startBookedSearch) holds the card and offers it, and tells the
      // passenger. Not "your driver had to cancel".
      if (before.status === "scheduled" && after.status === "searching" &&
          after.riderId) {
        return null;
      }

      // Back to searching because the card hold failed: the passenger and
      // driver were told by authorizePaymentOnRideAccept, and there is no
      // point offering it again until a card is added.
      // paymentAttempts moves on every failed hold, so a second failure on
      // the same job is caught too.
      if (after.status === "searching" &&
          after.paymentStatus === "auth_failed" &&
          (before.paymentStatus !== "auth_failed" ||
            Number(before.paymentAttempts) !== Number(after.paymentAttempts))) {
        return null;
      }

      // Driver gave the job back: offer it again. Given back by a driver
      // who had taken it, it goes straight out as a BID JOB (bidJobs.js);
      // with BID JOBs switched off, as a normal job.
      if (after.status === "searching" && before.status !== "searching") {
        await sendPush([after.riderId], {...trip,
          title: "Finding you another driver",
          body: "Your driver had to cancel. We are looking for a new one."});
        const gaveBack = ["accepted", "arrived"].includes(before.status) &&
          before.driverId && !after.driverId;
        // The driver who gave it back is not asked again, even in the BID
        // JOB that puts everyone else who said no back in.
        if (gaveBack &&
            await bidJobs.openApp(rideId, "given_back",
                {again: true, keep: [before.driverId]})) {
          return null;
        }
        return offerRideToDrivers(rideId, after, {restart: true});
      }
      if (after.status === "accepted") {
        // The passenger took this driver's counter-offer: the driver may
        // not be looking at the job list, so tell them.
        if (after.acceptedOfferId && after.driverId) {
          // The driver's app marks them busy only while its job list is
          // open, so mark it here: no new job pushes meanwhile, and the
          // app opens on this job.
          const driverRef = db.collection("drivers").doc(after.driverId);
          await db.runTransaction(async (tx) => {
            const snap = await tx.get(driverRef);
            if (!snap.exists || snap.data().isOnRide) return;
            tx.update(driverRef, {
              isOnRide: true,
              currentRideId: rideId,
              status: "on_ride",
            });
          }).catch((error) => {
            console.error("Could not mark driver busy:", error.message);
          });
          await sendPush([after.driverId], {...trip,
            title: "Your offer was accepted",
            body: "The passenger took your price. Head to the pickup."})
              .catch(() => null);
        }
        if (after.followOn && !after.followOn.startedAt) {
          const eta = Number(after.followOn.etaMinutes) || 0;
          return sendPush([after.riderId], {...trip,
            title: "Driver found",
            body: "Your driver is finishing a trip nearby and will head " +
              `to you straight after${eta ? `, in about ${eta} min` : ""}.`});
        }
        if (after.bookedAhead) {
          return sendPush([after.riderId], {...trip,
            title: "Driver assigned",
            body: "A driver has accepted your pickup at " +
              `${bookLater.ukWhen(toMillis(after.pickupAt))} and is ` +
              "heading to you."});
        }
        return sendPush([after.riderId], {...trip,
          title: "Driver on the way",
          body: "Your driver has accepted and is heading to your pickup."});
      }
      if (after.status === "arrived") {
        return sendPush([after.riderId], {...trip,
          title: "Your driver has arrived",
          body: "Please meet your driver at the pickup point."});
      }
      if (after.status === "ongoing") {
        return sendPush([after.riderId], {...trip,
          title: "Your trip has started",
          body: "Sit back. You can follow the route in the app."});
      }
      if (after.status === "completed") {
        // Only promise a receipt to someone we can email it to.
        const hasEmail = after.paymentMethod !== "cash" && after.riderId &&
          await riderEmail(after).catch(() => null);
        return sendPush([after.riderId], {...trip,
          title: "Trip complete",
          body: hasEmail ? "Trip complete. Your receipt is on its way." :
            "Trip complete. Thanks for travelling with TakeARoute."});
      }
      if (cancelled.includes(after.status)) {
        // Timed out with no driver: expireSearchingRides already told them.
        if (after.cancelledBy === "timeout") return null;
        // Completed at the fare so far by chargeTripEndedEarly, which tells
        // the driver; the passenger is told when it completes.
        if (passengerEndedEarly(before, after)) return null;
        if (after.cancelledBy === "driver") {
          const noShow = after.cancelReason === "passenger_no_show";
          const fee = noShow ? cancellationFee(before, after) : 0;
          return sendPush([after.riderId], {...trip,
            title: noShow ? "Ride ended: no-show" : "Ride cancelled",
            body: noShow ?
              "The driver waited at the pickup and reported a no-show." +
              (fee > 0 ? " A no-show fee of " +
                emailMoney(fee, rideCurrency(after)) + " was charged." : "") :
              "Your driver cancelled this ride. " +
              "You have not been charged."});
        }
        if (before.driverId || after.driverId) {
          return sendPush([after.driverId || before.driverId], {...trip,
            title: "Job cancelled",
            body: "The passenger cancelled this job. " +
              "You are free for the next one."});
        }
      }
      return null;
    });

/* Every two minutes: a booking still looking for a driver after the
   dashboard's limit is cancelled, so it does not sit in every driver's
   queue for hours and get accepted once the passenger has given up. Any
   card hold is released by cancelRidePayment, as for any cancellation. */
exports.expireSearchingRides = functions
    .pubsub.schedule("every 2 minutes")
    .onRun(async () => {
      // Also closes a destination change the driver never answered, if its
      // timer missed it (destinationChange.js).
      await destinationChange.sweep();
      // Extended trips' extra miles: no answer by the deadline, or waiting
      // to be settled (extendedTrips.js).
      await extendedTrips.sweep();
      const cfg = await loadAppConfig();
      const limitMs = cfg.dispatch.searchTimeoutMinutes * 60 * 1000;
      const cutoff = TS
          .fromMillis(Date.now() - limitMs);
      const stale = await db.collection("rides")
          .where("status", "==", "searching")
          .where("timestamps.createdAt", "<=", cutoff)
          .get();

      const ms = (t) =>
        (t && typeof t.toMillis === "function" ? t.toMillis() : 0);
      for (const doc of stale.docs) {
        const ride = doc.data();
        const rideRef = doc.ref;
        // The search restarts when a driver gives the job back or a card
        // hold fails, so time it from the latest of those, not the booking.
        // A ride booked for later starts its search at dispatchAt
        // (bookLater.js), and keeps looking until its pickup time at least.
        const searchStarted = Math.max(
            ms(ride.timestamps && ride.timestamps.createdAt),
            ms(ride.dispatchAt),
            ms(ride.lastDriverCancelAt),
            ms(ride.paymentFailure && ride.paymentFailure.at),
        );
        const booked = bookedPickupMs(ride);
        if (Date.now() < Math.max(searchStarted + limitMs, booked)) continue;
        const done = await db.runTransaction(async (tx) => {
          // Firestore transactions must do every read before the first
          // write, so read the passenger before touching the ride.
          const snap = await tx.get(rideRef);
          if (!snap.exists || snap.data().status !== "searching") {
            return false;
          }
          const riderRef = ride.riderId ?
            db.collection("riders").doc(ride.riderId) : null;
          const rider = riderRef ? await tx.get(riderRef) : null;
          tx.update(rideRef, {
            status: "cancelled",
            cancelledBy: "timeout",
            cancelReason: "no_driver_found",
            cancelledAt: FV.serverTimestamp(),
          });
          if (rider && rider.exists &&
              rider.data().currentRideId === doc.id) {
            tx.update(riderRef, {currentRideId: null});
          }
          return true;
        }).catch((error) => {
          console.error("Could not expire ride:", doc.id, error.message);
          return false;
        });
        if (!done) continue;
        await sendPush([ride.riderId], {
          title: "No drivers found",
          body: booked ? "We couldn't find a driver for your pickup at " +
            `${bookLater.ukWhen(booked)}. You have not been charged.` :
            "No drivers were found. Please try again.",
          channelId: "trip-updates",
          data: {type: "trip", rideId: doc.id},
        }).catch(() => null);
        console.log("⌛ Search timed out:", doc.id);
      }
      return null;
    });

/* ======================================
   DRIVER HOURS
   A driver may be online (or on a trip) for at most drivers.maxShiftHours
   in any 24 hours. Every run adds the time since the last run to each
   working driver's workLog, a list of {start, end} spells in ms trimmed to
   the last 24 hours, so logging out and back in does not reset anything.
   At the limit the driver is taken offline (after the trip they are on) and
   rests for drivers.restHours: restUntil, which the rules check before a
   driver can go online again. The count starts afresh after the rest. An
   admin can end a rest early from the dashboard. Keep the sums in step with
   utils/driverHours.js in the app and the dashboard.
====================================== */
const HOURS_TICK_MS = 2 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Online time inside the last 24 hours.
 * @param {Array<{start: number, end: number}>} log Spells in ms.
 * @param {number} now Current time in ms.
 * @return {number} Milliseconds online.
 */
function workedInLastDay(log, now) {
  const from = now - DAY_MS;
  return log.reduce((sum, spell) =>
    sum + Math.max(0, Math.min(spell.end, now) - Math.max(spell.start, from)),
  0);
}

/**
 * The driver's spells, cleaned and trimmed to the last 24 hours.
 * @param {*} raw Stored workLog.
 * @param {number} now Current time in ms.
 * @return {Array<{start: number, end: number}>} Spells.
 */
function recentSpells(raw, now) {
  if (!Array.isArray(raw)) return [];
  return raw
      .filter((s) => s && Number.isFinite(s.start) && Number.isFinite(s.end))
      .filter((s) => s.end > now - DAY_MS)
      .map((s) => ({start: s.start, end: s.end}));
}

/**
 * Takes an online driver off the road whose documents have run out or whose
 * membership is suspended, and tells them (at most twice a day, in case
 * they keep going back online).
 * @param {FirebaseFirestore.DocumentReference} ref Driver.
 * @param {number} now Current time in ms.
 * @return {Promise<void>}
 */
async function takeOffRoad(ref, now) {
  const reason = await db.runTransaction(async (tx) => {
    const fresh = await tx.get(ref);
    const d = fresh.exists ? fresh.data() : null;
    if (!d || d.status !== "online") return null;
    const expired = hasExpiredDocument(d);
    if (!expired && !membershipSuspended(d)) return null;
    tx.update(ref, {
      status: "offline",
      shiftStartedAt: null,
      lastShiftEndedAt: FV.serverTimestamp(),
      forcedOfflineAt: now,
      forcedOfflineReason: expired ? "documents" : "membership",
    });
    if (now - (Number(d.forcedOfflineAt) || 0) < DAY_MS / 2) return null;
    if (expired) return "documents";
    return (d.subscription || {}).status === "expired" ?
      "membership_ended" : "membership";
  }).catch((error) => {
    console.error("Could not take driver offline:", ref.id, error.message);
    return null;
  });
  if (!reason) return;
  await sendPush([ref.id], {
    title: "You've been taken offline",
    body: {
      documents: "One of your documents has expired. Upload a new one to " +
        "go online.",
      membership_ended: "Your membership has ended. Buy a new one from " +
        "the Membership screen to go online again.",
    }[reason] || "Your membership is unpaid. Pay from the Membership " +
      "screen to go online again.",
    channelId: "general",
  }).catch(() => null);
}

exports.enforceDriverHours = functions
    .pubsub.schedule("every 2 minutes")
    .onRun(async () => {
      const cfg = await loadAppConfig();
      const limitMs = cfg.drivers.maxShiftHours * 60 * 60 * 1000;
      const restMs = cfg.drivers.restHours * 60 * 60 * 1000;
      const working = await db.collection("drivers")
          .where("status", "in", ["online", "on_ride"])
          .get();
      const now = Date.now();

      for (const doc of working.docs) {
        const driver = doc.data();
        // Went out of date while online. A driver on a trip finishes it.
        if (driver.status === "online" && (hasExpiredDocument(driver) ||
            membershipSuspended(driver))) {
          await takeOffRoad(doc.ref, now);
          continue;
        }
        const log = recentSpells(driver.workLog, now);
        const last = log[log.length - 1];
        if (last && now - last.end <= HOURS_TICK_MS * 2) {
          last.end = now;
        } else {
          // A new spell: from when they went online if that is recent,
          // otherwise count the time since the last run.
          const went = driver.shiftStartedAt && driver.shiftStartedAt.toMillis ?
            driver.shiftStartedAt.toMillis() : 0;
          const start = went > now - HOURS_TICK_MS * 2 &&
            (!last || went >= last.end) ? went : now - HOURS_TICK_MS;
          log.push({start, end: now});
        }

        const due = limitMs > 0 && workedInLastDay(log, now) >= limitMs;
        if (!due) {
          await doc.ref.update({workLog: log}).catch((error) =>
            console.error("Could not log hours:", doc.id, error.message));
          continue;
        }

        // At the limit. Re-read inside a transaction: a driver who has just
        // accepted a trip finishes it first.
        const rested = await db.runTransaction(async (tx) => {
          const fresh = await tx.get(doc.ref);
          if (!fresh.exists) return false;
          if (fresh.data().status === "on_ride") {
            tx.update(doc.ref, {workLog: log, restDue: true});
            return false;
          }
          if (fresh.data().status !== "online") return false;
          tx.update(doc.ref, {
            status: "offline",
            shiftStartedAt: null,
            workLog: [],
            restDue: admin.firestore.FieldValue.delete(),
            lastShiftEndedAt: admin.firestore.FieldValue.serverTimestamp(),
            restStartedAt: admin.firestore.FieldValue.serverTimestamp(),
            restUntil: restMs > 0 ?
              admin.firestore.Timestamp.fromMillis(now + restMs) : null,
          });
          return true;
        }).catch((error) => {
          console.error("Could not start rest:", doc.id, error.message);
          return false;
        });
        if (!rested) continue;

        const hours = cfg.drivers.maxShiftHours;
        const rest = cfg.drivers.restHours;
        await sendPush([doc.id], {
          title: "Time for a rest",
          body: rest > 0 ?
            `You've been online for ${hours} hours today, so you're offline ` +
            `for the next ${rest} hours for your safety.` :
            `You've been online for ${hours} hours today, so you've been ` +
            "taken offline for your safety.",
          channelId: "general",
          data: {type: "rest"},
        }).catch(() => null);
        console.log("😴 Rest started:", doc.id, `${hours}h online`);
      }
      return null;
    });

exports.notifyChatMessage = functions.firestore
    .document("rides/{rideId}/messages/{messageId}")
    .onCreate(async (snap, context) => {
      const msg = snap.data();
      const rideSnap = await db.collection("rides")
          .doc(context.params.rideId).get();
      if (!rideSnap.exists) return null;
      const ride = rideSnap.data();
      const toDriver = msg.senderType !== "driver";
      const to = toDriver ? ride.driverId : ride.riderId;
      const text = String(msg.text || "");
      return sendPush([to], {
        title: toDriver ? "Message from your passenger" :
          "Message from your driver",
        body: text.length > 120 ? text.slice(0, 117) + "..." : text,
        channelId: "messages",
        data: {type: "chat", rideId: context.params.rideId},
      });
    });

exports.notifySupportReply = functions.firestore
    .document("reports/{reportId}/messages/{messageId}")
    .onCreate(async (snap, context) => {
      if (snap.data().senderRole !== "admin") return null;
      const reportSnap = await db.collection("reports")
          .doc(context.params.reportId).get();
      if (!reportSnap.exists) return null;
      // Office-logged tickets have no app user to tell.
      if (reportSnap.data().reporterType === "office") return null;
      return sendPush([reportSnap.data().reporterId], {
        title: snap.data().fromFleet ?
          `Reply from ${snap.data().senderName || "your taxi firm"}` :
          "Reply from TakeARoute support",
        body: "Open My reports to read it.",
        channelId: "messages",
        data: {type: "report", reportId: context.params.reportId},
      });
    });

exports.notifyAnnouncement = functions.firestore
    .document("announcements/{id}")
    .onCreate(async (snap) => {
      const a = snap.data();
      let uids = [];
      if (a.audience === "user") {
        uids = [a.userId];
      } else {
        const wantDrivers = a.audience === "drivers" || a.audience === "all";
        const wantRiders = a.audience === "riders" || a.audience === "all";
        const all = await db.collection("pushTokens").get();
        const users = await Promise.all(all.docs.map((d) =>
          db.collection("users").doc(d.id).get()));
        users.forEach((u, i) => {
          const role = u.exists ? u.data().role : null;
          if ((role === "driver" && wantDrivers) ||
              (role === "rider" && wantRiders)) {
            uids.push(all.docs[i].id);
          }
        });
      }
      return sendPush(uids, {
        title: a.title || "TakeARoute",
        body: a.body || "",
        channelId: "general",
        data: {type: "announcement"},
      });
    });

exports.notifyChangeRequestDecision = functions.firestore
    .document("changeRequests/{id}")
    .onUpdate(async (change, context) => {
      const before = change.before.data();
      const after = change.after.data();
      if (before.status === after.status || after.status === "pending") {
        return null;
      }
      const ok = after.status === "approved";
      if (ok && after.kind === "detail" && after.requestedValue) {
        // The dashboard already updated the driver document; keep the Auth
        // account (what sign-in checks) in step for contact details.
        const value = String(after.requestedValue).trim();
        const authPatch = after.field === "email" ? {email: value} :
          after.field === "phoneNumber" && value.startsWith("+") ?
            {phoneNumber: value} : null;
        if (authPatch) {
          try {
            await admin.auth().updateUser(after.driverId, authPatch);
          } catch (error) {
            console.error("Auth update failed for change request",
                context.params.id, error);
          }
        }
      }
      return sendPush([after.driverId], {
        title: ok ? "Change approved" : "Change not approved",
        body: ok ?
          `Your ${String(after.fieldLabel || "details").toLowerCase()} ` +
            "has been updated." :
          (after.adminNote || "Open Personal details to see why."),
        channelId: "general",
        data: {type: "change_request"},
      });
    });


/* ======================================
   RIDE RECEIPTS BY EMAIL
   Sent through Resend once payment is captured, and on request from the app.
   Set the key first:  firebase functions:secrets:set RESEND_API_KEY
   Optional sender override: RECEIPT_FROM (default
   receipts@invoice.takearoute.ltd, the domain verified in Resend).
====================================== */
const RECEIPT_SECRETS = ["RESEND_API_KEY"];

/**
 * Money for emails, e.g. 12.5 -> "£12.50".
 * @param {number} amount Amount in major units.
 * @param {string} code Currency code.
 * @return {string} Formatted amount.
 */
function emailMoney(amount, code) {
  const symbols = {
    GBP: "£", EUR: "€", USD: "$", CAD: "CA$", AUD: "A$",
    AED: "AED ", PKR: "Rs ", SAR: "SAR ",
  };
  const c = String(code || "GBP").toUpperCase();
  const n = Number(amount);
  return (symbols[c] || `${c} `) + (Number.isFinite(n) ? n.toFixed(2) : "0.00");
}

/**
 * Escapes text placed into the email HTML.
 * @param {string} value Raw text.
 * @return {string} Safe text.
 */
function escapeHtml(value) {
  return String(value === undefined || value === null ? "" : value)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
}

/**
 * How the fare was paid, in words, for the receipt.
 * @param {Object} ride Ride document.
 * @return {string} One sentence.
 */
function paidLine(ride) {
  if (ride.paymentStatus === "no_charge") return "Nothing to pay on this trip.";
  if (ride.collectBy === "account") {
    return `Charged to the ${(ride.account && ride.account.company) ||
      "company"} account.`;
  }
  if (ride.collectBy === "card") return "Paid by card to the driver.";
  if (ride.paymentMethod === "cash") return "Paid in cash to the driver.";
  // Booked as cash, paid by card instead (cardSwitch.js).
  const ps = ride.paymentSwitch || {};
  const booked = ["held", "paid"].includes(ps.state) ? "Booked as cash. " : "";
  // The card did not cover a raised fare: the rest went to the driver in
  // cash (destinationChange.js).
  const fare = ride.fare || {};
  const code = ride.currency || fare.currency;
  // Ride credit from invite-a-friend took part of it (referrals.js).
  const credit = Number(fare.creditApplied) > 0 ?
    ` ${emailMoney(fare.creditApplied, code)} came off as ride credit.` : "";
  if (Number(fare.cashExtra) > 0) {
    return `${booked}Paid by card ending ${ride.cardLast4 || "on file"} ` +
      `(${emailMoney(fare.cardTotal, code)}) and ` +
      `${emailMoney(fare.cashExtra, code)} in cash to the driver.${credit}`;
  }
  if (credit) {
    return `${booked}Paid by card ending ${ride.cardLast4 ||
      ps.cardLast4 || "on file"} (${emailMoney(fare.cardTotal, code)}).` +
      credit;
  }
  return `${booked}Paid by card ending ${ride.cardLast4 ||
    ps.cardLast4 || "on file"}.`;
}

/**
 * The fare lines of a receipt, so that they add up to what was charged.
 * Base, distance, stops and time are only shown when they really make up
 * the fare; a minimum fare, an agreed price or a trip ended early gets one
 * line.
 * @param {Object} fare The ride's fare.
 * @param {Function} add Adds a line (label, value).
 * @param {string} currency Currency code.
 */
function addFareLines(fare, add, currency) {
  const r2 = (n) => Math.round(n * 100) / 100;
  const vat = Number(fare.vat) || 0;
  const discount = Number(fare.discountAmount) || 0;
  const net = r2((Number(fare.total) || 0) - vat + discount);
  const scale = (Number(fare.rideMultiplier) || 1) *
    (Number(fare.surgeMultiplier) || 1);
  const base = r2(Number(fare.baseFare) * scale);
  const distance = r2(Number(fare.distanceFare) * scale);
  const time = r2(Number(fare.timeFare) * scale);
  // Stops are charged after the busy-time multiplier (fareFor).
  const stops = r2(Number(fare.stopCharge) || 0);
  // The way back of a return trip (returnTrip.js).
  const back = r2(Number(fare.returnFare) || 0);
  const adds = fare.endedEarlyPercent === undefined &&
    Math.abs(base + distance + time + stops + back - net) <= 0.03;
  if (adds) {
    // First-mile pricing: one Distance line, so the receipt does not show
    // the first-mile price or the rate per mile (M&S, 20 Nov 2026).
    if (fare.pricing === "first_mile") {
      add("Distance", emailMoney(r2(base + distance), currency));
    } else {
      add("Base fare", emailMoney(base, currency));
      add("Distance", emailMoney(distance, currency));
    }
    if (stops > 0) {
      add(`Stops (${Number(fare.stops) || 0})`, emailMoney(stops, currency));
    }
    if (back > 0) add("Return journey", emailMoney(back, currency));
    // Any rounding goes on the last line.
    add("Time", emailMoney(r2(net - base - distance - stops - back),
        currency));
  } else if (net > 0) {
    add(fare.endedEarlyPercent !== undefined ?
      "Fare for the part travelled" : "Trip fare",
    emailMoney(net, currency));
  }
  if (discount > 0) add("Promo discount", "-" + emailMoney(discount, currency));
  if (vat > 0) {
    add(fare.vatPercent ? `VAT (${fare.vatPercent}%)` : "VAT",
        emailMoney(vat, currency));
  }
}

/**
 * Builds the receipt email.
 * @param {Object} ride Ride document.
 * @param {string} rideId Ride id.
 * @param {Object} extra {driverName, vehicle, riderName}.
 * @return {Object} {subject, html, text}.
 */
function buildReceipt(ride, rideId, extra) {
  const currency = ride.currency ||
    (ride.fare && ride.fare.currency) || "GBP";
  const fare = ride.fare || {};
  const isFee = ride.paymentStatus === "cancellation_fee";
  const total = isFee ? Number(ride.cancellationFee) || 0 :
    Number(fare.finalTotal || fare.total || ride.fareEstimate || 0);
  const stamp = ride.completedAt || ride.cancelledAt;
  const when = stamp && stamp.toDate ? stamp.toDate() : new Date();
  const date = when.toLocaleDateString("en-GB",
      {weekday: "long", day: "numeric", month: "long", year: "numeric",
        timeZone: "Europe/London"});
  const time = when.toLocaleTimeString("en-GB",
      {hour: "2-digit", minute: "2-digit", timeZone: "Europe/London"});

  const lines = [];
  const add = (label, value, opts) => {
    if (value === null || value === undefined) return;
    lines.push({label, value, muted: opts && opts.muted});
  };
  if (isFee) {
    add("Cancellation fee", emailMoney(total, currency));
  } else {
    addFareLines(fare, add, currency);
    // A trip that went past the drop-off, or whose destination the
    // passenger changed on the way (destinationChange.js).
    // Only once the extra was actually added (extendedTrips.js); trips
    // from before approval was asked for have no state and were charged.
    const ext = ride.extendedTrip;
    if (ext && (!ext.state || ["charged", "collect"].includes(ext.state))) {
      const miles = (Number(ext.extraKm) || 0) * 0.621371;
      add("Extended trip", `${miles.toFixed(1)} mi past the drop-off` +
          (Number(fare.extendedExtra) > 0 ?
            `, ${emailMoney(fare.extendedExtra, currency)}` : ""));
    }
    const changes = (ride.destinationChanges || [])
        .filter((c) => c && c.outcome === "accepted");
    if (changes.length && ride.originalDropoffLocation) {
      add("Destination changed", "from " + String(
          ride.originalDropoffLocation.address || "the booked drop-off")
          .split(",")[0]);
    }
    // A waiting charge the card refused was not paid, so it is not listed.
    if (Number(fare.waitingCharge) > 0 && !ride.extraChargeFailed) {
      add("Waiting time", emailMoney(fare.waitingCharge, currency));
    }
  }
  // A tip is charged on its own after the trip, so it shows on a receipt
  // sent (or resent) once it has been paid, and counts in the total paid.
  const tip = !isFee && ride.tip && ride.tip.status === "paid" ?
    Number(ride.tip.amount) || 0 : 0;
  // Ride credit (referrals.js) is part of the fare but not paid by them.
  const credit = !isFee ? Number(fare.creditApplied) || 0 : 0;
  if (credit > 0) add("Ride credit", "-" + emailMoney(credit, currency));
  if (tip > 0) add("Tip for your driver", emailMoney(tip, currency));
  const paid = Math.round((total - credit + tip) * 100) / 100;

  const rowsHtml = lines.map((l) => `
      <tr>
        <td style="padding:6px 0;color:#4B5563;font-size:14px;">
          ${escapeHtml(l.label)}</td>
        <td style="padding:6px 0;text-align:right;color:#1F2937;
          font-size:14px;">${escapeHtml(l.value)}</td>
      </tr>`).join("");

  const pickup = (ride.pickupLocation && ride.pickupLocation.address) || "";
  const dropoff = endAddress(ride);
  const distance = ride.route && ride.route.distanceKm ?
    `${ride.route.distanceKm} km` : "";
  const duration = ride.route && ride.route.durationMinutes ?
    `${Math.ceil(ride.route.durationMinutes)} min` : "";

  const html = `<!doctype html>
<html><body style="margin:0;background:#F3F4F6;
  font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;">
  <div style="max-width:560px;margin:0 auto;padding:24px 16px;">
    <div style="background:#0B0F1A;border-radius:24px;padding:24px;">
      <div style="color:#AEB5C4;font-size:14px;">
        ${extra.fleetName ? escapeHtml(extra.fleetName) + " &middot; " : ""}
        TakeARoute receipt</div>
      <div style="color:#B8F03A;font-size:34px;font-weight:800;margin-top:6px;">
        ${escapeHtml(emailMoney(paid, currency))}</div>
      <div style="color:#AEB5C4;font-size:13px;margin-top:4px;">
        ${escapeHtml(date)}, ${escapeHtml(time)}</div>
    </div>

    <div style="background:#fff;border:1px solid #E5E7EB;border-radius:24px;
      padding:20px;margin-top:14px;">
      <div style="font-size:15px;color:#1F2937;font-weight:600;">
        ${escapeHtml(pickup)}</div>
      <div style="color:#9CA3AF;font-size:12px;margin:6px 0;">to</div>
      <div style="font-size:15px;color:#1F2937;font-weight:600;">
        ${escapeHtml(dropoff)}</div>
      <div style="color:#6B7280;font-size:13px;margin-top:12px;">
        ${escapeHtml([distance, duration].filter(Boolean).join(", "))}</div>
    </div>

    <div style="background:#fff;border:1px solid #E5E7EB;border-radius:24px;
      padding:20px;margin-top:14px;">
      <table style="width:100%;border-collapse:collapse;">${rowsHtml}
        <tr><td colspan="2" style="border-top:1px solid #E5E7EB;
          padding-top:10px;"></td></tr>
        <tr>
          <td style="color:#0B0F1A;font-size:16px;font-weight:700;">
            Total paid</td>
          <td style="text-align:right;color:#0B0F1A;font-size:16px;
            font-weight:800;">${escapeHtml(emailMoney(paid, currency))}</td>
        </tr>
      </table>
      <div style="color:#6B7280;font-size:13px;margin-top:12px;">
        ${escapeHtml(paidLine(ride))}
      </div>
    </div>

    <div style="background:#fff;border:1px solid #E5E7EB;border-radius:24px;
      padding:20px;margin-top:14px;">
      <div style="color:#6B7280;font-size:12px;font-weight:700;
        text-transform:uppercase;">Your driver</div>
      <div style="font-size:15px;color:#1F2937;margin-top:6px;">
        ${escapeHtml(extra.driverName || "TakeARoute driver")}
        ${extra.vehicle ? ", " + escapeHtml(extra.vehicle) : ""}</div>
      ${ride.passengerFor && ride.passengerFor.name ? `
      <div style="color:#6B7280;font-size:12px;font-weight:700;
        text-transform:uppercase;margin-top:12px;">Booked for</div>
      <div style="font-size:15px;color:#1F2937;margin-top:6px;">
        ${escapeHtml(ride.passengerFor.name)}</div>` : ""}
    </div>

    <div style="color:#6B7280;font-size:12px;line-height:18px;
      margin:18px 4px 0;">
      Trip reference ${escapeHtml(String(rideId).slice(0, 8).toUpperCase())}.
      Something wrong with this trip? Report it in the app under My reports and
      support will reply.
    </div>
  </div>
</body></html>`;

  const text = [
    `${extra.fleetName ? extra.fleetName + " / " : ""}TakeARoute receipt, ` +
      `${date} ${time}`,
    paidLine(ride),
    `${pickup} to ${dropoff}`,
    ...lines.map((l) => `${l.label}: ${l.value}`),
    `Total paid: ${emailMoney(paid, currency)}`,
    `Driver: ${extra.driverName || "TakeARoute driver"}`,
    ...(ride.passengerFor && ride.passengerFor.name ?
      [`Booked for: ${ride.passengerFor.name}`] : []),
    `Trip reference ${String(rideId).slice(0, 8).toUpperCase()}`,
  ].join("\n");

  return {
    subject: `Your TakeARoute receipt, ${emailMoney(paid, currency)}`,
    html,
    text,
  };
}

/**
 * Finds the passenger's email: the ride, their record, then their login.
 * @param {Object} ride Ride document.
 * @return {Promise<string|null>} Email address.
 */
async function riderEmail(ride) {
  if (ride.riderEmail) return ride.riderEmail;
  if (!ride.riderId) return null;
  // The login email is the one they proved they own (an email change in
  // the app only lands there once the link is clicked), so it comes first.
  try {
    const user = await admin.auth().getUser(ride.riderId);
    if (user.email) return user.email;
  } catch (error) {
    // Fall through to the stored one.
  }
  const snap = await db.collection("riders").doc(ride.riderId).get();
  return snap.exists && snap.data().email ? snap.data().email : null;
}

/**
 * Sends the receipt for one ride.
 * @param {string} rideId Ride id.
 * @param {Object} ride Ride document.
 * @param {string} to Optional address to send to instead.
 * @return {Promise<Object>} {sent: boolean, reason?: string}.
 */
async function emailRideReceipt(rideId, ride, to) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.log("No RESEND_API_KEY set, skipping receipt");
    return {sent: false, reason: "not_configured"};
  }
  const address = to || await riderEmail(ride);
  if (!address) return {sent: false, reason: "no_email"};

  const [driverSnap, riderSnap] = await Promise.all([
    ride.driverId ?
      db.collection("drivers").doc(ride.driverId).get() : null,
    ride.riderId ? db.collection("riders").doc(ride.riderId).get() : null,
  ]);
  const driver = driverSnap && driverSnap.exists ? driverSnap.data() : {};
  const rider = riderSnap && riderSnap.exists ? riderSnap.data() : {};
  const vehicle = [driver.makeModel, driver.registrationNumber]
      .filter(Boolean).join(", ");

  const mail = buildReceipt(ride, rideId, {
    driverName: receiptName(driver),
    vehicle,
    riderName: rider.fullName || (ride.customer && ride.customer.name) || "",
    fleetName: ride.fleetName || "",
  });

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: process.env.RECEIPT_FROM ||
        "TakeARoute <receipts@invoice.takearoute.ltd>",
      to: [address],
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
    }),
  });

  if (!response.ok) {
    const detail = await response.text();
    console.error(`Receipt send failed (${response.status}): ${detail}`);
    return {sent: false, reason: "send_failed"};
  }

  if (!ride.receiptForDriver) {
    await db.collection("rides").doc(rideId).update({
      receiptSentAt: admin.firestore.FieldValue.serverTimestamp(),
      receiptSentTo: address,
    }).catch(() => null);
  }
  return {sent: true, to: address};
}

/* Sends the receipt once the payment has been captured. */
exports.sendReceiptOnPaymentCaptured = functions
    .runWith({secrets: RECEIPT_SECRETS})
    .firestore.document("rides/{rideId}")
    .onUpdate(async (change, context) => {
      const before = change.before.data();
      const after = change.after.data();
      const captured = ["captured", "paid", "cash", "no_charge",
        "cancellation_fee"].includes(after.paymentStatus);
      if (!captured || before.paymentStatus === after.paymentStatus) {
        return null;
      }
      // Booked as cash and paid by card afterwards (cardSwitch.js): the
      // cash receipt has gone, so this one says it was paid by card.
      const switched = before.paymentStatus === "cash" &&
        after.paymentStatus === "captured" && after.paymentSwitch;
      if (after.receiptSentAt && !switched) return null;
      const result = await emailRideReceipt(context.params.rideId, after);
      console.log(`Receipt for ${context.params.rideId}:`,
          JSON.stringify(result));
      return null;
    });

/* Passenger taps "Email receipt", optionally to a different address. */
exports.resendRideReceipt = functions
    .runWith({secrets: RECEIPT_SECRETS})
    .https.onCall(async (data, context) => {
      if (!context.auth) {
        throw new functions.https.HttpsError("unauthenticated",
            "Please sign in.");
      }
      const rideId = data && data.rideId;
      if (!rideId) {
        throw new functions.https.HttpsError("invalid-argument",
            "Missing rideId");
      }
      const snap = await db.collection("rides").doc(rideId).get();
      if (!snap.exists) {
        throw new functions.https.HttpsError("not-found", "Ride not found");
      }
      const ride = snap.data();
      if (ride.riderId !== context.auth.uid) {
        throw new functions.https.HttpsError("permission-denied",
            "This is not your trip.");
      }

      let to = null;
      if (data.email) {
        to = String(data.email).trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
          throw new functions.https.HttpsError("invalid-argument",
              "That email address does not look right.");
        }
      }

      const result = await emailRideReceipt(rideId, ride, to);
      if (!result.sent) {
        const messages = {
          not_configured: "Receipts are not switched on yet.",
          no_email: "We do not have an email address for you. " +
            "Enter one and try again.",
          send_failed: "The receipt could not be sent. Please try again.",
        };
        throw new functions.https.HttpsError("failed-precondition",
            messages[result.reason] || "The receipt could not be sent.");
      }
      return result;
    });


/* A driver emails the receipt for one of their finished trips, to
   themselves or to the customer (e.g. a phone booking's passenger). It
   shows the fleet's name when the job came through a fleet. */
exports.emailDriverReceipt = functions
    .runWith({secrets: RECEIPT_SECRETS})
    .https.onCall(async (data, context) => {
      const {HttpsError} = functions.https;
      if (!context.auth) throw new HttpsError("unauthenticated", "Sign in.");
      const rideId = data && typeof data.rideId === "string" ?
        data.rideId.slice(0, 128) : "";
      const snap = rideId ? await db.collection("rides").doc(rideId).get() :
        null;
      if (!snap || !snap.exists) {
        throw new HttpsError("not-found", "Trip not found.");
      }
      const ride = snap.data();
      if (ride.driverId !== context.auth.uid) {
        throw new HttpsError("permission-denied", "This is not your trip.");
      }
      if (ride.status !== "completed") {
        throw new HttpsError("failed-precondition",
            "A receipt is only available once the trip is finished.");
      }
      let to = data && data.email ? String(data.email).trim() : "";
      if (!to) {
        const user = await admin.auth().getUser(context.auth.uid)
            .catch(() => null);
        to = (user && user.email) || "";
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
        throw new HttpsError("invalid-argument",
            "Enter the email address to send it to.");
      }
      // Receipt bookkeeping fields belong to the passenger's copy; a
      // driver's copy does not change them.
      const result = await emailRideReceipt(rideId,
          Object.assign({}, ride, {receiptForDriver: true}), to);
      if (!result.sent) {
        throw new HttpsError("failed-precondition",
            result.reason === "not_configured" ?
              "Receipts are not switched on yet." :
              "The receipt could not be sent. Please try again.");
      }
      return {sent: true, to};
    });

/* ======================================
   MASKED CALLING (Twilio)
   Neither side sees the other's number. Twilio rings the person who tapped
   Call, then rings the other party and bridges them. Only works while a trip
   is live (accepted, arrived or ongoing).
   Secrets: TWILIO_SID (Account SID), TWILIO_TOKEN (Auth Token),
   TWILIO_NUMBER (the purchased UK number, e.g. +447700900123).
====================================== */
const TWILIO_SECRETS = ["TWILIO_SID", "TWILIO_TOKEN", "TWILIO_NUMBER"];
const CALLABLE_RIDE_STATUSES = ["accepted", "arrived", "ongoing"];

/**
 * Puts a number into international form. UK-only for now, so a number with
 * a leading 0 is always British, including 03 (0300, 0330, 0345). A
 * Pakistani number needs its +92 or 0092.
 * @param {string} raw Number as stored.
 * @return {string|null} E.164 number, or null if it cannot be read.
 */
function toE164(raw) {
  if (!raw) return null;
  let value = String(raw).replace(/[^\d+]/g, "");
  if (value.startsWith("+")) return value.length >= 8 ? value : null;
  if (value.startsWith("00")) value = "+" + value.slice(2);
  else if (value.startsWith("0")) value = "+44" + value.slice(1);
  else if (/^(44|92)/.test(value)) value = "+" + value;
  else return null;
  return value.length >= 8 ? value : null;
}

/**
 * Phone number held for a driver or passenger.
 * @param {string} collection "drivers" or "riders".
 * @param {string} uid User id.
 * @return {Promise<string|null>} E.164 number.
 */
async function phoneFor(collection, uid) {
  if (!uid) return null;
  const snap = await db.collection(collection).doc(uid).get();
  let data = snap.exists ? snap.data() : {};
  if (collection === "drivers") data = await privacy.withPrivate(uid, data);
  const stored = data.phoneNumber || data.phone;
  // A stored number we can't read falls back to the sign-in number.
  const fromStored = toE164(stored);
  if (fromStored) return fromStored;
  try {
    const user = await admin.auth().getUser(uid);
    return toE164(user.phoneNumber);
  } catch (error) {
    return null;
  }
}

/**
 * Twilio details from Secret Manager, or throws while calling is off.
 * "placeholder" is what the launch guide stores before the real Twilio
 * details exist; it, and anything that is not a real account SID, counts as
 * not configured rather than ringing Twilio.
 * @return {Object} {sid, token, from}
 */
function twilioConfig() {
  const sid = process.env.TWILIO_SID;
  const token = process.env.TWILIO_TOKEN;
  const from = process.env.TWILIO_NUMBER;
  const unset = (v) => !v || /^placeholder$/i.test(String(v).trim());
  if (unset(sid) || unset(token) || unset(from) ||
      !/^AC[0-9a-f]{32}$/i.test(String(sid).trim())) {
    throw new functions.https.HttpsError("failed-precondition",
        "Calling is not switched on yet.");
  }
  return {sid, token, from};
}

/**
 * Rings callerNumber, says a line, then connects them to otherNumber. Both
 * legs show the TakeARoute number.
 * @param {Object} twilio From twilioConfig().
 * @param {string} callerNumber E.164, rung first.
 * @param {string} otherNumber E.164, rung once the caller answers.
 * @param {string} say What the caller hears while it connects.
 * @return {Promise<Object>} Twilio's call record ({sid, ...}).
 */
async function bridgeCall(twilio, callerNumber, otherNumber, say) {
  const {sid, token, from} = twilio;
  const xml = (v) => String(v).replace(/[<>&"']/g, (c) =>
    ({"<": "&lt;", ">": "&gt;", "&": "&amp;", "\"": "&quot;",
      "'": "&apos;"})[c]);
  const twiml = "<Response><Say voice=\"alice\">" + xml(say) +
    "</Say><Dial callerId=\"" + from + "\" timeout=\"30\">" +
    otherNumber + "</Dial></Response>";

  const body = new URLSearchParams({
    To: callerNumber,
    From: from,
    Twiml: twiml,
    TimeLimit: "900",
  });

  const response = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls.json`,
      {
        method: "POST",
        headers: {
          "Authorization": "Basic " +
            Buffer.from(`${sid}:${token}`).toString("base64"),
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: body.toString(),
      },
  );

  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error("Twilio call failed:", response.status,
        result && result.message ? result.message : "no message");
    throw new functions.https.HttpsError("internal",
        "The call could not be connected. Please try again.");
  }
  return result;
}

/* Passenger or driver taps Call during a live trip. */
exports.startMaskedCall = functions
    .runWith({secrets: TWILIO_SECRETS})
    .https.onCall(async (data, context) => {
      if (!context.auth) {
        throw new functions.https.HttpsError("unauthenticated",
            "Please sign in.");
      }
      const twilio = twilioConfig();

      const rideId = data && data.rideId;
      if (!rideId) {
        throw new functions.https.HttpsError("invalid-argument",
            "Missing rideId");
      }

      const snap = await db.collection("rides").doc(rideId).get();
      if (!snap.exists) {
        throw new functions.https.HttpsError("not-found", "Ride not found");
      }
      const ride = snap.data();
      const uid = context.auth.uid;
      const isDriver = ride.driverId === uid;
      const isRider = ride.riderId === uid;
      if (!isDriver && !isRider) {
        throw new functions.https.HttpsError("permission-denied",
            "This is not your trip.");
      }
      if (!CALLABLE_RIDE_STATUSES.includes(ride.status)) {
        throw new functions.https.HttpsError("failed-precondition",
            "Calling is only available during a trip. " +
            "Use My reports if you need help after a trip.");
      }

      // A fleet's phone booking has no passenger account: the driver is
      // put through to the number the office took, which the driver's app
      // never shows. The customer sees the fleet's own line if it has one,
      // so a call back reaches the office.
      const phoneBooking = isDriver && !ride.riderId &&
        !!(ride.customer && ride.customer.phone);
      let line = twilio;
      if (phoneBooking && ride.fleetId) {
        const fleet = await db.collection("fleets").doc(ride.fleetId).get()
            .catch(() => null);
        const own = fleet && fleet.exists ?
          toE164((fleet.data().phoneLine || {}).number) : null;
        if (own) line = Object.assign({}, twilio, {from: own});
      }

      const callerNumber = isDriver ?
        await phoneFor("drivers", ride.driverId) :
        await phoneFor("riders", ride.riderId);
      // Booked for someone else (passengerFor): the driver is put through
      // to the person riding, if the booker gave their mobile, otherwise
      // to the booker. The booker still calls the driver as usual.
      const riderNumber = async () => {
        if (ride.passengerFor && ride.passengerFor.hasPhone === true) {
          const c = await db.collection("rides").doc(rideId)
              .collection("contact").doc("passenger").get().catch(() => null);
          const phone = c && c.exists ? toE164(c.data().phone) : null;
          if (phone) return phone;
        }
        return phoneFor("riders", ride.riderId);
      };
      const otherNumber = phoneBooking ?
        toE164(await customerContacts.customerPhone(rideId, ride)) :
        isDriver ?
        await riderNumber() :
        await phoneFor("drivers", ride.driverId);

      if (!callerNumber) {
        throw new functions.https.HttpsError("failed-precondition",
            "We do not have your phone number. Add it in your profile.");
      }
      if (!otherNumber) {
        throw new functions.https.HttpsError("failed-precondition",
            isDriver ?
              phoneBooking ? "The office has no number for this customer." :
              "The passenger has no phone number on file." :
              "Your driver has no phone number on file.");
      }

      // Ring the caller first, then bridge to the other party. The caller ID
      // on both legs is the TakeARoute number (or the fleet's line), so
      // neither sees the other.
      const result = await bridgeCall(line, callerNumber, otherNumber,
          phoneBooking ?
            "Connecting you to your customer. Please hold." :
            "Connecting you to your TakeARoute trip. Please hold.");

      // Logged for disputes. Numbers are not stored.
      await db.collection("rides").doc(rideId).collection("calls").add({
        callSid: result.sid || null,
        startedBy: isDriver ? "driver" : "rider",
        startedById: uid,
        rideStatus: ride.status,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      }).catch(() => null);

      return {connecting: true, callSid: result.sid || null};
    });


/* ======================================
   RATINGS
   The app writes driverRating / riderRating onto the ride. This keeps a
   running average on the person being rated.
====================================== */
exports.updateAverageRating = functions.firestore
    .document("rides/{rideId}")
    .onUpdate(async (change) => {
      const before = change.before.data();
      const after = change.after.data();
      const jobs = [];

      const apply = (collection, uid, ratingObj) => {
        // 1 to 5 whole stars only: one rating of 1000 swung an average.
        const stars = Number(ratingObj && ratingObj.stars);
        if (!uid || !Number.isInteger(stars) || stars < 1 || stars > 5) return;
        ratingObj = {...ratingObj, stars};
        const ref = db.collection(collection).doc(uid);
        jobs.push(db.runTransaction(async (t) => {
          const snap = await t.get(ref);
          if (!snap.exists) return;
          const d = snap.data();
          const count = Number(d.ratingCount) || 0;
          const avg = Number(d.rating) || 0;
          const newCount = count + 1;
          const newAvg = (avg * count + ratingObj.stars) / newCount;
          t.update(ref, {
            rating: Math.round(newAvg * 100) / 100,
            ratingCount: newCount,
          });
        }));
      };

      if (!before.driverRating && after.driverRating) {
        apply("drivers", after.driverId, after.driverRating);
      }
      if (!before.riderRating && after.riderRating) {
        apply("riders", after.riderId, after.riderRating);
      }
      await Promise.all(jobs);
      return null;
    });


/* ======================================
   DOCUMENT EXPIRY DETECTION
   Reads the expiry date off a driver's uploaded licence, insurance or MOT
   with Cloud Vision, so admins do not have to type it from the image.
   Needs the Vision API enabled on the project:
     gcloud services enable vision.googleapis.com
====================================== */

/**
 * Which documentExpiry key a file in drivers/{id}/ belongs to, from the
 * names the app and the dashboard give uploads. Null for files with no
 * expiry (selfie, V5C log book, company hire permission letter).
 * @param {string} file File name without the folder.
 * @return {string|null} Expiry key.
 */
function expiryKeyForFile(file) {
  const name = String(file || "").toLowerCase();
  if (name.startsWith("driverlicense") || name.startsWith("drivinglicence")) {
    return "drivingLicence";
  }
  if (name.startsWith("pcolicen") || name.startsWith("pcopaper")) {
    return "privateHireLicence";
  }
  if (name.startsWith("vehiclelicence")) return "vehicleLicence";
  if (name.startsWith("phvinsurance") || name.startsWith("insurance")) {
    return "insurance";
  }
  if (name.startsWith("mot")) return "mot";
  return null;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug",
  "sep", "oct", "nov", "dec"];

/**
 * Every date mentioned in a block of OCR text, with where it was found.
 * @param {string} text OCR output.
 * @return {Array<{date: Date, index: number}>} Dates found.
 */
function datesIn(text) {
  const found = [];
  const push = (y, m, d, index) => {
    if (y < 100) y += 2000;
    if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1990 || y > 2100) return;
    const date = new Date(Date.UTC(y, m - 1, d));
    if (date.getUTCMonth() !== m - 1) return;
    found.push({date, index});
  };
  let match;
  const numeric = /\b(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})\b/g;
  while ((match = numeric.exec(text))) {
    push(Number(match[3]), Number(match[2]), Number(match[1]), match.index);
  }
  const iso = /\b(\d{4})-(\d{2})-(\d{2})\b/g;
  while ((match = iso.exec(text))) {
    push(Number(match[1]), Number(match[2]), Number(match[3]), match.index);
  }
  const dayFirst =
    /\b(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3})[a-z]*\.?,?\s+(\d{4})\b/gi;
  while ((match = dayFirst.exec(text))) {
    const m = MONTHS.indexOf(match[2].toLowerCase()) + 1;
    if (m) push(Number(match[3]), m, Number(match[1]), match.index);
  }
  const monthFirst = /\b([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})\b/gi;
  while ((match = monthFirst.exec(text))) {
    const m = MONTHS.indexOf(match[1].toLowerCase()) + 1;
    if (m) push(Number(match[3]), m, Number(match[2]), match.index);
  }
  return found;
}

const EXPIRY_WORDS =
  /expir|valid\s*(?:until|to|till)|until|\b4b\b|renew|due|expiry|end date/i;

/**
 * The most likely expiry date in OCR text: a date introduced by an expiry
 * word wins, otherwise the latest date that is not long past.
 * @param {string} text OCR output.
 * @return {{date: string, confidence: string}|null} YYYY-MM-DD and how sure.
 */
function findExpiryDate(text) {
  const twoYearsAgo = Date.now() - 2 * 365 * 24 * 60 * 60 * 1000;
  const fifteenYears = Date.now() + 15 * 365 * 24 * 60 * 60 * 1000;
  const candidates = datesIn(text)
      .filter((c) => c.date.getTime() > twoYearsAgo &&
        c.date.getTime() < fifteenYears)
      .map((c) => {
        const before = text.slice(Math.max(0, c.index - 40), c.index);
        return {...c, keyword: EXPIRY_WORDS.test(before)};
      });
  if (!candidates.length) return null;
  candidates.sort((a, b) =>
    (b.keyword - a.keyword) || (b.date - a.date));
  const best = candidates[0];
  return {
    date: best.date.toISOString().slice(0, 10),
    confidence: best.keyword ? "labelled" : "latest",
  };
}

/**
 * Full text of an uploaded image or PDF via Cloud Vision.
 * @param {string} gcsUri gs:// path of the file.
 * @param {string} contentType MIME type.
 * @return {Promise<string>} Text found.
 */
async function readDocumentText(gcsUri, contentType) {
  const vision = require("@google-cloud/vision");
  const client = new vision.ImageAnnotatorClient();
  if (contentType === "application/pdf") {
    const [result] = await client.batchAnnotateFiles({
      requests: [{
        inputConfig: {gcsSource: {uri: gcsUri}, mimeType: contentType},
        features: [{type: "DOCUMENT_TEXT_DETECTION"}],
        pages: [1, 2],
      }],
    });
    const responses = (result.responses[0] || {}).responses || [];
    return responses
        .map((r) => (r.fullTextAnnotation || {}).text || "")
        .join("\n");
  }
  const [result] = await client.documentTextDetection(gcsUri);
  return (result.fullTextAnnotation || {}).text || "";
}

exports.detectDocumentExpiry = functions
    .runWith({memory: "512MB", timeoutSeconds: 120})
    .storage.object().onFinalize(async (object) => {
      const name = object.name || "";
      const match = name.match(
          /^drivers\/([^/]+)\/(?:(admin|pending)\/)?([^/]+)$/);
      if (!match) return null;
      const [, driverId, folder, file] = match;
      const key = expiryKeyForFile(file);
      if (!key) return null;

      const contentType = object.contentType || "";
      if (!contentType.startsWith("image/") &&
          contentType !== "application/pdf") {
        return null;
      }

      let text = "";
      try {
        text = await readDocumentText(`gs://${object.bucket}/${name}`,
            contentType);
      } catch (error) {
        console.error("Vision could not read", name, error.message);
        return null;
      }

      const found = findExpiryDate(text);
      const driverRef = db.collection("drivers").doc(driverId);
      const patch = {
        documentExpiryDetected: {
          [key]: {
            date: found ? found.date : null,
            confidence: found ? found.confidence : "none",
            source: name,
            pending: folder === "pending",
            detectedAt: admin.firestore.FieldValue.serverTimestamp(),
          },
        },
      };

      // Fill an empty expiry straight away; never overwrite one an admin
      // set, and never apply dates from replacement requests still
      // awaiting approval.
      if (found && folder !== "pending") {
        const snap = await driverRef.get();
        const current = snap.exists ?
          (snap.data().documentExpiry || {})[key] : null;
        if (!current) patch.documentExpiry = {[key]: found.date};
      }

      await driverRef.set(patch, {merge: true});
      console.log("Expiry detected for", driverId, key,
          found ? found.date : "none");
      return null;
    });

/* ======================================
   FLEETS AND PHONE BOOKINGS (fleet.js)
====================================== */
Object.assign(exports, fleetBilling.functions);
Object.assign(exports, paymentAlerts.functions);
Object.assign(exports, privacy.functions);
Object.assign(exports, phoneOwners.functions);
// TakeARoute's fee on each completed app or national desk job.
Object.assign(exports, require("./platformFee")({
  functions, db, stripe, STRIPE_SECRETS, sendPush, loadAppConfig, toMillis,
}).functions);
// The driver membership switched on or off for everyone.
const membershipSwitch = require("./membershipSwitch")({
  functions, db, sendPush,
});
Object.assign(exports, membershipSwitch.functions);
// Super admins add and remove admins from the dashboard.
Object.assign(exports, twoStepFunctions({functions, admin, db}).functions);
Object.assign(exports, require("./adminUsers")({functions, admin, db})
    .functions);
// A phone customer's number, kept off the ride (customerContact.js).
const customerContacts = require("./customerContact")({functions, db});
Object.assign(exports, customerContacts.functions);
// The passenger's view of their driver, on the ride (driverCard.js).
Object.assign(exports, require("./driverCard")({functions, db}).functions);
// The server checks a driver tapping Arrived was really at the pickup.
Object.assign(exports, require("./arrivalCheck")({
  functions, db, loadAppConfig, distanceKm, sendPush,
}).functions);
Object.assign(exports, require("./driverPenalty")({
  functions, db, sendPush, loadAppConfig, distanceKm,
}).functions);
// Passenger tips after a trip.
Object.assign(exports, require("./tips")({
  functions, db, stripe, STRIPE_SECRETS, sendPush, loadAppConfig, toMillis,
  rideCurrency, emailMoney,
}).functions);
// Follow-on jobs; used by offerRideToDrivers, notifyRideUpdates and fleet.
const followOn = require("./followOn")({
  functions, db, sendPush, loadAppConfig, distanceKm, canServe, wantsJobType,
  hasExpiredDocument, membershipSuspended, positionStale, toMillis,
  emailMoney, belowMinFare,
});
Object.assign(exports, followOn.functions);
// BID JOBs; used by offerRideToDrivers, reofferWhenPreferenceDropped, fleet.
const bidJobs = require("./bidJobs")({
  functions, db, loadAppConfig, toMillis, appDriverPool, offerRideToDrivers,
  sweepSequential: (...a) => appOffers.sweep(...a),
});
Object.assign(exports, bidJobs.functions);
// App jobs one driver at a time; used by offerRideToDrivers,
// reofferWhenPreferenceDropped and openBidJobs.
const appOffers = require("./appOffers")({
  functions, db, loadAppConfig, toMillis, appDriverPool, poolNote, sendPush,
  followOn, bidJobs, ringAll: offerRideToDrivers, emailMoney, rideCurrency,
  bookedNote: (ride) => bookLater.driverNote(ride),
});
Object.assign(exports, appOffers.functions);
// Passengers booking a ride for later in the app; used by
// notifyDriversOfNewRide, notifyRideUpdates, expireSearchingRides,
// offerRideToDrivers and fleet.js dispatchScheduledRides.
const bookLater = require("./bookLater")({
  functions, db, loadAppConfig, toMillis, sendPush, STRIPE_SECRETS,
  checkNewRide, refuseNewRide, holdAtBooking, offerRideToDrivers,
});
Object.assign(exports, bookLater.functions);
Object.assign(exports, require("./fleet")({
  functions, admin, db, sendPush, loadAppConfig, distanceKm, canServe,
  wantsJobType, belowMinFare, followOn, bidJobs,
  hasExpiredDocument, toE164, toMillis, addOneMonth,
  TWILIO_SECRETS, twilioConfig, bridgeCall, phoneFor,
  STRIPE_SECRETS, fleetBilling, shared: fleetShared, stripe, privacy,
  membershipSuspended, positionStale, settleDriverEndedEarly,
  membershipPhoneHash, phoneOwners, poolNote, bookLater,
  // Declared further down; only called once everything has loaded.
  forgetReferrals: (uid) => referrals.forgetAccount(uid),
}));
// The passenger changing the destination mid-trip, and extended trips;
// used by chargeOnRideCompletion, cancelRidePayment and the driver
// position trigger. Prices with fleet.js's Routes and fare sums (shared).
const destinationChange = require("./destinationChange")({
  functions, db, stripe, STRIPE_SECRETS, sendPush, loadAppConfig, toMillis,
  distanceKm, rideCurrency, emailMoney, shared: fleetShared, paymentAlerts,
});
Object.assign(exports, destinationChange.functions, {
  requestDestinationChange: destinationChange.requestDestinationChange,
  answerDestinationChange: destinationChange.answerDestinationChange,
});
// The extra miles of an extended trip, once the passenger (or the office)
// approves them; swept by expireSearchingRides.
const extendedTrips = require("./extendedTrips")({
  functions, db, stripe, STRIPE_SECRETS, sendPush, toMillis, rideCurrency,
  emailMoney, paymentAlerts,
});
Object.assign(exports, extendedTrips.functions);
// The route the driver actually drove on each job, kept for disputes;
// used by the driver position trigger (createWalletOnOnboardingComplete).
const routeTrail = require("./routeTrail")({db, toMillis});
// A cash trip paid by card instead, by the passenger in the app or through
// a link the driver shows and texts; stripeWebhook passes its events on.
const cardSwitch = require("./cardSwitch")({
  functions, db, stripe, STRIPE_SECRETS, TWILIO_SECRETS, sendPush,
  loadAppConfig, toMillis, rideCurrency, emailMoney, computeWaitingCharge,
  ensureStripeCustomer, phoneFor, toE164, shared: fleetShared,
  paymentAlerts,
});
Object.assign(exports, cardSwitch.functions);
// Invite a friend: codes, the reward after a first paid trip, and ride
// credit, which chargeOnRideCompletion takes off the card. Off by default.
const referrals = require("./referrals")({
  functions, admin, db, stripe, STRIPE_SECRETS, loadAppConfig, toE164,
  sendPush, emailMoney, rideCurrency, assertAdmin,
});
Object.assign(exports, referrals.functions);
