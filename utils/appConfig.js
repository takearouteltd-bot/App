// utils/appConfig.js
// Live operational settings, edited from the admin dashboard (Settings page)
// and stored in Firestore at config/app.
//
// Every value falls back to the number the app used before this file existed,
// so a missing document, a bad value, or a denied read never changes behaviour.
// Keep these in step with CONFIG_DEFAULTS in the dashboard's OperationsSettings.jsx.
import { useEffect, useState } from "react";
import { doc, onSnapshot } from "firebase/firestore";
import { db } from "../config/firebase";

export const DEFAULT_APP_CONFIG = {
  currency: "GBP",
  // First-mile pricing per job category (utils/fares.js): the price of the
  // first mile, then the price of each mile after it. Time, stops and the
  // minimum fare are optional extras, off at 0.
  fares: {
    normalFirstMile: 4.5,
    normalPerMile: 1.0,
    priorityFirstMile: 5.5,
    priorityPerMile: 1.2,
    urgentFirstMile: 6.5,
    urgentPerMile: 1.5,
    xlFirstMile: 6.5,
    xlPerMile: 1.5,
    executiveFirstMile: 9.0,
    executivePerMile: 2.0,
    // Same as Normal by default: a wheelchair user must not pay more for
    // the accessible car (Equality Act 2010 s.165, designated vehicles).
    wheelchairFirstMile: 4.5,
    wheelchairPerMile: 1.0,
    // Added for each stop between pickup and drop-off, per category. 0 =
    // a stop costs only its extra miles and minutes.
    normalPerStop: 0,
    priorityPerStop: 0,
    urgentPerStop: 0,
    xlPerStop: 0,
    executivePerStop: 0,
    wheelchairPerStop: 0,
    // Miles 2 to 10 each at their own price (normalMile2 ... normalMile10,
    // M&S Dec 2026). Blank (null) = the category's per-mile price, which is
    // also the price of every mile after the 10th. utils/fares.js.
    ...Object.fromEntries(
      ['normal', 'priority', 'urgent', 'xl', 'executive', 'wheelchair'].flatMap((k) =>
        [2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => [`${k}Mile${n}`, null])
      )
    ),
    ratePerMinute: 0,
    minimumFare: 0,
    // 1 = a passenger who ends the trip early pays the whole fare
    // (dashboard Settings > Fares; the server charges it).
    earlyEndFullFare: 0,
    vatPercent: 20,
  },
  waiting: {
    freeMinutes: 5,
    ratePerMinute: 0.25,
    maxCharge: 10,
  },
  dispatch: {
    searchRadiusKm: 50,
    requestTimeoutSeconds: 20,
    searchTimeoutMinutes: 15,
  },
  drivers: {
    // Most hours online in any 24 hours (0 = no limit), then the rest that
    // follows. Enforced on the server (enforceDriverHours).
    maxShiftHours: 12,
    restHours: 6,
    minimumPayout: 10,
    instantPayouts: 0,
  },
  subscription: {
    monthlyPrice: 99.99,
    // 0 means drivers are not offered the weekly plan (utils/membership.js).
    weeklyPrice: 25,
    graceDays: 3,
    // 0 = switched off for everyone: nothing to pay, no Membership tab
    // (utils/membership.js membershipSwitchedOff).
    enabled: 1,
  },
  // Busy-time pricing. 1 means normal fares; 1.5 means 50% more.
  surge: {
    multiplier: 1,
  },
  // Charged when a passenger cancels before pickup, more than freeMinutes
  // after a driver accepted. Once the driver has arrived, cancelling (or a
  // no-show after noShowWaitMinutes) costs arrivedFee instead. 0 means no
  // fee. Card rides only. See utils/cancellation.js.
  cancellation: {
    fee: 0,
    freeMinutes: 2,
    arrivedFee: 0,
    noShowWaitMinutes: 5,
    driverSharePercent: 100,
    // A driver cancelling a job they accepted. Mode 0 none, 1 money, 2 time
    // off the road. Radius in km from the pickup; 0 means every cancel.
    driverPenaltyMode: 0,
    driverPenaltyAmount: 0,
    driverPenaltyMinutes: 0,
    driverPenaltyRadiusKm: 0,
  },
  // Passengers may ask for a female driver. If none accepts within
  // waitSeconds they are offered any driver instead.
  femaleDriver: {
    enabled: 1,
    waitSeconds: 60,
  },
  // inDrive-style bidding (utils/bidding.js). 0 keeps fixed fares.
  bidding: {
    enabled: 0,
    minOfferPercent: 100,
    maxCounterPercent: 50,
    offerSeconds: 60,
  },
  // BID JOBs (functions/bidJobs.js): a job nobody is taking is opened to
  // drivers further out. The ride carries what the app needs (ride.bidJob).
  bidJobs: {
    enabled: 1,
    radiusKm: 8.05,
    afterSeconds: 60,
    allowCounter: 0,
    maxCounterPercent: 30,
  },
  // 1 lets passengers choose to pay the driver in cash.
  payments: {
    cashEnabled: 0,
  },
  // Passengers tip the driver after a trip (utils/tips.js). Three preset
  // amounts, the most they may type, and how many hours after the trip.
  tips: {
    enabled: 1,
    preset1: 1,
    preset2: 2,
    preset3: 5,
    maxAmount: 50,
    windowHours: 24,
  },
  // A passenger changing the destination mid-trip: how long the driver has
  // to accept (the server keeps the time, functions/destinationChange.js).
  destinationChange: {
    acceptSeconds: 20,
  },
  // 1: a trip completed well past the drop-off is priced for the extra
  // miles, which the passenger approves or disputes (functions/
  // extendedTrips.js); a card trip nobody answers is charged after
  // approveHours.
  extendedTrips: {
    enabled: 1,
    approveHours: 24,
  },
  // A cash trip paid by card instead (functions/cardSwitch.js): on or off,
  // minutes after the trip it is still offered, and 1 to allow it on taxi
  // firm jobs. The server checks all of it again.
  cardSwitch: {
    enabled: 1,
    windowMinutes: 30,
    fleetJobs: 0,
  },
  // Passengers book a ride for later (utils/bookLater.js, functions/
  // bookLater.js): on or off, the soonest (minutes) and furthest (days)
  // pickup, how many minutes before the pickup the search for a driver
  // starts, and how many rides may be booked ahead at once. The server
  // checks all of it again.
  bookLater: {
    enabled: 0,
    minMinutes: 30,
    maxDays: 7,
    leadMinutes: 20,
    maxOpen: 3,
  },
  // Return trips (utils/returnTrip.js, functions/returnTrip.js): on or off,
  // the way back as a percentage of the normal price, and what waiting at the
  // far end costs.
  returnTrips: {
    enabled: 0,
    pricePercent: 50,
    freeMinutes: 5,
    ratePerMinute: 0.25,
    maxCharge: 10,
  },
  // Invite a friend (functions/referrals.js, utils/referrals.js). Off until
  // the owners choose the amounts on the dashboard. Ride credit for the new
  // passenger and their friend after the new passenger's first card trip of
  // at least minTripFare; the server checks everything again.
  referrals: {
    enabled: 0,
    newRiderReward: 0,
    referrerReward: 0,
    monthlyCap: 5,
    minTripFare: 10,
    accountAgeDays: 30,
  },
  // The small message over every screen (components/ComingSoonPill.jsx),
  // written and switched on in the dashboard. Off when missing, so
  // signed-out screens (which can't read config) never show it.
  launch: {
    comingSoon: 0,
    message: "Launching soon",
  },
  // "A new version is ready" (components/UpdatePrompt.jsx) for apps older
  // than minVersion, while ask is 1 (dashboard Settings > App update).
  update: {
    ask: 0,
    minVersion: "",
  },
};

function mergeSection(defaults, incoming) {
  const merged = { ...defaults };
  if (!incoming || typeof incoming !== "object") return merged;
  Object.keys(defaults).forEach((key) => {
    const value = Number(incoming[key]);
    if (incoming[key] !== null && incoming[key] !== "" && Number.isFinite(value) && value >= 0) {
      merged[key] = value;
    }
  });
  return merged;
}

// The banner's words: one short line or two, "Launching soon" if not written.
function bannerText(value) {
  const words = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return words ? words.slice(0, 80) : DEFAULT_APP_CONFIG.launch.message;
}

// A version like "1.0.54", or "" when what was written isn't one.
function versionText(value) {
  const v = typeof value === "string" ? value.trim() : "";
  return /^\d+(\.\d+){0,3}$/.test(v) ? v : "";
}

// -1, 0 or 1 as version a is below, the same as or above version b.
export function compareVersions(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

// Whether this app (version mine) should be asked to update.
export function updateWanted(mine, config = currentConfig) {
  const min = config?.update?.minVersion;
  if (Number(config?.update?.ask) !== 1 || !min || !versionText(mine)) return false;
  return compareVersions(mine, min) < 0;
}

export function normaliseAppConfig(raw) {
  const data = raw || {};
  return {
    currency: typeof data.currency === "string" && data.currency ? data.currency.toUpperCase() : DEFAULT_APP_CONFIG.currency,
    fares: mergeSection(DEFAULT_APP_CONFIG.fares, data.fares),
    // TakeARoute's night and holiday prices and when they apply, as saved
    // (utils/areaPrices.js). None until set in the dashboard.
    nightFares: data.nightFares || {},
    holidayFares: data.holidayFares || {},
    tariffs: data.tariffs || {},
    waiting: mergeSection(DEFAULT_APP_CONFIG.waiting, data.waiting),
    dispatch: mergeSection(DEFAULT_APP_CONFIG.dispatch, data.dispatch),
    drivers: mergeSection(DEFAULT_APP_CONFIG.drivers, data.drivers),
    subscription: mergeSection(DEFAULT_APP_CONFIG.subscription, data.subscription),
    surge: mergeSection(DEFAULT_APP_CONFIG.surge, data.surge),
    cancellation: mergeSection(DEFAULT_APP_CONFIG.cancellation, data.cancellation),
    payments: mergeSection(DEFAULT_APP_CONFIG.payments, data.payments),
    femaleDriver: mergeSection(DEFAULT_APP_CONFIG.femaleDriver, data.femaleDriver),
    bidding: mergeSection(DEFAULT_APP_CONFIG.bidding, data.bidding),
    tips: mergeSection(DEFAULT_APP_CONFIG.tips, data.tips),
    bidJobs: mergeSection(DEFAULT_APP_CONFIG.bidJobs, data.bidJobs),
    destinationChange: mergeSection(DEFAULT_APP_CONFIG.destinationChange, data.destinationChange),
    extendedTrips: mergeSection(DEFAULT_APP_CONFIG.extendedTrips, data.extendedTrips),
    cardSwitch: mergeSection(DEFAULT_APP_CONFIG.cardSwitch, data.cardSwitch),
    bookLater: mergeSection(DEFAULT_APP_CONFIG.bookLater, data.bookLater),
    returnTrips: mergeSection(DEFAULT_APP_CONFIG.returnTrips, data.returnTrips),
    referrals: mergeSection(DEFAULT_APP_CONFIG.referrals, data.referrals),
    launch: {
      comingSoon: Number(data.launch?.comingSoon) === 1 ? 1 : 0,
      message: bannerText(data.launch?.message),
    },
    update: {
      ask: Number(data.update?.ask) === 1 ? 1 : 0,
      minVersion: versionText(data.update?.minVersion),
    },
  };
}

// The busy-time multiplier, never below normal fares.
export function surgeMultiplier(config = currentConfig) {
  const m = Number(config?.surge?.multiplier);
  return Number.isFinite(m) && m > 1 ? Math.round(m * 100) / 100 : 1;
}

export function femaleDriverEnabled(config = currentConfig) {
  return Number(config?.femaleDriver?.enabled) === 1;
}

export function comingSoonShown(config = currentConfig) {
  return Number(config?.launch?.comingSoon) === 1;
}

export function cashEnabled(config = currentConfig) {
  return Number(config?.payments?.cashEnabled) === 1;
}

/* ---------------- shared live copy ----------------
   One listener for the whole app. Screens either use the hook (re-renders on
   change) or the plain getters below (money(), currencySymbol()), which read
   the latest copy without needing a hook. */
let currentConfig = DEFAULT_APP_CONFIG;
const subscribers = new Set();
let stopListener = null;

function startListener() {
  if (stopListener) return;
  try {
    stopListener = onSnapshot(
      doc(db, "config", "app"),
      (snap) => {
        currentConfig = normaliseAppConfig(snap.exists() ? snap.data() : null);
        subscribers.forEach((fn) => fn(currentConfig));
      },
      () => {
        // Read denied (e.g. not signed in yet) or offline: keep whatever we
        // had, defaults at worst, and allow the next screen to try again.
        stopListener = null;
      }
    );
  } catch (error) {
    stopListener = null;
  }
}

// Call once at app start so prices show the right currency straight away.
export function startAppConfigSync() {
  startListener();
}

export function getAppConfig() {
  return currentConfig;
}

export function useAppConfig() {
  const [config, setConfig] = useState(currentConfig);

  useEffect(() => {
    startListener();
    subscribers.add(setConfig);
    setConfig(currentConfig);
    return () => subscribers.delete(setConfig);
  }, []);

  return config;
}

/* ---------------- money ---------------- */
const SYMBOLS = {
  GBP: "£",
  EUR: "€",
  USD: "$",
  CAD: "CA$",
  AUD: "A$",
  AED: "AED ",
  PKR: "Rs ",
  SAR: "SAR ",
};

// Symbol for a currency code. With no code, uses the live app currency.
export function currencySymbol(code) {
  const c = String(code || currentConfig.currency || "GBP").toUpperCase();
  return SYMBOLS[c] || `${c} `;
}

// money(12.5) -> "£12.50". Pass a code to format a stored ride in its own currency.
export function money(amount, code) {
  const n = Number(amount);
  return currencySymbol(code) + (Number.isFinite(n) ? n.toFixed(2) : "0.00");
}

/* ---------------- waiting charge ----------------
   Same maths as the chargeOnRideCompletion Cloud Function, so the figure the
   driver and passenger see is the one that gets charged. */
export function waitingCharge(waitedMs, policy) {
  const p = mergeSection(DEFAULT_APP_CONFIG.waiting, policy);
  const minutes = Math.max(0, waitedMs) / 60000;
  const chargeable = Math.max(0, Math.ceil(minutes - p.freeMinutes));
  const charge = Math.min(chargeable * p.ratePerMinute, p.maxCharge);
  return Math.round(charge * 100) / 100;
}
