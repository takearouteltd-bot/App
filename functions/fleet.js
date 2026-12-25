/* ======================================
   FLEETS AND PHONE BOOKINGS
   A fleet is a taxi firm that runs its own drivers on TakeARoute.

   - The TakeARoute admin creates a fleet and its owner login (createFleet).
   - Drivers join with the fleet's join code (requestFleetJoin) and the fleet
     approves them, or the fleet invites a driver by phone number and the
     driver accepts in the app. TakeARoute still checks every driver's
     documents as usual (drivers/{id}.approved).
   - A fleet driver is one of two kinds (drivers/{id}.fleetDriverType),
     chosen by the fleet when it approves or invites them; only a
     TakeARoute admin can change it afterwards (setFleetDriverType):
       "company"  drives the fleet's car, rented or on commission. Card
                  earnings go to the fleet's wallet (fleetWallets/{fleetId}),
                  not their own. The fleet can let them go. Members from
                  before the two kinds existed are "company".
       "self"     self-employed, own car. Takes the fleet's jobs but keeps
                  their own wallet. The fleet can suspend them but not
                  remove them; they leave themselves (leaveFleet) or an
                  admin takes them out.
     Who pays the membership goes by the fleet's plan, not the kind of
     driver (fleetCovers): on a flat monthly plan the fleet pays for all its
     drivers; on a per-driver plan each driver pays their own.
     Admins pay fleets by bank and record it (recordFleetPayout).
   - Fleet operators take phone bookings on the fleet dashboard
     (quoteFleetBooking, createFleetBooking). A phone job has no passenger
     account: rides/{id}.source "phone", riderId null, customer {name,
     phone}. It is paid in cash. It is sent to one chosen driver or to all
     the fleet's nearby online drivers, now or at a booked time.

   Phone jobs never use the "searching" status, so phones on builds before
   fleets never see them. Their states:
     scheduled    booked for later; dispatchScheduledRides sends it
                  dispatch.leadMinutes before pickupAt
     dispatching  offered to dispatch.driverId, or to the whole fleet when
                  that is null; a driver who declines is added to declinedBy.
                  dispatch.mode says how: "driver" (the operator chose),
                  "all" (whole fleet), "queue" (the zone queue, below) or
                  "office" (held: offered to nobody until the operator
                  sends it; dispatch.heldReason "manual" when the operator
                  booked it that way, to give it to a driver by hand)

   A job sent to one driver stays theirs alone. When that driver says no,
   does not answer within queueOfferSeconds, says they can't do a booked
   job, or gives it back after accepting, it is held for the office
   ("office", dispatch.heldReason "declined", "no_answer", "cannot_do" or
   "gave_back"), never passed to another driver by itself. A booked job
   with a driver chosen is "allocated": the driver sees
   it in the app from then on (fleetAllocations/{rideId}, without the
   customer's number) and is told when it is changed, moved or cancelled.
     accepted / arrived / ongoing / completed / cancelled   as app jobs

   Collections:
     fleets/{fleetId}                 name, joinCode, status, contact, price
     fleets/{fleetId}/customers/{e164}  phone booking history
     fleetManagers/{uid}              fleetId, role owner|operator, isActive
     fleetWallets/{fleetId}           availableBalance, totalEarned, ...
       /transactions/{id}             ride_earning, membership, payout
     fleetInvites/{e164}              a driver invited by phone number
     fleetQueues/{fleetId}            who is waiting in each zone, in order
     fleets/{fleetId}/calls/{id}      calls the office placed (fleetCall)
     fleets/{fleetId}/accounts/{id}   account clients: company, address,
                                      telephone, email (kept by staff)
     fleets/{fleetId}/driverAccounts/{driverId}  commissionPercent, owedPence
     fleets/{fleetId}/driverPayments/{id}  money recorded between fleet, driver
     fleets/{fleetId}/invoices/{id}   invoices the fleet sends its clients
     nationalBoard/{fleetId}          every online driver, for the national
                                      booking desk (isNationalDesk)

   Account jobs and driver balances: a phone job can be charged to an account
   client (collectBy "account"). The fleet bills the client and pays the driver
   itself; TakeARoute only keeps the record. When a fleet job finishes,
   settleFleetJob locks the driver's commission rate onto rides/{id}.settlement
   and moves the driver's balance (owedPence, what the fleet owes them; below
   zero, they owe the fleet):
     account job, app card fare, cancellation fee share
                    + amount less commission (the fleet holds the money)
     cash or their own card terminal
                    - commission (the driver already holds the money)
   Fleet jobs are phone jobs, and company drivers' app trips (tagFleetRides).
   A self-employed driver's app trips are their own and stay out.

   Zone queues: the owner draws zones (circles) in Settings. Free drivers
   inside a zone queue there in the order they arrived or became free
   (runFleetQueues keeps fleetQueues/{fleetId} up to date every minute). A
   job sent "by queue" rings the first driver in its pickup zone; a no, or no
   answer within queueOfferSeconds, sends that driver to the back and rings
   the next. When nobody in the zone is left it goes to the whole fleet.
   dispatch.nearest uses the same steps without zones: it rings the closest
   free driver, then the next closest, then the whole fleet.

   Answer time: every offer to one driver (by name, by queue, to the
   nearest) is timed by the server (timeFleetOffers, with runFleetQueues as
   the backstop), never by the phone. The time is the fleet's
   queueOfferSeconds, copied onto the job as dispatch.offerSeconds so the
   driver's app counts down the same; who let it run out is kept in
   dispatch.missed.
====================================== */

const {isDeepStrictEqual} = require("util");
const {feeBlocked} = require("./platformFee");
const {returnSettings, turnPoint, withReturn, endAddress, asPhone,
  SAME_PLACE_KM} = require("./returnTrip");
const {staffLogin} = require("./staffLogins");
const limits = require("./limits");
const {adminAllowed} = require("./twoStep");
const {passengerName} = require("./driverName");
/**
 * The id of a driver's car on the passengers' map (utils/sha256.js in the
 * app, firestore.rules nearbyCars).
 * @param {string} uid Driver.
 * @return {string} Upper-case hex.
 */
const nearbyCarId = (uid) => require("crypto").createHash("sha256")
    .update(`nearby:${uid}`).digest("hex").toUpperCase();
// Caller lookups one staff login may make in a day (audit 13 Dec 2026, M3).
const LOOKUPS_PER_DAY = 500;
const EMAILS_PER_FLEET_DAY = 100;
/* The app's Google Maps key (App/config/maps.js). It ships inside the app,
   so it is not a secret; Google restricts it to the Routes, Places and
   Geocoding services. */
const MAPS_KEY = "AIzaSyD2FkUIMuw3hkXi827QxnI8W1w2XX_KGd8";
// Tests point these at a fake.
const PLACES_API = process.env.PLACES_API_BASE ||
  "https://places.googleapis.com";
const ROUTES_API = process.env.ROUTES_API_BASE ||
  "https://routes.googleapis.com";

/* Job categories -> the prefix their prices are saved under in config/app
   fares, as App/utils/fares.js PRICE_KEY. Plus and Eco are no longer booked
   but are still accepted (older apps) and priced as Normal. */
const RIDE_TYPES = {
  RouteMini: "normal",
  RoutePriority: "priority",
  RouteUrgent: "urgent",
  RouteXL: "xl",
  RouteExecutive: "executive",
  RouteWheelchair: "wheelchair",
  RoutePlus: "normal",
  RouteEco: "normal",
};
/* What can be booked now, in the order the apps show them. */
const BOOKABLE_TYPES = ["RouteMini", "RoutePriority", "RouteUrgent",
  "RouteXL", "RouteExecutive", "RouteWheelchair"];

/* Fare defaults, as App/utils/appConfig.js DEFAULT_APP_CONFIG.fares. */
const FARE_DEFAULTS = {
  normalFirstMile: 4.5, normalPerMile: 1.0,
  priorityFirstMile: 5.5, priorityPerMile: 1.2,
  urgentFirstMile: 6.5, urgentPerMile: 1.5,
  xlFirstMile: 6.5, xlPerMile: 1.5,
  executiveFirstMile: 9.0, executivePerMile: 2.0,
  // As Normal: wheelchair users must not pay more (Equality Act 2010 s.165).
  wheelchairFirstMile: 4.5, wheelchairPerMile: 1.0,
  // Charged for each stop between pickup and drop-off. 0 = a stop costs
  // only its extra miles and minutes.
  normalPerStop: 0, priorityPerStop: 0, urgentPerStop: 0, xlPerStop: 0,
  executivePerStop: 0, wheelchairPerStop: 0,
  ratePerMinute: 0, minimumFare: 0, vatPercent: 20,
  // Miles 2 to 10 each have their own price (normalMile2 ... normalMile10,
  // M&S, Dec 2026); a mile left blank costs the class's PerMile, which is
  // also the price of every mile after the 10th. Not here, so blank stays
  // blank: see mileRatesOf.
};

const JOIN_CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const DEFAULT_LEAD_MINUTES = 20;
const MAX_LEAD_MINUTES = 180;
const MAX_ZONES = 30;
const DEFAULT_QUEUE_OFFER_SECONDS = 45;
// An unanswered whole-fleet offer rings again every 2 minutes, 3 times.
const RE_RING_MS = 2 * 60 * 1000;
const MAX_RE_RINGS = 3;
// A job nobody has taken after this long is flagged to the office.
const JOB_UNANSWERED_MS = 15 * 60 * 1000;
/* A driver whose phone has not reported a position for this long is left
   out of the queues (app closed, no signal). */
const QUEUE_STALE_MS = 5 * 60 * 1000;
/* Most calls one fleet's office can place in a day, so a mistake or a
   misused login cannot run up the Twilio bill. */
const MAX_FLEET_CALLS_PER_DAY = 300;
const EMAIL_SECRETS = ["RESEND_API_KEY"];
const MAX_INVOICE_LINES = 200;
/* The national booking desk (fleets/{id}.nationalDesk, set by a TakeARoute
   admin only): TakeARoute's own call centre on one national number. Its jobs
   always go out to the whole network, and every job it books carries this
   name as its fleetName, which every driver app already shows on the offer,
   the push and the job (so no app update is needed to see where it came
   from), with bookedVia "national" for anything that wants to tell. */
const NATIONAL_DESK_NAME = "National booking centre";
/* The desk's board of online drivers (nationalBoard/{fleetId}) holds at most
   this many, so the document stays well under Firestore's 1 MB. */
const MAX_BOARD_DRIVERS = 2500;

module.exports = (deps) => {
  const {functions, admin, db, sendPush, loadAppConfig, distanceKm, canServe,
    wantsJobType,
    hasExpiredDocument, toE164, toMillis, addOneMonth,
    TWILIO_SECRETS, twilioConfig, bridgeCall, phoneFor, STRIPE_SECRETS,
    fleetBilling, privacy, membershipSuspended, positionStale,
    followOn, bidJobs, phoneOwners} = deps;
  // A driver's lowest fare (drivers.minJobFare; index.js).
  const belowMinFare = deps.belowMinFare || (() => false);
  const paymentAlerts = require("./paymentAlerts")({functions, db});
  // The customer's number lives in rideContacts, not on the ride
  // (customerContact.js).
  const contactsLib = require("./customerContact")({functions, db});
  const {rideCustomer} = require("./customerContact");
  const {HttpsError} = functions.https;

  /**
   * Refuses to ring a driver now who would not hear it: offline, or their
   * app has not sent its position for 15 minutes (closed, asleep or no
   * signal). INSTAXI, 23 Dec 2026: a job sent by name to a driver whose
   * app was closed went unanswered while the dashboard showed them free.
   * @param {Object} drv Driver data.
   */
  function assertReachable(drv) {
    const who = [drv.firstName, drv.lastName].filter(Boolean).join(" ") ||
      drv.name || "That driver";
    if (!["online", "on_ride"].includes(drv.status)) {
      throw new HttpsError("failed-precondition",
          `${who} is offline. Ask them to go online in the app, or send ` +
          "the job to another driver or the whole fleet.");
    }
    if (positionStale(drv)) {
      throw new HttpsError("failed-precondition",
          `${who}'s app has not sent their position for over 15 minutes ` +
          "(it may be closed or have no signal). Ask them to open " +
          "TakeARoute, or send the job to another driver.");
    }
  }

  /**
   * A dashboard call that logs why it said no, so a refused booking can be
   * looked up afterwards (INSTAXI, 23 Dec 2026: the reason was only in a
   * toast). Logs the reason and the choices made, never the customer's
   * number or addresses.
   * @param {Function} handler (data, context) => result.
   * @param {string} name The function's name, for the log.
   * @return {Object} The callable.
   */
  function loggedCall(handler, name) {
    return functions.https.onCall(async (data, context) => {
      try {
        return await handler(data, context);
      } catch (e) {
        if (e instanceof HttpsError) {
          const d = data || {};
          console.warn(`${name} refused: ${e.message}`, JSON.stringify({
            code: e.code,
            uid: context && context.auth ? context.auth.uid : null,
            rideId: typeof d.rideId === "string" ? d.rideId : null,
            rideType: typeof d.rideType === "string" ? d.rideType : null,
            driverChosen: Boolean(d.driverId),
            dispatchMode: typeof d.dispatchMode === "string" ?
              d.dispatchMode : null,
            agreedPrice: d.agreedPrice === undefined ? null : d.agreedPrice,
            returnTrip: Boolean(d.returnTrip),
            booked: Boolean(d.pickupAt),
            collectBy: typeof d.collectBy === "string" ? d.collectBy : null,
          }));
        }
        throw e;
      }
    });
  }
  // From the modular entry point: the functions emulator's stand-in for
  // admin.firestore does not carry FieldValue or Timestamp.
  const {FieldValue, Timestamp} = require("firebase-admin/firestore");
  const {invoiceEmail, balanceEmail} = require("./fleetInvoiceEmail");
  const {waitThen} = require("./offerTimer");
  const tariffs = require("./fleetTariffs");
  const repeats = require("./repeatJobs");
  const out = {};

  /* ------------------------------ helpers ---------------------------- */

  /**
   * Throws unless the caller is an active TakeARoute admin.
   * @param {Object} context Callable context.
   * @return {Promise<void>}
   */
  async function assertAdmin(context) {
    if (!context.auth) throw new HttpsError("unauthenticated", "Sign in.");
    if (!(await adminAllowed(db, context, HttpsError))) {
      throw new HttpsError("permission-denied", "Admins only.");
    }
  }

  /**
   * The caller's fleet manager record, or throws.
   * @param {Object} context Callable context.
   * @param {boolean} ownerOnly Only the fleet's owner may do this.
   * @return {Promise<Object>} {uid, fleetId, fleet, manager}
   */
  async function assertFleetManager(context, ownerOnly) {
    if (!context.auth) throw new HttpsError("unauthenticated", "Sign in.");
    const uid = context.auth.uid;
    const snap = await db.collection("fleetManagers").doc(uid).get();
    const manager = snap.exists ? snap.data() : null;
    if (!manager || manager.isActive !== true || !manager.fleetId) {
      throw new HttpsError("permission-denied", "Fleet staff only.");
    }
    if (ownerOnly && manager.role !== "owner") {
      throw new HttpsError("permission-denied",
          "Only the fleet owner can do this.");
    }
    const fleetSnap = await db.collection("fleets").doc(manager.fleetId).get();
    if (!fleetSnap.exists) {
      throw new HttpsError("not-found", "This fleet no longer exists.");
    }
    const fleet = fleetSnap.data();
    if (fleet.status === "suspended") {
      throw new HttpsError("failed-precondition",
          "This fleet is paused. Please contact TakeARoute.");
    }
    return {uid, fleetId: manager.fleetId, fleet, manager};
  }

  /**
   * Trimmed string, or "" for anything else, cut to max characters.
   * @param {*} v Value.
   * @param {number} max Longest allowed.
   * @return {string} Clean text.
   */
  function text(v, max) {
    return typeof v === "string" ? v.trim().slice(0, max || 200) : "";
  }

  /**
   * A point from the dashboard: {latitude, longitude, address}, or null.
   * @param {*} p Raw point.
   * @return {?Object} Clean point.
   */
  function point(p) {
    if (!p) return null;
    const lat = Number(p.latitude);
    const lng = Number(p.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) ||
        Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return null;
    }
    return {latitude: lat, longitude: lng,
      address: text(p.address, 300) || "Pinned location"};
  }

  /**
   * A fresh join code nobody else uses.
   * @return {Promise<string>} Six characters, no lookalikes (0/O, 1/I/L).
   */
  async function newJoinCode() {
    for (let attempt = 0; attempt < 10; attempt++) {
      let code = "";
      for (let i = 0; i < 6; i++) {
        code += JOIN_CODE_CHARS[Math.floor(Math.random() *
          JOIN_CODE_CHARS.length)];
      }
      const clash = await db.collection("fleets")
          .where("joinCode", "==", code).limit(1).get();
      if (clash.empty) return code;
    }
    throw new HttpsError("internal", "Could not make a join code.");
  }

  /**
   * Driving distance (km) and time (min) from Google's Routes API.
   * @param {Object} origin Pickup point.
   * @param {Object} destination Drop-off point.
   * @param {Array} stops Points in between, in order.
   * @return {Promise<Object>} {distanceKm, durationMinutes}
   */
  async function routeFor(origin, destination, stops) {
    const wp = (p) => ({location: {latLng: {
      latitude: p.latitude, longitude: p.longitude}}});
    const res = await fetch(
        `${ROUTES_API}/directions/v2:computeRoutes`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Goog-Api-Key": MAPS_KEY,
            "X-Goog-FieldMask": "routes.distanceMeters,routes.duration",
          },
          body: JSON.stringify({
            origin: wp(origin),
            destination: wp(destination),
            intermediates: (stops || []).map(wp),
            travelMode: "DRIVE",
            routingPreference: "TRAFFIC_UNAWARE",
            units: "METRIC",
          }),
        });
    const data = await res.json().catch(() => ({}));
    const route = data && data.routes && data.routes[0];
    if (!route) {
      throw new HttpsError("failed-precondition",
          "Google could not find a driving route between those places.");
    }
    return {
      distanceKm: (Number(route.distanceMeters) || 0) / 1000,
      durationMinutes:
        (Number(String(route.duration || "0").replace("s", "")) || 0) / 60,
      // How many stops the route goes through: each is charged
      // (fareFor, the category's per-stop price).
      stops: (stops || []).length,
    };
  }

  /**
   * The prices of miles 2 to 10 for a class: its own price where one is
   * set, else its per-mile price. Same as App/utils/fares.js mileRatesOf.
   * @param {Object} fares config/app fares (or a fleet's).
   * @param {string} key Price prefix ("normal").
   * @param {number} perMile The class's per-mile price.
   * @return {Array<number>} Nine prices, mile 2 first.
   */
  function mileRatesOf(fares, key, perMile) {
    const out = [];
    for (let n = 2; n <= 10; n++) {
      const raw = fares ? fares[`${key}Mile${n}`] : undefined;
      const v = raw === null || raw === undefined || raw === "" ? NaN :
        Number(raw);
      out.push(Number.isFinite(v) && v >= 0 ? v : perMile);
    }
    return out;
  }

  /**
   * The miles after the first, each at its own price, part miles by the
   * tenth: 3.2 mi = mile 2 + mile 3 + 0.2 of mile 4.
   * @param {number} miles Trip miles, to a tenth.
   * @param {Array<number>} rates Miles 2 to 10.
   * @param {number} after Each mile after the 10th.
   * @return {number} Distance fare.
   */
  function milesFare(miles, rates, after) {
    let sum = 0;
    for (let n = 2; n <= 10; n++) {
      sum += rates[n - 2] * Math.min(1, Math.max(0, miles - (n - 1)));
    }
    return sum + Math.max(0, miles - 10) * after;
  }

  /**
   * The fare for a route, worked out exactly as the passenger app does
   * (App/utils/fares.js priceTrip), without a promo. First-mile pricing:
   * the category's first-mile price, then its per-mile price for every
   * tenth of a mile after the first. baseFare holds the first mile and
   * distanceFare the rest, so receipts keep adding up. Each stop on the
   * route adds the category's per-stop price, after the busy-time
   * multiplier and before the minimum fare (as priceTrip).
   * @param {Object} raw config/app document data.
   * @param {Object} route {distanceKm, durationMinutes, stops}
   * @param {string} rideType Vehicle class id.
   * @param {Object=} opts {legacy: true} prices every mile after the first
   *   at PerMile, as app builds from before mile prices do.
   * @return {Object} The ride's fare object.
   */
  function fareFor(raw, route, rideType, opts) {
    const f = Object.assign({}, FARE_DEFAULTS);
    Object.keys(FARE_DEFAULTS).forEach((k) => {
      const v = raw && raw.fares ? Number(raw.fares[k]) : NaN;
      if (Number.isFinite(v) && v >= 0) f[k] = v;
    });
    const legacy = Boolean(opts && opts.legacy);
    const surgeRaw = raw && raw.surge ? Number(raw.surge.multiplier) : 1;
    const surge = Number.isFinite(surgeRaw) && surgeRaw >= 1 ? surgeRaw : 1;
    const key = RIDE_TYPES[rideType] || "normal";
    const firstMile = f[key + "FirstMile"];
    const perMile = f[key + "PerMile"];
    // Charged to the tenth of a mile, as shown: 2.45 mi is 2.5.
    const miles = Math.round(route.distanceKm * 0.621371 * 10) / 10;
    // Each mile at its own price, part miles by the tenth. App builds from
    // before mile prices (1.0.46 and older) charge PerMile for every mile:
    // checkAppFare checks their bookings with opts.legacy.
    const rates = legacy ? null : mileRatesOf(raw && raw.fares, key, perMile);
    const distanceFare = rates ? milesFare(miles, rates, perMile) :
      Math.max(0, miles - 1) * perMile;
    const timeFare = route.durationMinutes * f.ratePerMinute;
    const perStop = f[key + "PerStop"] || 0;
    const stops = Math.max(0, Math.floor(Number(route.stops) || 0));
    const stopCharge = stops * perStop;
    const subtotal = (firstMile + distanceFare + timeFare) * surge +
      stopCharge;
    const beforeVat = Math.max(subtotal, f.minimumFare);
    const vat = beforeVat * f.vatPercent / 100;
    const r2 = (n) => Number(n.toFixed(2));
    return {
      currency: (raw && raw.currency ? String(raw.currency) : "GBP")
          .toUpperCase(),
      vatPercent: f.vatPercent,
      discountAmount: 0,
      pricing: "first_mile",
      firstMile: r2(firstMile),
      perMile: r2(perMile),
      mileRates: rates ? rates.map(r2) : null,
      baseFare: r2(firstMile),
      distanceFare: r2(distanceFare),
      timeFare: r2(timeFare),
      stops,
      perStop: r2(perStop),
      stopCharge: r2(stopCharge),
      surgeMultiplier: surge,
      rideMultiplier: 1,
      vat: r2(vat),
      total: r2(beforeVat + vat),
      distanceInMiles: miles,
      subtotal: r2(beforeVat),
    };
  }

  /**
   * The fare for a return trip (returnTrip.js): the way there with its
   * stops, the turn being one of them, and the way back at its percentage.
   * @param {Object} raw config/app document data.
   * @param {Object} there Route to the turn, stops not counting the turn.
   * @param {Object} back Route home.
   * @param {string} rideType Vehicle class id.
   * @return {Object} The ride's fare object.
   */
  function returnFareFor(raw, there, back, rideType) {
    return withReturn(
        fareFor(raw, Object.assign({}, there, {stops: there.stops + 1}),
            rideType),
        fareFor(raw, Object.assign({}, back, {stops: 0}), rideType),
        returnSettings(raw).pricePercent);
  }

  /**
   * The route and prices of a phone booking, one way or out and back.
   * @param {Object} pickup Point.
   * @param {Object} to Where they are going.
   * @param {Array} stops Points on the way there.
   * @param {boolean} isReturn Out and back.
   * @return {Promise<Object>} {route: {distanceKm, durationMinutes},
   *     fareOn(raw, rideType)}
   */
  async function phoneRoute(pickup, to, stops, isReturn) {
    if (!isReturn) {
      const route = await routeFor(pickup, to, stops);
      return {route, fareOn: (raw, type) => fareFor(raw, route, type)};
    }
    if (distanceKm(pickup, to) <= SAME_PLACE_KM) {
      throw new HttpsError("invalid-argument", "For a return trip, enter " +
        "the place they are going to, not the way home.");
    }
    const [there, back] = await Promise.all([
      routeFor(pickup, to, stops), routeFor(to, pickup, [])]);
    return {route: {distanceKm: there.distanceKm + back.distanceKm,
      durationMinutes: there.durationMinutes + back.durationMinutes},
    fareOn: (raw, type) => returnFareFor(raw, there, back, type)};
  }

  /**
   * Refuses a new phone return trip while they are switched off
   * (config/app returnTrips.enabled, the same switch as the app's).
   * @param {Object} raw config/app document data.
   */
  function assertReturnsOn(raw) {
    if (returnSettings(raw).enabled !== 1) {
      throw new HttpsError("failed-precondition",
          "Return trips are switched off. Book it one way, or ask " +
          "TakeARoute to switch them on.");
    }
  }

  /**
   * A fare object for a price the operator agreed on the phone. VAT is
   * taken as included, so the breakdown still adds up.
   * @param {Object} base The worked-out fare.
   * @param {number} total Agreed price including VAT.
   * @return {Object} Fare object.
   */
  function fareAtAgreedPrice(base, total) {
    const r2 = (n) => Number(n.toFixed(2));
    const beforeVat = total / (1 + base.vatPercent / 100);
    return Object.assign({}, base, {
      vat: r2(total - beforeVat),
      subtotal: r2(beforeVat),
      total: r2(total),
      agreedPrice: true,
      quotedTotal: base.total,
    });
  }

  /* A FLEET'S OWN PRICES (M&S, Dec 2026: "we need a fare setting for every
     fleet in admin"). An admin can give a fleet its own prices
     (fleets/{id}.ownFares true, fleets/{id}.fares: the same price fields
     as config/app fares, every class, mile 1 to 10 and after). They price
     that fleet's phone bookings: the booking form, the phone bot, the
     booking link and changes to those jobs. They also price app bookings,
     and the national desk's, picked up in the area an admin drew for the
     fleet (M&S, 24 Dec 2026; "PRICES BY AREA" below). Everything else uses
     TakeARoute's prices (config/app). */
  const FLEET_PRICE_FIELD = new RegExp(
      "^(normal|priority|urgent|xl|executive|wheelchair)" +
      "(FirstMile|PerMile|PerStop|Mile([2-9]|10))$|^minimumFare$");

  /**
   * config/app with a fleet's own prices in place of TakeARoute's, when it
   * has them.
   * @param {Object} raw config/app data.
   * @param {Object} fleet Fleet data.
   * @param {string=} list "day" (default), "night" or "holiday"
   *   (fleetTariffs.js): night and holiday prices fall back, field by
   *   field, to the Day prices.
   * @return {Object} Raw config for fareFor.
   */
  function withFleetPrices(raw, fleet, list) {
    if (!fleet || fleet.ownFares !== true || !fleet.fares ||
        typeof fleet.fares !== "object") {
      return raw;
    }
    const own = tariffs.listPrices(fleet, list || "day");
    const fares = Object.assign({}, (raw && raw.fares) || {});
    Object.keys(own).forEach((k) => {
      if (FLEET_PRICE_FIELD.test(k)) fares[k] = own[k];
    });
    // A blank mile on the fleet's list costs the fleet's per-mile price,
    // never TakeARoute's price for that mile.
    Object.keys(fares).forEach((k) => {
      if (/Mile([2-9]|10)$/.test(k) && !(k in own)) delete fares[k];
    });
    return Object.assign({}, raw, {fares});
  }

  /* England and Wales bank holidays (gov.uk), kept in
     config/bankHolidays and fetched again after a week. */
  let bankCache = null;
  const BANK_KEEP_MS = 7 * 24 * 3600 * 1000;

  /**
   * UK bank holiday dates, for holiday and night prices.
   * @return {Promise<Set<string>>} "YYYY-MM-DD" dates.
   */
  async function bankHolidays() {
    if (bankCache && Date.now() - bankCache.at < 3600 * 1000) {
      return bankCache.dates;
    }
    const ref = db.collection("config").doc("bankHolidays");
    const snap = await ref.get().catch(() => null);
    const kept = snap && snap.exists ? snap.data() : null;
    let dates = kept && Array.isArray(kept.dates) ? kept.dates : null;
    const fetched = kept ? toMillis(kept.fetchedAt) || 0 : 0;
    if (!dates || Date.now() - fetched > BANK_KEEP_MS) {
      try {
        const res = await fetch("https://www.gov.uk/bank-holidays.json");
        const body = await res.json();
        const events = body && body["england-and-wales"] &&
          body["england-and-wales"].events;
        const fresh = Array.isArray(events) ?
          events.map((e) => String(e.date)).filter((x) =>
            /^\d{4}-\d{2}-\d{2}$/.test(x)) : [];
        if (fresh.length) {
          dates = fresh;
          await ref.set({dates, fetchedAt: FieldValue.serverTimestamp(),
            source: "https://www.gov.uk/bank-holidays.json"}).catch(() => null);
        }
      } catch (error) {
        console.warn("Bank holidays: gov.uk not reached:", error.message);
      }
    }
    const set = new Set(dates && dates.length ? dates :
      tariffs.BANK_HOLIDAYS_FALLBACK);
    bankCache = {at: Date.now(), dates: set};
    return set;
  }

  /* PRICES BY AREA (M&S, 24 Dec 2026: "Admin draws area"; fleets "set what
     they want but we should be able to view from admin what they are
     charging ... enable or disable their prices or reset to national").
     config/pricing holds the areas whose prices are in use, with those
     prices, and the bank holidays: the passenger app reads it to show the
     price, and the booking check reads the same document, so the two agree.
     Kept by the server only: rebuilt when a fleet's prices, area or status
     change, and once a day for the bank holidays. */
  const pricingRef = () => db.collection("config").doc("pricing");

  /**
   * The areas in use, as the app sees them.
   * @return {Promise<Array<Object>>} fleetTariffs.publicArea entries.
   */
  async function priceAreas() {
    const snap = await pricingRef().get();
    const areas = snap.exists ? snap.data().areas : null;
    return Array.isArray(areas) ? areas : [];
  }

  /**
   * Writes config/pricing again from the fleets, if anything differs.
   * @return {Promise<void>}
   */
  async function rebuildPricing() {
    const dates = [...await bankHolidays()].sort();
    await db.runTransaction(async (tx) => {
      const kept = await tx.get(pricingRef());
      const fleets = await tx.get(db.collection("fleets")
          .where("priceArea.radiusKm", ">", 0));
      const areas = fleets.docs
          .map((f) => tariffs.publicArea(f.id, f.data())).filter(Boolean)
          .sort((x, y) => x.id < y.id ? -1 : 1);
      const old = kept.exists ? kept.data() : {};
      if (kept.exists && isDeepStrictEqual(old.areas, areas) &&
          isDeepStrictEqual(old.bankHolidays, dates)) return;
      tx.set(pricingRef(), {areas, bankHolidays: dates,
        updatedAt: FieldValue.serverTimestamp()});
    });
  }

  out.syncPriceAreas = functions.firestore.document("fleets/{fleetId}")
      .onWrite(async (change, context) => {
        const of = (snap) => tariffs.publicArea(context.params.fleetId,
            snap.exists ? snap.data() : null);
        if (isDeepStrictEqual(of(change.before), of(change.after))) return null;
        await rebuildPricing();
        return null;
      });

  out.refreshPriceAreas = functions.pubsub.schedule("every day 03:10")
      .timeZone("Europe/London").onRun(async () => {
        await rebuildPricing();
        return null;
      });

  /**
   * The settings with one price list in place: a fleet's, an area's or
   * TakeARoute's (fleetTariffs.nationalList).
   * @param {Object} raw config/app data.
   * @param {Object} source Whose prices.
   * @param {number} atMs Pickup time.
   * @return {Promise<Object>} Raw config for fareFor, plus tariff.
   */
  async function pricesAt(raw, source, atMs) {
    const holidays = tariffs.needsBankHolidays(source) ?
      await bankHolidays() : null;
    const tariff = tariffs.tariffAt(source, atMs, holidays);
    return Object.assign({}, withFleetPrices(raw, source, tariff), {tariff});
  }

  /**
   * The prices for a fleet's phone booking at its pickup time: the fleet's
   * Day, Night or Holiday prices (fleetTariffs.js), or TakeARoute's. The
   * national desk uses the prices of the area the pickup is in.
   * @param {Object|string} fleet Fleet data, or its id.
   * @param {?number=} atMs Pickup time; now when left out.
   * @param {?Object=} pickup Pickup point.
   * @return {Promise<Object>} Raw config for fareFor, plus tariff ("day",
   *   "night" or "holiday") and fleetData (for its fixed prices).
   */
  async function phonePricing(fleet, atMs, pickup) {
    let data = fleet;
    if (typeof fleet === "string") {
      const snap = await db.collection("fleets").doc(fleet).get()
          .catch(() => null);
      data = snap && snap.exists ? snap.data() : null;
    }
    data = tariffs.inUse(data);
    const at = Number.isFinite(atMs) ? atMs : Date.now();
    const raw = await rawConfig();
    let source = tariffs.hasOwnPrices(data) ? data : null;
    if (!source && isNationalDesk(data) && pickup) {
      source = tariffs.areaFor(await priceAreas(), pickup);
    }
    return Object.assign(
        await pricesAt(raw, source || tariffs.nationalList(raw), at),
        {fleetData: data || null});
  }

  // The price list may change between the passenger seeing the price and the
  // booking arriving, and their clock may be a little fast.
  const SEEN_BEFORE_MS = 10 * 60 * 1000;
  const CLOCK_AHEAD_MS = 2 * 60 * 1000;

  /**
   * The prices for a passenger app booking: those of the area the pickup is
   * in, else TakeARoute's; Day, Night or Holiday by the pickup time.
   * App builds from before this write no fare.tariff and always show
   * TakeARoute's Day prices: they are checked against those, rather than
   * having their bookings refused, until config/app pricing.oldAreaApps is
   * set to 0 (once every live app knows the areas).
   * @param {Object} raw config/app data.
   * @param {Object} ride Ride data.
   * @return {Promise<Object>} Raw config for fareFor, plus tariff and
   *   priceArea (the fleet whose area it is, or null).
   */
  async function appPricing(raw, ride) {
    const said = ride.fare && ride.fare.tariff;
    const strict = Boolean(raw.pricing && raw.pricing.oldAreaApps === 0);
    if (typeof said !== "string" && !strict) {
      return Object.assign({}, raw, {tariff: "day", priceArea: null});
    }
    const area = tariffs.areaFor(await priceAreas(), ride.pickupLocation);
    const source = area || tariffs.nationalList(raw);
    const booked = toMillis(ride.pickupAt);
    const now = Date.now();
    const times = booked ? [booked] :
      [now, now - SEEN_BEFORE_MS, now + CLOCK_AHEAD_MS];
    const lists = await Promise.all(times.map((t) => pricesAt(raw, source, t)));
    return Object.assign(lists.find((l) => l.tariff === said) || lists[0],
        {priceArea: area ? area.id : null});
  }

  /**
   * The prices an app ride was booked at (priceCheck, written by
   * checkAppFare), for a change of destination or an extended trip.
   * @param {Object} ride Ride data.
   * @return {Promise<Object>} Raw config for fareFor.
   */
  async function bookedPricing(ride) {
    const raw = await rawConfig();
    const was = ride.priceCheck || {};
    const area = was.priceArea ?
      (await priceAreas()).find((a) => a.id === was.priceArea) : null;
    return withFleetPrices(raw, area || tariffs.nationalList(raw),
        tariffs.LISTS[was.tariff] ? was.tariff : "day");
  }

  /**
   * A fare at the fleet's fixed price for the trip, when one covers it (an
   * airport run): only for a one-way trip with no stops. The office can
   * still type another price over it.
   * @param {Object} fare The mileage fare.
   * @param {Object} raw From phonePricing.
   * @param {Object} pickup Point.
   * @param {Object} dropoff Point.
   * @param {string} rideType Vehicle class id.
   * @param {boolean} plain One way with no stops.
   * @return {Object} The fare, at the fixed price if one applies.
   */
  function withFixedPrice(fare, raw, pickup, dropoff, rideType, plain) {
    if (!plain || !raw || !raw.fleetData) return fare;
    const hit = tariffs.fixedRouteFor(raw.fleetData, pickup, dropoff,
        RIDE_TYPES[rideType] || "normal");
    if (!hit) return fare;
    // Not an agreed price: a change of address prices it again.
    return Object.assign(fareAtAgreedPrice(fare, hit.price),
        {agreedPrice: false, fixedRoute: hit.name});
  }

  /**
   * Reads config/app as stored (the fare fields are not in loadAppConfig).
   * @return {Promise<Object>} Raw settings.
   */
  async function rawConfig() {
    const snap = await db.collection("config").doc("app").get()
        .catch(() => null);
    return snap && snap.exists ? snap.data() || {} : {};
  }

  /**
   * The fare a passenger app booking should cost, worked out here from
   * Google's route and the current settings (checkNewRide in index.js
   * compares it with what the app wrote). When Google cannot be reached the
   * straight-line distance is used, which can only under-price, so it never
   * refuses an honest booking.
   * @param {Object} ride Ride data.
   * @return {Promise<Object>} {fare, fareNoStopCharge, raw, distanceKm,
   *     durationMinutes, source}
   */
  async function priceAppRide(ride) {
    const stops = Array.isArray(ride.stops) ? ride.stops : [];
    const raw = await appPricing(await rawConfig(), ride);
    let source = "routes";
    const way = async (from, to, via) => {
      try {
        return await routeFor(from, to, via);
      } catch (error) {
        const points = [from].concat(via, to);
        let km = 0;
        for (let i = 1; i < points.length; i++) {
          const leg = distanceKm(points[i - 1], points[i]);
          km += Number.isFinite(leg) ? leg : 0;
        }
        source = "straight_line";
        return {distanceKm: km, durationMinutes: 0, stops: via.length};
      }
    };
    // A return trip: the way out to its last stop, and the way back.
    const turn = turnPoint(ride);
    if (turn) {
      const [there, back] = await Promise.all([
        way(ride.pickupLocation, turn, stops.slice(0, -1)),
        way(turn, ride.dropoffLocation, [])]);
      const fare = returnFareFor(raw, there, back, ride.rideType);
      return {fare, raw, distanceKm: there.distanceKm + back.distanceKm,
        durationMinutes: there.durationMinutes + back.durationMinutes, source};
    }
    const route = await way(ride.pickupLocation, ride.dropoffLocation, stops);
    const noStops = Object.assign({}, route, {stops: 0});
    const legacy = {legacy: true};
    return {fare: fareFor(raw, route, ride.rideType), raw,
      // The same trip with no stop charge: what app builds from before
      // per-stop prices worked out (checkAppFare).
      fareNoStopCharge: fareFor(raw, noStops, ride.rideType),
      // Every mile at PerMile: app builds from before mile prices.
      fareLegacy: fareFor(raw, route, ride.rideType, legacy),
      fareLegacyNoStopCharge: fareFor(raw, noStops, ride.rideType, legacy),
      distanceKm: route.distanceKm, durationMinutes: route.durationMinutes,
      source};
  }
  if (deps.shared) {
    deps.shared.priceAppRide = priceAppRide;
    deps.shared.RIDE_TYPES = RIDE_TYPES;
    // A destination change and an extended trip are priced the same way
    // (destinationChange.js).
    deps.shared.routeFor = routeFor;
    deps.shared.fareFor = fareFor;
    deps.shared.rawConfig = rawConfig;
    deps.shared.phonePricing = phonePricing;
    deps.shared.bookedPricing = bookedPricing;
    deps.shared.rebuildPricing = rebuildPricing;
  }

  /**
   * Whether the driver is paid in cash on this job (not an account job,
   * a card on the terminal or paid online).
   * @param {Object} ride Ride data.
   * @return {boolean} Cash in hand.
   */
  function cashInHand(ride) {
    return !["account", "card", "online"].includes(ride.collectBy);
  }

  /**
   * Whether automatic dispatch (nearest, all drivers, zone queue, the
   * network and BID JOBs) may offer this job to the driver: a driver who
   * switched cash jobs off, unticked this job category or set a lowest
   * fare above this job's in the app isn't offered it. The office can still
   * pick them by name: the operator chose that driver for that job, and
   * the driver can say no.
   * @param {Object} d Driver data.
   * @param {Object} ride Ride data.
   * @return {boolean} Offer it.
   */
  function wantsJob(d, ride) {
    // A driver whose platform fees are overdue gets no cash jobs
    // (platformFee.js).
    return !((d.cashJobs === false || feeBlocked(d)) && cashInHand(ride)) &&
      wantsJobType(d.jobTypes, ride.rideType) &&
      !belowMinFare(d.minJobFare, ride);
  }

  /* THE TAKEAROUTE NETWORK (M&S, 18 Nov 2026): "If no one in the fleet is
     available, job will go to the Network, all fleet and TakeARoute
     drivers, nearest driver available ... operator will dispatch outside
     fleet if required"; "Everyone, nearest driver, then BID".
     - The operator chooses it ("Offer to the network" when sending a job),
       never automatically, and only if an admin switched it on for the
       fleet (fleets/{id}.networkAllowed).
     - Only jobs paid in the car: cash, or card on the driver's machine.
       Account and paid-online jobs stay with the fleet's own drivers.
     - Every available driver is asked, of any fleet or none: nearest first,
       one at a time, then a BID JOB to everyone nearby (the "nearest" run
       with dispatch.network set, so fleetPool asks everyone).
     - Money, as for an app job: a driver outside the booking fleet keeps
       the fare and the booking fleet gets nothing. A company driver of
       another fleet does it for that fleet: it settles there, as their app
       cash jobs do, and is listed in fleets/{theirs}/networkJobs, not on
       the booking fleet's ride, which keeps the customer's number. */
  const NETWORK_COLLECT = ["cash", "card"];

  /**
   * Whether a phone job is out to the whole TakeARoute network.
   * @param {Object} ride Ride data.
   * @return {boolean} On the network.
   */
  function onNetwork(ride) {
    return Boolean(ride && ride.dispatch && ride.dispatch.network === true);
  }

  /* THE NATIONAL BOOKING DESK (M&S, Nov 2026): "one national Take A Route
     phone booking line, staffed by a call centre ... a job booked there must
     go to ANY online UK TakeARoute driver", shown as from the "National
     booking centre". A fleet an admin flags nationalDesk: its office uses
     the same portal, but every job it books is on the network from the
     start (dispatchChoice), by name to any driver, and its portal sees every
     online driver through nationalBoard/{fleetId} (refreshNationalBoards),
     never the driver records themselves. Money is as for any network job. */

  /**
   * Whether a fleet is TakeARoute's national booking desk.
   * @param {?Object} fleet Fleet data.
   * @return {boolean} The national desk.
   */
  function isNationalDesk(fleet) {
    return Boolean(fleet && fleet.nationalDesk === true);
  }

  /**
   * Refuses a job the network may not take: the fleet is not allowed to
   * use it, or the job is not paid in the car.
   * @param {Object} fleet Fleet data.
   * @param {string} collectBy How the job is paid.
   */
  function assertNetworkJob(fleet, collectBy) {
    if (fleet.networkAllowed !== true && !isNationalDesk(fleet)) {
      throw new HttpsError("failed-precondition", "Offering jobs to the " +
        "TakeARoute network is not switched on for your fleet. Ask " +
        "TakeARoute to switch it on.");
    }
    if (!NETWORK_COLLECT.includes(collectBy || "cash")) {
      throw new HttpsError("failed-precondition", "Only cash jobs and card " +
        "jobs taken on the driver's machine can go to the network. Account " +
        "and paid-online jobs stay with your own drivers.");
    }
  }

  /**
   * Whether a driver can be sent a fleet job right now: a driver of the
   * fleet, or any driver once it is out to the network.
   * @param {Object} d Driver data.
   * @param {Object} ride Ride data.
   * @return {boolean} Eligible.
   */
  function canTakeFleetJob(d, ride) {
    return (d.fleetId === ride.fleetId || onNetwork(ride)) && canWork(d) &&
      canServe(d.vehicleType, ride.rideType);
  }

  /**
   * The driver's kind in their fleet: "self" (self-employed, own car) or
   * "company" (the fleet's car). Members from before the kinds existed are
   * company drivers, as they were then.
   * @param {Object} d Driver data.
   * @return {string} "self" or "company".
   */
  function fleetTypeOf(d) {
    return d.fleetDriverType === "self" ? "self" : "company";
  }

  /**
   * A driver kind sent by the dashboard, or throws.
   * @param {*} v Value.
   * @return {string} "self" or "company".
   */
  function chosenType(v) {
    if (v === "self" || v === "company") return v;
    throw new HttpsError("invalid-argument",
        "Choose company car or self-employed. If you do not see the choice, " +
        "refresh the page.");
  }

  /**
   * Approved, not blocked, documents in date, membership not suspended, not
   * on a forced rest and not serving a time penalty for cancelling.
   * @param {Object} d Driver data.
   * @return {boolean} May take jobs at all.
   */
  function canWork(d) {
    return d.approved === true && d.blocked !== true &&
      !hasExpiredDocument(d) && d.restDue !== true &&
      !membershipSuspended(d) &&
      (toMillis(d.cancelBlockedUntil) || 0) <= Date.now();
  }

  /**
   * How a phone job should be sent, from the dashboard's choice.
   * @param {*} raw "hold" (nobody, until the office sends it), "queue",
   *   "nearest", "network" or anything else for the whole fleet.
   * @param {?string} driverId A driver chosen by name, if any.
   * @param {Object} fleet Fleet data.
   * @return {{mode: string, nearest: boolean, network: boolean}}
   *   dispatch.mode, whether the queue steps through the closest drivers
   *   rather than a zone's line, and whether it is out to every TakeARoute
   *   driver (checked with assertNetworkJob by the caller).
   */
  function dispatchChoice(raw, driverId, fleet) {
    // Held for the office from the start: it chooses the driver by hand.
    if (raw === "hold" && !driverId) {
      return {mode: "office", nearest: false, network: isNationalDesk(fleet)};
    }
    // The national desk has no stage of its own drivers: by name to any
    // driver, everyone nearby at once, or (anything else, zones included)
    // the nearest driver on the network first.
    if (isNationalDesk(fleet)) {
      if (driverId) return {mode: "driver", nearest: false, network: true};
      if (raw === undefined || raw === null || raw === "" || raw === "all") {
        return {mode: "all", nearest: false, network: true};
      }
      return {mode: "queue", nearest: true, network: true};
    }
    if (driverId) return {mode: "driver", nearest: false, network: false};
    if (raw === "network") return {mode: "queue", nearest: true, network: true};
    if (raw === "nearest") {
      return {mode: "queue", nearest: true, network: false};
    }
    if (raw !== "queue") return {mode: "all", nearest: false, network: false};
    if (!(fleet.zones || []).length) {
      throw new HttpsError("failed-precondition",
          "Add your zones in Settings before sending jobs by queue.");
    }
    return {mode: "queue", nearest: false, network: false};
  }

  /**
   * The closest free driver of the fleet who has not yet turned this job
   * down, within the search radius.
   * @param {Object} ride Ride data.
   * @return {Promise<?Object>} {driverId}, or null when nobody is left.
   */
  async function nearestFreeDriver(ride) {
    const cfg = await loadAppConfig();
    let best = null;
    const pool = await fleetPool(ride);
    pool.forEach((p) => {
      if (p.km <= cfg.dispatch.searchRadiusKm && (!best || p.km < best.km)) {
        best = {driverId: p.id, km: p.km};
      }
    });
    if (!best) {
      console.log(`Nearest for ${ride.fleetId}: nobody; ` +
        deps.poolNote(pool, cfg.dispatch.searchRadiusKm));
    }
    return best;
  }

  /**
   * Every free online driver of the job's fleet (of any fleet, once it is
   * out to the network) who may take it and has not turned it down, with
   * how far they are from the pickup (no radius).
   * @param {Object} ride Ride data.
   * @return {Promise<Array<{id: string, km: number}>>} Drivers.
   */
  async function fleetPool(ride) {
    const skip = new Set(ride.declinedBy || []);
    // Out to the network: every online driver, of any fleet or none.
    const drivers = onNetwork(ride) ?
      await db.collection("drivers").where("status", "==", "online").get() :
      await db.collection("drivers").where("fleetId", "==", ride.fleetId)
          .get();
    const pool = [];
    // Who was left out and why, for the log line (poolNote in index.js).
    const skipped = {declined: 0, offline: 0, docs: 0, membership: 0,
      stale: 0, busy: 0, filters: 0};
    drivers.forEach((snap) => {
      const d = snap.data();
      const why = skip.has(snap.id) ? "declined" :
        d.status !== "online" ? "offline" :
        membershipSuspended(d) ? "membership" :
        !canWork(d) ? "docs" :
        positionStale(d) ? "stale" :
        d.isOnRide === true ? "busy" :
        // Apple's App Review driver never gets a real fleet job.
        d.appReview === true ||
        !canTakeFleetJob(d, ride) || !wantsJob(d, ride) ? "filters" : null;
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
   * How long a driver has to answer a phone job sent to them alone: the
   * time on the job, else the fleet's queueOfferSeconds.
   * @param {Object} ride Ride data.
   * @param {?Object} fleet Fleet data, when the job has no time on it.
   * @return {number} Milliseconds.
   */
  function offerMsFor(ride, fleet) {
    const seconds = Number((ride.dispatch || {}).offerSeconds) ||
      Number(fleet && fleet.queueOfferSeconds) || DEFAULT_QUEUE_OFFER_SECONDS;
    return 1000 * Math.max(5, seconds);
  }

  /**
   * A phone job offered to one driver ran out without an answer, if it is
   * still that offer (driver and offeredAt). By queue or to the nearest it
   * counts as a no, and dispatchFleetJob rings the next driver. Sent by
   * name, it is held for the office ("no_answer"), and the dashboard stops
   * showing it as ringing. Either way the driver is added to
   * dispatch.missed, so their app does not show it again.
   * @param {Object} ref Ride ref.
   * @param {string} driverId The driver it was offered to.
   * @param {number} offeredMs dispatch.offeredAt of that offer.
   * @return {Promise<boolean>} Moved on.
   */
  async function offerRanOut(ref, driverId, offeredMs) {
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const r = snap.exists ? snap.data() : null;
      const d = (r && r.dispatch) || {};
      if (!r || r.status !== "dispatching" || r.driverId ||
          d.driverId !== driverId || toMillis(d.offeredAt) !== offeredMs ||
          (r.declinedBy || []).includes(driverId) ||
          // Taken and given back since: not a missed offer.
          (toMillis(r.lastDriverCancelAt) || 0) > offeredMs) {
        return false;
      }
      if (d.mode === "driver") {
        tx.update(ref, Object.assign(heldForOffice(driverId, "no_answer"),
            {"dispatch.missed": FieldValue.arrayUnion(driverId)}));
      } else if (d.mode === "queue") {
        tx.update(ref, {
          "declinedBy": FieldValue.arrayUnion(driverId),
          "dispatch.missed": FieldValue.arrayUnion(driverId),
        });
      } else {
        return false;
      }
      return true;
    }).catch((error) => {
      console.error("Offer timeout failed:", ref.id, error.message);
      return false;
    });
  }

  /**
   * Whether a phone job is out to the whole fleet now (not to one driver):
   * sent to all, or a queue or nearest run that has nobody left.
   * @param {Object} ride Ride data.
   * @return {boolean} Out to the fleet.
   */
  function outToFleet(ride) {
    const d = ride.dispatch || {};
    return d.mode === "all" ||
      (d.mode === "queue" && d.queueDone === true && !d.driverId);
  }

  /**
   * Holds a phone job for the office: offered to nobody until the operator
   * sends it again (redispatchFleetBooking). The dashboard shows who handed
   * it back and why.
   * @param {string} driverId The driver it was with.
   * @param {string} why "declined", "no_answer" (the time to answer ran
   *   out), "gave_back" or "cannot_do" (a booked job the driver said they
   *   can't do).
   * @return {Object} Ride update.
   */
  function heldForOffice(driverId, why) {
    return {
      "dispatch.mode": "office",
      "dispatch.nearest": false,
      "dispatch.driverId": null,
      "dispatch.returnedBy": driverId,
      "dispatch.returnedAt": FieldValue.serverTimestamp(),
      "dispatch.heldReason": why,
      "dispatch.autoResent": false,
      "dispatch.offeredAt": null,
      "dispatch.reRings": 0,
      "dispatch.unansweredAt": FieldValue.delete(),
    };
  }

  /**
   * Holds a job for the office only if it is still as the event saw it:
   * the office may have sent it again since (triggers can run late).
   * @param {Object} ref Ride ref.
   * @param {Function} still (ride) => whether it still needs holding.
   * @param {Object} update heldForOffice(...) fields.
   * @return {Promise<void>}
   */
  async function holdIfStill(ref, still, update) {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists && still(snap.data())) tx.update(ref, update);
    }).catch((error) => {
      console.error("Could not hold job for the office:", ref.id,
          error.message);
    });
  }

  /**
   * Sends a dispatching phone job: a ring to the chosen driver, or to the
   * fleet's nearby online drivers.
   * @param {string} rideId Ride id.
   * @param {Object} ride Ride data.
   * @return {Promise<number>} Drivers it was sent to.
   */
  async function offerFleetJob(rideId, ride) {
    // Held for the office: nobody is offered it.
    if (ride.dispatch && ride.dispatch.mode === "office") return 0;
    const cfg = await loadAppConfig();
    const pickup = ride.pickupLocation && ride.pickupLocation.address ?
      ride.pickupLocation.address : "a pickup";
    const target = ride.dispatch && ride.dispatch.driverId;
    // A BID JOB (bidJobs.js) is asked out to its own, bigger, radius.
    const bid = !target && ride.bidJob ? ride.bidJob : null;
    const radiusKm = bid ? Math.max(cfg.dispatch.searchRadiusKm,
        Number(bid.radiusKm) || 0) : cfg.dispatch.searchRadiusKm;
    let ids = [];
    let freeKm = null;
    let near = [];
    let note = "";
    if (target) {
      ids = [target];
    } else {
      const pool = await fleetPool(ride);
      near = pool.filter((p) => p.km <= radiusKm);
      ids = near.map((p) => p.id);
      if (near.length) freeKm = Math.min(...near.map((p) => p.km));
      note = `; ${deps.poolNote(pool, radiusKm)}`;
    }
    const payKind = ride.collectBy === "account" ?
      `Account job, ${(ride.account || {}).company || "client"}` :
      ride.collectBy === "card" ? "Card job" : "Cash job";
    // Booked by the national desk: said in the text too, as the title of a
    // BID JOB has no room for it.
    const kind = ride.bookedVia === "national" ?
      `${payKind} from the ${NATIONAL_DESK_NAME}` : payKind;
    const ring = {
      channelId: "job-ring",
      sound: "job_ring.wav",
      ttlSeconds: 60,
      data: {type: "job_offer", rideId},
    };
    if (bid) {
      const short = pickup.split(",")[0];
      const fare = Number((ride.fare || {}).total || ride.fareEstimate || 0);
      await Promise.all(near.map((p) => sendPush([p.id], Object.assign({
        title: `BID JOB: ${short}`,
        body: `${bidJobs.milesText(p.km)} away, ` +
          `${fare ? `£${fare.toFixed(2)}, ` : ""}${kind.toLowerCase()}. ` +
          "Open TakeARoute to take it.",
      }, ring)).catch(() => null)));
    } else {
      await sendPush(ids, Object.assign({
        title: onNetwork(ride) ?
          `Network job from ${ride.fleetName || "a fleet"}` :
          target ? `Job from ${ride.fleetName || "your fleet"}` :
            "New fleet job",
        body: `${kind}. Pickup at ${pickup}. Open TakeARoute to accept.`,
      }, ring));
    }
    console.log(`Fleet job ${rideId} offered to ${ids.length} driver(s)` +
      (bid ? " as a BID JOB" : "") + note);
    // A busy driver about to drop off nearby (or the chosen driver, if they
    // are on a trip) is offered it as their next job.
    await followOn.offerFor(rideId, ride, {cfg, freeKm});
    // The queue or nearest steps ran out with nobody left to ask: a
    // second chance, further out. A job sent to the whole fleet with nobody
    // in range stays a normal job; runFleetQueues opens it as a BID JOB
    // once bidJobs.afterSeconds have passed.
    if (!target && !ids.length && !ride.bidJob && outToFleet(ride) &&
        (ride.dispatch || {}).mode === "queue") {
      await bidJobs.open(db.collection("rides").doc(rideId), "declined");
    }
    return ids.length;
  }

  /**
   * Tells someone their account was suspended, or that it is back on.
   * @param {string} uid User.
   * @param {boolean} suspended Suspended (true) or lifted (false).
   * @param {string} reason Reason given, if any.
   * @param {string} by Who did it, as the person should read it.
   * @return {Promise<void>}
   */
  async function tellSuspension(uid, suspended, reason, by) {
    await sendPush([uid], suspended ? {
      title: "Your account has been suspended",
      body: `${by} suspended your account for breaking the terms and ` +
        `conditions.${reason ? ` Reason: ${reason}.` : ""} You cannot ` +
        "take jobs until it is lifted.",
      channelId: "general",
    } : {
      title: "Your account is active again",
      body: `${by} lifted your suspension. You can go online again.`,
      channelId: "general",
    }).catch(() => null);
  }

  /**
   * Offers waiting for this driver go back to the fleet's office.
   * @param {string} fleetId Fleet.
   * @param {string} driverId Driver.
   * @param {Array} docs Open rides of the fleet (snapshots).
   * @return {Promise<void>}
   */
  async function returnOffers(fleetId, driverId, docs) {
    for (const d of docs) {
      const r = d.data();
      if (!r.dispatch || r.dispatch.driverId !== driverId) continue;
      await d.ref.update(r.status === "dispatching" ? {
        "dispatch.driverId": null,
        "dispatch.returnedBy": driverId,
        "dispatch.returnedAt": FieldValue.serverTimestamp(),
        "dispatch.offeredAt": null,
      } : {"dispatch.driverId": null}).catch(() => null);
    }
  }

  /**
   * The fleet's open rides, and the one this driver is doing, if any.
   * @param {string} fleetId Fleet.
   * @param {string} driverId Driver.
   * @return {Promise<Object>} {docs, onJob}
   */
  async function openFleetRides(fleetId, driverId) {
    const open = await db.collection("rides")
        .where("fleetId", "==", fleetId)
        .where("status", "in", ["scheduled", "dispatching", "accepted",
          "arrived", "ongoing"])
        .get();
    const onJob = open.docs.find((d) => d.data().driverId === driverId &&
      ["accepted", "arrived", "ongoing"].includes(d.data().status));
    return {docs: open.docs, onJob};
  }

  /**
   * Every zone a point is in, smallest first.
   * @param {Array} zones Fleet zones [{id, name, center, radiusKm}].
   * @param {Object} p {latitude, longitude}.
   * @return {Array} Zones containing the point.
   */
  function zonesAt(zones, p) {
    if (!p || !Array.isArray(zones)) return [];
    return zones
        .filter((z) => z && z.center && distanceKm(p, z.center) <= z.radiusKm)
        .sort((a, b) => a.radiusKm - b.radiusKm);
  }

  /**
   * The zone a point belongs to: the smallest circle that contains it, so a
   * station zone inside a town zone wins.
   * @param {Array} zones Fleet zones [{id, name, center, radiusKm}].
   * @param {Object} p {latitude, longitude}.
   * @return {?Object} Zone, or null.
   */
  function zoneFor(zones, p) {
    return zonesAt(zones, p)[0] || null;
  }

  /**
   * Rebuilds a fleet's zone queues from where its free drivers are now.
   * A driver keeps their place while they stay free in the same zone; one
   * who has just arrived, or just become free, joins at the back.
   * @param {string} fleetId Fleet.
   * @param {Array} zones The fleet's zones.
   * @return {Promise<Object>} {zoneId: [{driverId, name, vehicleType,
   *   since}]}, each in queue order (since in ms).
   */
  async function refreshQueue(fleetId, zones) {
    const ref = db.collection("fleetQueues").doc(fleetId);
    const [queueSnap, drivers] = await Promise.all([ref.get(),
      db.collection("drivers").where("fleetId", "==", fleetId).get()]);
    const old = queueSnap.exists ? queueSnap.data().zones || {} : {};
    const placed = {};
    Object.keys(old).forEach((zoneId) => (old[zoneId] || []).forEach((e) => {
      placed[e.driverId] = {zoneId, since: toMillis(e.since)};
    }));
    const now = Date.now();
    const queues = {};
    (zones || []).forEach((z) => (queues[z.id] = []));
    drivers.forEach((snap) => {
      const d = snap.data();
      if (d.status !== "online" || d.isOnRide === true || !canWork(d)) return;
      const seen = toMillis(d.lastUpdated);
      if (!seen || now - seen > QUEUE_STALE_MS) return;
      const zone = zoneFor(zones, d.location);
      if (!zone) return;
      const was = placed[snap.id];
      queues[zone.id].push({
        driverId: snap.id,
        name: [d.firstName, d.lastName].filter(Boolean).join(" ") ||
          d.name || d.fullName || "Driver",
        vehicleType: d.vehicleType || "RouteMini",
        noCash: d.cashJobs === false || feeBlocked(d),
        jobTypes: Array.isArray(d.jobTypes) ? d.jobTypes : null,
        minJobFare: Number(d.minJobFare) > 0 ? Number(d.minJobFare) : null,
        since: was && was.zoneId === zone.id && was.since ? was.since : now,
      });
    });
    const stored = {};
    Object.keys(queues).forEach((zoneId) => {
      queues[zoneId].sort((a, b) => a.since - b.since);
      stored[zoneId] = queues[zoneId].map((e) =>
        Object.assign({}, e, {since: Timestamp.fromMillis(e.since)}));
    });
    const zoneNames = {};
    (zones || []).forEach((z) => (zoneNames[z.id] = z.name));
    await ref.set({zones: stored, zoneNames,
      updatedAt: FieldValue.serverTimestamp()});
    return queues;
  }

  /**
   * Moves a driver to the back of their zone queue (they said no, or did
   * not answer).
   * @param {string} fleetId Fleet.
   * @param {string} driverId Driver.
   * @return {Promise<void>}
   */
  async function sendToBack(fleetId, driverId) {
    const ref = db.collection("fleetQueues").doc(fleetId);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const zones = snap.data().zones || {};
      let changed = false;
      Object.keys(zones).forEach((zoneId) => {
        const list = zones[zoneId] || [];
        const i = list.findIndex((e) => e.driverId === driverId);
        if (i < 0) return;
        const [entry] = list.splice(i, 1);
        list.push(Object.assign({}, entry, {since: Timestamp.now()}));
        changed = true;
      });
      if (changed) tx.update(ref, {zones});
    });
  }

  /**
   * Rings the next driver for a queued job: first in its pickup zone, then
   * in each larger zone that also contains the pickup, and hands it to the
   * whole fleet when all of them have nobody left.
   * @param {Object} rideRef Ride document.
   * @param {Object} ride Ride data as the trigger saw it.
   * @return {Promise<void>}
   */
  async function offerNextInQueue(rideRef, ride) {
    const current = ride.dispatch && ride.dispatch.driverId;
    const nearest = ride.dispatch && ride.dispatch.nearest === true;
    if (current && !nearest) {
      await sendToBack(ride.fleetId, current).catch((error) => {
        console.error("Queue: could not move driver back:", error.message);
      });
    }
    const fleetSnap = await db.collection("fleets").doc(ride.fleetId).get();
    const zones = fleetSnap.exists ? fleetSnap.data().zones || [] : [];
    const tried = nearest ? [] : zonesAt(zones, ride.pickupLocation);
    let zone = tried[0] || null;
    let next = nearest ? await nearestFreeDriver(ride) : null;
    if (tried.length) {
      const queues = await refreshQueue(ride.fleetId, zones);
      const skip = new Set(ride.declinedBy || []);
      for (const z of tried) {
        next = (queues[z.id] || []).find((e) => !skip.has(e.driverId) &&
          canServe(e.vehicleType, ride.rideType) &&
          wantsJobType(e.jobTypes || undefined, ride.rideType) &&
          !(e.noCash === true && cashInHand(ride)) &&
          !belowMinFare(e.minJobFare, ride)) || null;
        if (next) {
          zone = z;
          break;
        }
      }
    }
    // On the network, the time every driver has for an app job; otherwise
    // the fleet's own.
    const offerSeconds = onNetwork(ride) ?
      Math.max(5, Math.round((await loadAppConfig()).dispatch
          .requestTimeoutSeconds || 20)) :
      offerMsFor({}, fleetSnap.data()) / 1000;
    // Nobody anywhere: name every zone tried, for the office.
    const zoneName = next && zone ? zone.name :
      tried.map((z) => z.name).join(", ") || null;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(rideRef);
      const now = snap.exists ? snap.data() : null;
      // Someone took it, the office changed it, or another run got here.
      if (!now || now.status !== "dispatching" ||
          !now.dispatch || now.dispatch.mode !== "queue" ||
          (now.dispatch.driverId || null) !== (current || null)) {
        return;
      }
      tx.update(rideRef, {
        "dispatch.driverId": next ? next.driverId : null,
        "dispatch.zoneId": zone ? zone.id : null,
        "dispatch.zoneName": zoneName,
        "dispatch.queueDone": !next,
        "dispatch.offeredAt": FieldValue.serverTimestamp(),
        "dispatch.offerSeconds": offerSeconds,
        "dispatch.queueOffers": FieldValue.increment(next ? 1 : 0),
      });
    });
    console.log(`Queue job ${rideRef.id}: ` + (next ?
      `offered to ${next.driverId}${zone ? ` in ${zone.name}` : " (nearest)"}` :
      `${zoneName ? zoneName + " empty" : "nobody in reach"}, sent to fleet`));
  }

  /* PRICES ON A CUSTOMER'S JOURNEYS. Each journey on a phone customer's card
     (fleets/{fleetId}/customers/{phone}.journeys[]) keeps what was charged
     on it, by vehicle class: prices.{rideType} = {total, currency, agreed,
     rideId, at, done, prev}. The booking form fills in the same price again
     from it, instead of reading the customer's past jobs. It is written when
     a job is booked (rememberCustomer) and kept right by keepJourneyPrices:
     the full journey price once done, changed with the booking, and taken
     back (to the one before, prev) if the job is cancelled. Plain A to B
     jobs only, as the form only reuses a price for those. */

  /**
   * The price of the whole journey: a trip the driver ended early was
   * charged less than the journey costs (fare.fullTotal).
   * @param {Object} ride Ride data.
   * @return {number} Price.
   */
  function journeyTotal(ride) {
    const f = ride.fare || {};
    return Math.max(Number(f.total) || 0, Number(f.fullTotal) || 0);
  }

  /**
   * A prices map with one class's price set, and the price another job
   * had there kept as prev, so a cancelled booking can give it back.
   * @param {?Object} prices The journey's prices, as stored.
   * @param {string} rideType Vehicle class.
   * @param {?Object} price {total, currency, agreed, rideId, done}, or null.
   * @return {?Object} The new prices map, or the old one (null if none).
   */
  function withJourneyPrice(prices, rideType, price) {
    const all = Object.assign({}, prices || {});
    if (!price || !rideType || !(price.total > 0)) {
      return Object.keys(all).length ? all : null;
    }
    const old = all[rideType] || null;
    // Another job's price is kept as prev; this job's own keeps its prev.
    const keep = old && old.rideId !== price.rideId ? old :
      old ? old.prev || null : null;
    const entry = {total: Number(price.total.toFixed(2)),
      currency: price.currency || "GBP", agreed: price.agreed === true,
      rideId: price.rideId || null, done: price.done === true,
      at: Timestamp.now()};
    if (keep) {
      const prev = Object.assign({}, keep);
      delete prev.prev;
      entry.prev = prev;
    }
    all[rideType] = entry;
    return all;
  }

  /**
   * Upserts a phone customer and remembers the addresses they used.
   * @param {string} fleetId Fleet.
   * @param {Object} customer {name, phone}
   * @param {Array} places Points used on this booking.
   * @param {Object} journey {from, to, rideType} of this booking.
   * @param {?Object} price {total, currency, agreed, rideId, done} the
   *   journey was booked at, or null (see withJourneyPrice).
   * @return {Promise<void>}
   */
  async function rememberCustomer(fleetId, customer, places, journey, price) {
    const ref = db.collection("fleets").doc(fleetId)
        .collection("customers").doc(customer.phone);
    const clean = (p) => ({latitude: p.latitude, longitude: p.longitude,
      address: p.address});
    const key = (p) => String(p.address).toLowerCase();
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const old = snap.exists ? snap.data() : {};
      const seen = new Set();
      const addresses = places.concat(old.addresses || [])
          .filter((p) => {
            if (seen.has(key(p))) return false;
            seen.add(key(p));
            return true;
          })
          .slice(0, 10)
          .map(clean);
      // Journeys they have booked, newest first, one entry per route, so
      // the contact card can rebook (or reverse) one in a tap.
      const route = (j) => `${key(j.from)}|${key(j.to)}`;
      // The prices paid on this route, by vehicle class, carry over to the
      // new entry, with this booking's on top.
      const was = (old.journeys || []).find((j) => j && j.from && j.to &&
        route(j) === route(journey));
      const prices = withJourneyPrice(was && was.prices, journey.rideType,
          price);
      const journeys = [Object.assign({from: clean(journey.from),
        to: clean(journey.to), rideType: journey.rideType,
        at: Timestamp.now()}, prices ? {prices} : {})]
          .concat((old.journeys || [])
              .filter((j) => route(j) !== route(journey)))
          .slice(0, 10);
      tx.set(ref, {
        phone: customer.phone,
        name: customer.name || old.name || "",
        notes: old.notes || "",
        places: old.places || [],
        addresses,
        journeys,
        bookings: FieldValue.increment(1),
        lastBookedAt: FieldValue.serverTimestamp(),
        createdAt: old.createdAt || FieldValue.serverTimestamp(),
      }, {merge: true});
    });
  }

  /* --------------------------- admin: fleets ------------------------- */

  /* Creates a fleet, its wallet and its owner's dashboard login. Returns a
     link the owner opens to set their password. */
  out.createFleet = functions.https.onCall(async (data, context) => {
    await assertAdmin(context);
    const name = text(data && data.name, 80);
    const email = text(data && data.email, 120).toLowerCase();
    const ownerName = text(data && data.ownerName, 80);
    const phone = toE164(data && data.phone) || "";
    if (name.length < 2) {
      throw new HttpsError("invalid-argument", "Enter the fleet's name.");
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      throw new HttpsError("invalid-argument",
          "Enter the owner's email address.");
    }
    const price = data && data.perDriverMonthly !== undefined &&
      data.perDriverMonthly !== null && data.perDriverMonthly !== "" ?
      Number(data.perDriverMonthly) : null;
    if (price !== null && !(price >= 0)) {
      throw new HttpsError("invalid-argument",
          "The monthly price per driver must be a number.");
    }
    // How the fleet is billed: per company driver, or one flat amount.
    const billingPlan = data && data.billingPlan === "monthly" ?
      "monthly" : "per_driver";
    const monthlyFee = billingPlan === "monthly" ?
      Number(data && data.monthlyFee) : null;
    if (billingPlan === "monthly" && !(monthlyFee >= 0)) {
      throw new HttpsError("invalid-argument",
          "Enter the fleet's monthly price.");
    }

    // An existing account only if it was a fleet login before (a closed
    // fleet's owner, a removed operator): never a passenger's or driver's.
    const {user, newLogin} = await staffLogin({admin, HttpsError}, email,
        ownerName, async (u) =>
          (await db.collection("fleetManagers").doc(u.uid).get()).exists);
    const existing = await db.collection("fleetManagers").doc(user.uid).get();
    if (existing.exists && existing.data().isActive === true) {
      throw new HttpsError("already-exists",
          "That email already runs a fleet.");
    }
    const isAdmin = await db.collection("admins").doc(user.uid).get();
    if (isAdmin.exists) {
      throw new HttpsError("already-exists",
          "That email is a TakeARoute admin. Use another email for the fleet.");
    }

    const cfg = await loadAppConfig();
    const fleetRef = db.collection("fleets").doc();
    const joinCode = await newJoinCode();
    const now = FieldValue.serverTimestamp();
    const batch = db.batch();
    batch.set(fleetRef, {
      name, joinCode, status: "active",
      ownerName, ownerEmail: email, ownerUid: user.uid, phone,
      perDriverMonthly: price,
      billingPlan,
      monthlyFee: monthlyFee === null ? null :
        Math.round(monthlyFee * 100) / 100,
      billing: {status: "ok"},
      currency: cfg.currency,
      dispatchLeadMinutes: DEFAULT_LEAD_MINUTES,
      // A flat monthly plan is paid at the start of each month (first bill
      // now, taken when the owner adds a card or at the next daily run).
      nextBillingDate: billingPlan === "monthly" ? Timestamp.now() :
        Timestamp.fromDate(addOneMonth(new Date())),
      createdAt: now, createdBy: context.auth.uid,
    });
    batch.set(db.collection("fleetManagers").doc(user.uid), {
      fleetId: fleetRef.id, fleetName: name, role: "owner",
      name: ownerName, email, isActive: true, createdAt: now,
    });
    batch.set(db.collection("fleetWallets").doc(fleetRef.id), {
      availableBalance: 0, totalEarned: 0, totalPaidOut: 0, totalCharged: 0,
      currency: cfg.currency, createdAt: now, updatedAt: now,
    });
    await batch.commit();

    // A set-password link only for a login made just now: never one that
    // opens an account someone already uses.
    const link = newLogin ? await admin.auth()
        .generatePasswordResetLink(email).catch(() => null) : null;
    return {fleetId: fleetRef.id, joinCode, passwordLink: link};
  });

  /* Admin pays a fleet by bank transfer and records it here. */
  out.recordFleetPayout = functions.https.onCall(async (data, context) => {
    await assertAdmin(context);
    const fleetId = text(data && data.fleetId, 60);
    const amount = Math.round(Number(data && data.amount) * 100) / 100;
    const reference = text(data && data.reference, 120);
    if (!fleetId || !(amount > 0)) {
      throw new HttpsError("invalid-argument", "Enter the amount paid.");
    }
    const walletRef = db.collection("fleetWallets").doc(fleetId);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(walletRef);
      if (!snap.exists) throw new HttpsError("not-found", "No fleet wallet.");
      // Paying out more than it holds would push the wallet below zero,
      // and the daily billing would then charge that to the fleet's card.
      const balance = Number(snap.data().availableBalance) || 0;
      if (amount > balance + 0.001) {
        throw new HttpsError("failed-precondition",
            `The fleet's wallet only has ${balance.toFixed(2)}.`);
      }
      tx.update(walletRef, {
        availableBalance: FieldValue.increment(-amount),
        totalPaidOut: FieldValue.increment(amount),
        updatedAt: FieldValue.serverTimestamp(),
      });
      tx.set(walletRef.collection("transactions").doc(), {
        type: "payout", amount: -amount, reference,
        description: reference ? `Bank payment (${reference})` :
          "Bank payment",
        recordedBy: context.auth.uid,
        createdAt: FieldValue.serverTimestamp(),
      });
    });
    return {ok: true};
  });

  /* ------------------------ fleet staff logins ----------------------- */

  /* The owner adds an operator (call taker) who can book and dispatch. */
  out.addFleetOperator = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, true);
    const email = text(data && data.email, 120).toLowerCase();
    const name = text(data && data.name, 80);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      throw new HttpsError("invalid-argument", "Enter their email address.");
    }
    // An existing account only if it is already this fleet's staff login.
    const {user, newLogin} = await staffLogin({admin, HttpsError}, email,
        name, async (u) => {
          const m = await db.collection("fleetManagers").doc(u.uid).get();
          return m.exists && m.data().fleetId === me.fleetId;
        });
    const [mgr, adm] = await Promise.all([
      db.collection("fleetManagers").doc(user.uid).get(),
      db.collection("admins").doc(user.uid).get(),
    ]);
    if (adm.exists || (mgr.exists && mgr.data().isActive === true &&
        mgr.data().fleetId !== me.fleetId)) {
      throw new HttpsError("already-exists",
          "That email is already used elsewhere on TakeARoute.");
    }
    await db.collection("fleetManagers").doc(user.uid).set({
      fleetId: me.fleetId, fleetName: me.fleet.name, role: "operator",
      name, email, isActive: true,
      createdAt: FieldValue.serverTimestamp(), createdBy: me.uid,
    });
    const link = newLogin ? await admin.auth()
        .generatePasswordResetLink(email).catch(() => null) : null;
    return {uid: user.uid, passwordLink: link};
  });

  out.removeFleetOperator = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, true);
    const uid = text(data && data.uid, 128);
    if (!uid || uid === me.uid) {
      throw new HttpsError("invalid-argument", "You cannot remove yourself.");
    }
    const ref = db.collection("fleetManagers").doc(uid);
    const snap = await ref.get();
    if (!snap.exists || snap.data().fleetId !== me.fleetId) {
      throw new HttpsError("not-found", "Not one of your staff.");
    }
    await ref.update({isActive: false, removedAt: FieldValue.serverTimestamp(),
      removedBy: me.uid});
    return {ok: true};
  });

  /* ---------------------------- drivers ------------------------------ */

  /**
   * The membership fields for a driver becoming a company driver: the
   * fleet pays, and their own membership is kept to give back if they go.
   * @param {Object} driver Driver data.
   * @param {string} fleetId Fleet id.
   * @param {string} fleetName Fleet name.
   * @return {Object} Fields to write.
   */
  function fleetPaysFields(driver, fleetId, fleetName) {
    const sub = driver.subscription || null;
    return {
      // Kept as "active" so every build of the app lets the driver go
      // online; renewals skip anything that is not wallet_deduction.
      subscriptionBeforeFleet: sub && sub.paymentMethod !== "fleet" ?
        sub : (driver.subscriptionBeforeFleet || null),
      subscription: {status: "active", paymentMethod: "fleet", fleetId,
        fleetName},
    };
  }

  /**
   * The membership fields for a company driver going back to paying their
   * own: the one they had before comes back as it was (renewals pick it up
   * from its billing date); with none, they activate one like any new
   * driver, which every build of the app asks for before going online.
   * @param {Object} driver Driver data.
   * @return {Object} {fields, restored}
   */
  function ownMembershipFields(driver) {
    const sub = driver.subscription || null;
    if (!sub || sub.paymentMethod !== "fleet") {
      return {fields: {subscriptionBeforeFleet: FieldValue.delete()},
        restored: Boolean(sub)};
    }
    const before = driver.subscriptionBeforeFleet;
    const restored = Boolean(before && before.paymentMethod !== "fleet" &&
      ["active", "past_due", "suspended"].includes(before.status));
    return {restored, fields: {
      subscription: restored ? before : FieldValue.delete(),
      subscriptionBeforeFleet: FieldValue.delete(),
    }};
  }

  /**
   * Puts a driver into a fleet. A company driver's earnings and membership
   * move to the fleet; a self-employed driver keeps their own.
   * @param {Object} tx Transaction.
   * @param {Object} driverRef Driver document.
   * @param {Object} driver Driver data.
   * @param {string} fleetId Fleet id.
   * @param {Object} fleet Fleet data.
   * @param {string} type "company" or "self".
   */
  function joinInTx(tx, driverRef, driver, fleetId, fleet, type) {
    tx.update(driverRef, Object.assign({
      fleetId,
      fleetName: fleet.name,
      fleetDriverType: type,
      fleetJoinedAt: FieldValue.serverTimestamp(),
      fleetRequest: FieldValue.delete(),
      fleetInvite: FieldValue.delete(),
    }, fleetCovers(type, fleet) ?
      fleetPaysFields(driver, fleetId, fleet.name) : {}));
  }

  /**
   * Whether the fleet pays this driver's membership. A fleet on a flat
   * monthly plan pays one price for all its drivers, company and
   * self-employed. On a per-driver plan every driver pays their own
   * TakeARoute membership (wallet, then saved card) and the fleet pays
   * nothing (Sarfaraz, 2026-11-08).
   * @param {string} type "company" or "self" (no longer decides it).
   * @param {?Object} fleet Fleet data.
   * @return {boolean} True when the fleet pays.
   */
  function fleetCovers(type, fleet) {
    return Boolean(fleet && fleet.billingPlan === "monthly");
  }

  /**
   * A company driver removed from a fleet stays tied to it (see
   * takeOutOfFleet): no other fleet with this account.
   * @param {Object} driver Driver data.
   */
  function refuseIfRemoved(driver) {
    if (driver && driver.blockedKind === "fleet_removed" && driver.blocked) {
      throw new HttpsError("failed-precondition",
          `${driver.removedFromFleetName || "Your fleet"} removed you and ` +
          "only they can reinstate this account. To drive with your own " +
          "car for another fleet, delete this account and register again.");
    }
    // Any other suspension (TakeARoute's): joining a fleet must not be a way
    // round it (audit 13 Dec 2026, H3).
    if (driver && driver.blocked === true) {
      throw new HttpsError("failed-precondition",
          "This driver account is suspended. Please contact TakeARoute.");
    }
  }

  /**
   * The fields that record a fleet approving a driver's application. The
   * fleet has checked the documents and is answerable for it under its
   * contract with TakeARoute; TakeARoute can still overturn it.
   * @param {Object} driver Driver data.
   * @param {Object} me assertFleetManager result.
   * @return {Object} Fields to write, or {} when already approved.
   */
  function fleetApprovalFields(driver, me) {
    if (driver.approved === true) return {};
    if (!driver.onboardingComplete) {
      throw new HttpsError("failed-precondition",
          "This driver has not finished signing up yet.");
    }
    if (driver.onboardingStatus === "rejected") {
      throw new HttpsError("failed-precondition",
          "TakeARoute turned this application down. Please contact " +
          "TakeARoute.");
    }
    if (hasExpiredDocument(driver)) {
      throw new HttpsError("failed-precondition",
          "One of this driver's documents has expired. They need to " +
          "upload a new one first.");
    }
    return {
      approved: true,
      onboardingStatus: "approved",
      rejectionReason: null,
      decidedAt: new Date().toISOString(),
      approvedByFleet: {
        fleetId: me.fleetId,
        fleetName: me.fleet.name || "",
        by: me.manager.name || me.manager.email || "Staff",
        byUid: me.uid,
        at: new Date().toISOString(),
      },
    };
  }

  /**
   * What the driver is told on joining.
   * @param {string} type "company" or "self".
   * @param {Object} fleet Fleet data (its plan decides who pays).
   * @return {string} Message.
   */
  function joinedText(type, fleet) {
    const membership = fleetCovers(type, fleet) ?
      "Your fleet pays your membership." : "You pay your own membership.";
    return (type === "company" ?
      "As a company driver, your fleet receives your card earnings. " :
      "You can now take their jobs. As a self-employed driver, card fares " +
        "still go to your wallet. ") + membership;
  }

  /* A driver asks to join a fleet with its join code. */
  out.requestFleetJoin = functions.https.onCall(async (data, context) => {
    if (!context.auth) throw new HttpsError("unauthenticated", "Sign in.");
    const code = text(data && data.code, 12).toUpperCase()
        .replace(/[^A-Z0-9]/g, "");
    if (code.length < 4) {
      throw new HttpsError("invalid-argument", "Enter the fleet's code.");
    }
    const found = await db.collection("fleets")
        .where("joinCode", "==", code).limit(1).get();
    if (found.empty || found.docs[0].data().status === "suspended") {
      throw new HttpsError("not-found", "No fleet has that code.");
    }
    const fleetDoc = found.docs[0];
    const driverRef = db.collection("drivers").doc(context.auth.uid);
    const driverSnap = await driverRef.get();
    if (!driverSnap.exists) {
      throw new HttpsError("failed-precondition",
          "Finish your driver sign-up first.");
    }
    const driver = driverSnap.data();
    refuseIfRemoved(driver);
    if (driver.fleetId === fleetDoc.id) {
      throw new HttpsError("already-exists", "You are already in this fleet.");
    }
    if (driver.fleetId) {
      throw new HttpsError("failed-precondition",
          `You drive for ${driver.fleetName || "another fleet"}. ` +
          "Leave that fleet first.");
    }
    await driverRef.update({fleetRequest: {
      fleetId: fleetDoc.id, fleetName: fleetDoc.data().name,
      requestedAt: FieldValue.serverTimestamp(),
    }});
    return {fleetName: fleetDoc.data().name};
  });

  out.cancelFleetRequest = functions.https.onCall(async (data, context) => {
    if (!context.auth) throw new HttpsError("unauthenticated", "Sign in.");
    await db.collection("drivers").doc(context.auth.uid)
        .update({fleetRequest: FieldValue.delete()});
    return {ok: true};
  });

  /* The driver answers a fleet's invitation (sent by phone number). */
  out.answerFleetInvite = functions.https.onCall(async (data, context) => {
    if (!context.auth) throw new HttpsError("unauthenticated", "Sign in.");
    const accept = data && data.accept === true;
    const driverRef = db.collection("drivers").doc(context.auth.uid);
    if (accept) {
      // Only the driver account the number belongs to can take up an
      // invitation sent to it (one account per number, phoneOwners.js).
      const secret = await privacy.privateRef(context.auth.uid).get();
      const mine = await driverRef.get();
      const s = secret.exists ? secret.data() : {};
      const d = mine.exists ? mine.data() : {};
      const number = toE164(s.phoneNumber || s.phone || d.phoneNumber ||
        d.phone);
      if (number) {
        const {rival} = await phoneOwners.rivalFor(context.auth.uid, number);
        if (rival) {
          throw new HttpsError("failed-precondition",
              "This number belongs to another driver account, so this " +
              "account can't join with it. Sign in with the account that " +
              "has this number, or ask the fleet to invite your other number.");
        }
      }
    }
    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(driverRef);
      const driver = snap.exists ? snap.data() : null;
      const invite = driver && driver.fleetInvite;
      if (!invite || !invite.fleetId) {
        throw new HttpsError("not-found", "This invitation has gone.");
      }
      const fleetRef = db.collection("fleets").doc(invite.fleetId);
      const fleetSnap = await tx.get(fleetRef);
      const secretSnap = await tx.get(privacy.privateRef(context.auth.uid));
      const contact = secretSnap.exists ? secretSnap.data() : {};
      const phone = toE164(contact.phoneNumber || contact.phone ||
        driver.phoneNumber || driver.phone);
      const inviteRef = phone ? db.collection("fleetInvites").doc(phone) : null;
      if (!accept || !fleetSnap.exists ||
          fleetSnap.data().status === "suspended") {
        tx.update(driverRef, {fleetInvite: FieldValue.delete()});
        if (inviteRef) tx.delete(inviteRef);
        return {joined: false};
      }
      if (driver.fleetId) {
        throw new HttpsError("failed-precondition",
            `You drive for ${driver.fleetName || "another fleet"}.`);
      }
      refuseIfRemoved(driver);
      // Invitations from before the kinds existed made company drivers.
      const type = invite.driverType === "self" ? "self" : "company";
      joinInTx(tx, driverRef, driver, invite.fleetId, fleetSnap.data(), type);
      if (inviteRef) tx.delete(inviteRef);
      return {joined: true, fleetName: fleetSnap.data().name,
        driverType: type};
    });
    return result;
  });

  /* The fleet approves or turns down a driver who asked to join. */
  out.decideFleetDriver = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const driverId = text(data && data.driverId, 128);
    const approve = data && data.approve === true;
    const type = approve ? chosenType(data.driverType) : null;
    const driverRef = db.collection("drivers").doc(driverId);
    let newlyApproved = false;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(driverRef);
      const driver = snap.exists ? snap.data() : null;
      if (!driver || !driver.fleetRequest ||
          driver.fleetRequest.fleetId !== me.fleetId) {
        throw new HttpsError("not-found", "No request from this driver.");
      }
      if (!approve) {
        tx.update(driverRef, {fleetRequest: FieldValue.delete()});
        return;
      }
      if (driver.fleetId) {
        throw new HttpsError("failed-precondition",
            "This driver has joined another fleet.");
      }
      refuseIfRemoved(driver);
      const approval = fleetApprovalFields(driver, me);
      joinInTx(tx, driverRef, driver, me.fleetId, me.fleet, type);
      if (approval.approved) {
        tx.update(driverRef, approval);
        newlyApproved = true;
      }
    });
    await sendPush([driverId], {
      title: !approve ? "Fleet request declined" : newlyApproved ?
        `${me.fleet.name} approved you` : `You joined ${me.fleet.name}`,
      body: !approve ? `${me.fleet.name} did not accept your request.` :
        (newlyApproved ? "You can now go online. " : "") +
          joinedText(type, me.fleet),
      channelId: "general",
    }).catch(() => null);
    return {ok: true, approved: newlyApproved};
  });

  /* The fleet approves the application of a driver already in it (one who
     accepted the fleet's invitation before TakeARoute or the fleet had
     checked their documents). */
  out.approveFleetDriver = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const driverId = text(data && data.driverId, 128);
    const driverRef = db.collection("drivers").doc(driverId);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(driverRef);
      const driver = snap.exists ? snap.data() : null;
      if (!driver || driver.fleetId !== me.fleetId) {
        throw new HttpsError("not-found", "Not one of your drivers.");
      }
      if (driver.approved === true) {
        throw new HttpsError("already-exists", "Already approved.");
      }
      tx.update(driverRef, fleetApprovalFields(driver, me));
    });
    await sendPush([driverId], {
      title: `${me.fleet.name} approved you`,
      body: "You can now go online and take jobs.",
      channelId: "general",
    }).catch(() => null);
    return {ok: true};
  });

  /* The fleet takes back a company driver it removed: they rejoin as a
     company driver and the suspension ends. */
  out.reinstateFleetDriver = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const driverId = text(data && data.driverId, 128);
    const driverRef = db.collection("drivers").doc(driverId);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(driverRef);
      const driver = snap.exists ? snap.data() : null;
      // Only a suspension this fleet made itself: never one by TakeARoute
      // (audit 13 Dec 2026, H3).
      if (!driver || driver.blockedKind !== "fleet_removed" ||
          driver.removedFromFleetId !== me.fleetId || !driver.blocked ||
          driver.blockedByFleet !== me.fleetId) {
        throw new HttpsError("not-found",
            "This driver is not waiting to be reinstated by you.");
      }
      if (driver.fleetId) {
        throw new HttpsError("failed-precondition",
            "This driver is in a fleet already.");
      }
      joinInTx(tx, driverRef, driver, me.fleetId, me.fleet, "company");
      tx.update(driverRef, {
        blocked: false, blockedReason: "", blockedByFleet: null,
        blockedKind: FieldValue.delete(),
        removedFromFleetId: FieldValue.delete(),
        removedFromFleetName: FieldValue.delete(),
        unblockedAt: new Date().toISOString(),
        unblockedBy: `${me.manager.name || me.manager.email || "Staff"}, ` +
          `${me.fleet.name} (reinstated)`,
      });
    });
    await sendPush([driverId], {
      title: `${me.fleet.name} reinstated you`,
      body: "Your driver account is active again. " +
        joinedText("company", me.fleet),
      channelId: "general",
    }).catch(() => null);
    return {ok: true};
  });

  /* The fleet invites a driver by phone number. A driver who already has an
     account sees it in the app at once; anyone else when they sign up. */
  out.inviteFleetDriver = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const phone = toE164(data && data.phone);
    if (!phone) {
      throw new HttpsError("invalid-argument",
          "Enter the driver's mobile number.");
    }
    const invite = {fleetId: me.fleetId, fleetName: me.fleet.name,
      driverType: chosenType(data.driverType),
      invitedAt: Timestamp.now(), invitedBy: me.uid};
    await db.collection("fleetInvites").doc(phone).set(
        Object.assign({phone}, invite));
    const found = await findDriversByPhone(phone);
    // More than one driver account with this number (from before numbers
    // were kept to one account): invite only the one it belongs to, and
    // tell the office so they can ask TakeARoute to sort out the rest.
    let matches = found;
    let duplicates = [];
    if (found.length > 1) {
      const keep = [];
      for (const doc of found) {
        const {rival} = await phoneOwners.rivalFor(doc.id, phone);
        if (!rival) keep.push(doc);
      }
      matches = keep.slice(0, 1);
      duplicates = found.map((doc) => doc.data().fullName ||
        [doc.data().firstName, doc.data().lastName].filter(Boolean).join(" ") ||
        "Driver");
    }
    let notified = 0;
    for (const doc of matches) {
      const d = doc.data();
      if (d.fleetId === me.fleetId) continue;
      await doc.ref.update({fleetInvite: invite});
      notified += await sendPush([doc.id], {
        title: `${me.fleet.name} invited you`,
        body: "Open TakeARoute to join their fleet.",
        channelId: "general",
      }).catch(() => 0);
    }
    return {existingAccount: found.length > 0, notified,
      duplicateAccounts: duplicates.length, duplicateNames: duplicates};
  });

  /* The fleet takes back an invitation nobody has answered yet. */
  out.withdrawFleetInvite = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const phone = toE164(data && data.phone);
    const ref = phone ? db.collection("fleetInvites").doc(phone) : null;
    const snap = ref ? await ref.get() : null;
    if (!snap || !snap.exists || snap.data().fleetId !== me.fleetId) {
      throw new HttpsError("not-found", "No invitation from you to that " +
        "number.");
    }
    await ref.delete();
    const matches = await findDriversByPhone(phone);
    await Promise.all(matches
        .filter((d) => (d.data().fleetInvite || {}).fleetId === me.fleetId)
        .map((d) => d.ref.update({fleetInvite: FieldValue.delete()})));
    return {ok: true};
  });

  /**
   * Driver accounts with this phone number, however it was typed.
   * @param {string} e164 Number in +44... form.
   * @return {Promise<Array>} Driver snapshots.
   */
  async function findDriversByPhone(e164) {
    const national = e164.startsWith("+44") ? "0" + e164.slice(3) : null;
    const forms = [e164, national, e164.replace("+", "")].filter(Boolean);
    const seen = new Map();
    // Phone sign-ins carry the number on the login itself.
    try {
      const user = await admin.auth().getUserByPhoneNumber(e164);
      const snap = await db.collection("drivers").doc(user.uid).get();
      if (snap.exists) seen.set(snap.id, snap);
    } catch (error) {
      // No login with that number.
    }
    for (const field of ["phoneNumber", "phone"]) {
      const snap = await db.collection("drivers")
          .where(field, "in", forms).get();
      snap.docs.forEach((d) => seen.set(d.id, d));
      // Numbers now live on the private record.
      const held = await db.collection("driverPrivate")
          .where(field, "in", forms).get();
      for (const d of held.docs) {
        const driver = await db.collection("drivers").doc(d.id).get();
        if (driver.exists) seen.set(driver.id, driver);
      }
    }
    return [...seen.values()];
  }

  /* A new driver account picks up an invitation waiting for its number. */
  const applyInviteForNumber = async (change, driverId) => {
    if (!change.after.exists) return null;
    const after = change.after.data();
    const before = change.before.exists ? change.before.data() : {};
    const phone = toE164(after.phoneNumber || after.phone);
    const beforePhone = toE164(before.phoneNumber || before.phone);
    if (!phone || phone === beforePhone) return null;
    const driverRef = db.collection("drivers").doc(driverId);
    const driverSnap = await driverRef.get();
    if (!driverSnap.exists || driverSnap.data().fleetId ||
        driverSnap.data().fleetInvite) {
      return null;
    }
    const invite = await db.collection("fleetInvites").doc(phone).get();
    if (!invite.exists) return null;
    // Not for a second account holding someone else's number.
    const {rival} = await phoneOwners.rivalFor(driverId, phone);
    if (rival) return null;
    const i = invite.data();
    await driverRef.update({fleetInvite: {fleetId: i.fleetId,
      fleetName: i.fleetName, driverType: i.driverType || "company",
      invitedAt: i.invitedAt, invitedBy: i.invitedBy || null}});
    return null;
  };
  out.applyFleetInviteOnSignup = functions.firestore
      .document("drivers/{driverId}")
      .onWrite((change, context) =>
        applyInviteForNumber(change, context.params.driverId));
  out.applyFleetInviteOnPrivateNumber = functions.firestore
      .document("driverPrivate/{driverId}")
      .onWrite((change, context) =>
        applyInviteForNumber(change, context.params.driverId));

  /**
   * Takes a driver out of their fleet; they drive independently from then
   * on. Not while they are on one of the fleet's jobs: it would be left
   * with a driver who no longer works for them.
   * @param {string} driverId Driver.
   * @param {Function} check Throws if the caller may not, given the
   *     driver's data.
   * @param {string} by Who did it, kept on the driver.
   * @param {Object=} opts {closing: true} when the whole fleet is closing.
   * @return {Promise<Object>} {fleetId, fleetName, type, restored}
   */
  async function takeOutOfFleet(driverId, check, by, opts = {}) {
    const driverRef = db.collection("drivers").doc(driverId);
    const first = await driverRef.get();
    const fleetId = first.exists ? first.data().fleetId : null;
    if (!fleetId) throw new HttpsError("not-found", "Not in a fleet.");
    check(first.data());
    const {docs, onJob} = await openFleetRides(fleetId, driverId);
    if (onJob) {
      throw new HttpsError("failed-precondition",
          "This driver is on one of the fleet's jobs. Try again once it " +
          "has ended, or cancel or resend the job first.");
    }

    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(driverRef);
      const driver = snap.exists ? snap.data() : null;
      if (!driver || driver.fleetId !== fleetId) {
        throw new HttpsError("aborted", "Their fleet changed. Try again.");
      }
      check(driver);
      const type = fleetTypeOf(driver);
      const own = ownMembershipFields(driver);
      // A suspension the fleet made ends with its say over the driver; one
      // by TakeARoute stays.
      const liftOwn = driver.blocked === true &&
        driver.blockedByFleet === fleetId;
      // A company driver drove the fleet's car, so leaving it does not make
      // them an independent driver: their driver account is suspended, and
      // the suspension is the fleet's. Only that fleet can reinstate them
      // (reinstateFleetDriver), with a TakeARoute admin as a backup
      // (setAccountSuspension). With this account they cannot join another
      // fleet; to drive elsewhere with their own car they delete it and
      // register again. Only self-employed drivers go on independently.
      // Their passenger account is untouched.
      const suspendNow = type === "company";
      const fleetName = driver.fleetName || "the fleet";
      // Suspended by TakeARoute already: that suspension stays as it is, so
      // the fleet can never lift it by reinstating them (audit 13 Dec 2026,
      // H3). Only the record of who removed them is added.
      const takeARouteBlock = driver.blocked === true &&
        driver.blockedByFleet !== fleetId;
      const blockFields = suspendNow && takeARouteBlock ? {
        removedFromFleetId: fleetId,
        removedFromFleetName: fleetName,
        status: "offline",
      } : suspendNow ? {
        blocked: true,
        blockedReason: opts.closing ? `${fleetName} has closed` :
          `Removed from ${fleetName}`,
        blockedKind: "fleet_removed",
        blockedAt: new Date().toISOString(),
        blockedBy: by,
        blockedByFleet: fleetId,
        removedFromFleetId: fleetId,
        removedFromFleetName: fleetName,
        status: "offline",
      } : liftOwn ? {
        blocked: false, blockedReason: "", blockedByFleet: null,
        blockedKind: FieldValue.delete(),
        unblockedAt: new Date().toISOString(),
        unblockedBy: `${driver.fleetName || "Fleet"} (left the fleet)`,
      } : {};
      tx.update(driverRef, Object.assign(blockFields, own.fields, {
        fleetId: null,
        fleetName: null,
        fleetDriverType: FieldValue.delete(),
        fleetLeftAt: FieldValue.serverTimestamp(),
        fleetLeftBy: by,
        lastFleetId: fleetId,
      }));
      return {fleetId, fleetName: driver.fleetName || "your fleet", type,
        restored: own.restored, suspended: suspendNow,
        coveredBefore: Boolean(driver.subscription &&
          driver.subscription.paymentMethod === "fleet")};
    });

    // Offers that were waiting for this driver go back to the office.
    await returnOffers(fleetId, driverId, docs);

    await sendPush([driverId], result.suspended ? {
      title: opts.closing ? `${result.fleetName} has closed` :
        `You were removed from ${result.fleetName}`,
      body: opts.closing ?
        "Your driver account is suspended. Please contact TakeARoute." :
        "Your driver account is suspended. Only " +
          `${result.fleetName} can reinstate it.`,
      channelId: "general",
    } : {
      title: `You left ${result.fleetName}`,
      body: result.type === "self" && !result.coveredBefore ?
        "You now drive independently. Nothing changes with your " +
          "membership or your wallet." :
        result.restored ?
          "You now drive independently. Your own membership is back on, " +
            "and card fares go to your wallet again." :
          "You now drive independently. Activate your membership in the " +
            "app to keep going online; card fares go to your wallet again.",
      channelId: "general",
    }).catch(() => null);
    return result;
  }

  /* The fleet lets one of its company drivers go. Self-employed drivers
     are TakeARoute's: the fleet can suspend them, not remove them. */
  out.removeFleetDriver = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const driverId = text(data && data.driverId, 128);
    const by = `${me.manager.name || me.manager.email || "Staff"}, ` +
      `${me.fleet.name} (fleet)`;
    const result = await takeOutOfFleet(driverId, (driver) => {
      if (driver.fleetId !== me.fleetId) {
        throw new HttpsError("not-found", "Not one of your drivers.");
      }
      if (fleetTypeOf(driver) === "self") {
        throw new HttpsError("permission-denied",
            "Self-employed drivers can only be removed by TakeARoute. You " +
            "can suspend them, or ask TakeARoute to remove them.");
      }
    }, by);
    return {ok: true, membershipRestored: result.restored,
      suspended: result.suspended};
  });

  /* A self-employed driver leaves their fleet. Company drivers ask their
     fleet, who let them go. */
  out.leaveFleet = functions.https.onCall(async (data, context) => {
    if (!context.auth) throw new HttpsError("unauthenticated", "Sign in.");
    const result = await takeOutOfFleet(context.auth.uid, (driver) => {
      if (fleetTypeOf(driver) !== "self") {
        throw new HttpsError("permission-denied",
            "You drive one of your fleet's cars. Ask your fleet to let " +
            "you go.");
      }
    }, "the driver");
    return {ok: true, membershipRestored: result.restored};
  });

  /* A TakeARoute admin takes any driver out of their fleet. */
  out.adminRemoveFleetDriver = functions.https.onCall(async (data, context) => {
    await assertAdmin(context);
    const driverId = text(data && data.driverId, 128);
    const result = await takeOutOfFleet(driverId, () => null,
        `${context.auth.token.email || "an admin"} (TakeARoute)`);
    return {ok: true, membershipRestored: result.restored,
      suspended: result.suspended};
  });

  /* ------------------------- deleting an account ----------------------
     The person deletes their own TakeARoute account in the app (Account >
     Delete my account; Google Play requires it). One account can be both
     a passenger and a driver, so both go. Removed: the sign-in, the
     passenger and driver records and what is under them (cards, saved
     places, documents), push tokens, location, wallet (only when empty),
     photos and uploaded documents, bank details on past payout records,
     account-detail change requests, the mobile of anyone they booked a
     ride for, and the email on their support reports (forgetLeftovers).
     Kept, as the business's books need them: rides, payments, payout
     amounts, and a fleet's own records (statements, contact cards). A
     fleet's invite to the number stays, so the person can sign up again
     with the same number and accept it.
     Refused while they are on a trip or have a trip booked, while money
     is in their wallet or a withdrawal is pending, and for fleet staff
     and admins, whose logins are managed elsewhere. Owing TakeARoute money
     (a negative wallet, unpaid membership) does not stop it: the stores and
     UK data law expect deletion to work regardless. What was owed is left
     for an admin in paymentAlerts. The Stripe customer and payout account
     go too; Stripe keeps its own payment records. */
  /* A phone still sending its position for a few seconds after the account
     was deleted re-creates an empty drivers/{id} (seen 15 Nov 2026). With
     no sign-in behind it and nothing that identifies a person, it is
     removed, with the public location it may have left. */
  out.removeStrayDriverRecord = functions.firestore.document("drivers/{id}")
      .onCreate(async (snap, context) => {
        const d = snap.data() || {};
        if (d.fullName || d.firstName || d.phoneNumber || d.phone ||
            d.onboardingStep || d.approved === true || d.fleetId) {
          return null;
        }
        try {
          await admin.auth().getUser(context.params.id);
          return null;
        } catch (e) {
          if (e.code !== "auth/user-not-found") throw e;
        }
        await snap.ref.delete();
        await db.collection("driverLocations").doc(context.params.id)
            .delete().catch(() => null);
        await db.collection("nearbyCars").doc(nearbyCarId(context.params.id))
            .delete().catch(() => null);
        console.log("Removed stray driver record", context.params.id);
        return null;
      });

  /**
   * Keeps a deleted account's membership payments in membershipPayments.
   * @param {string} uid Account being deleted.
   * @param {?string} phoneHash Hash of their number (links a new sign-up).
   * @return {Promise<void>}
   */
  async function keepMembershipPayments(uid, phoneHash) {
    const records = db.collection("membershipPayments");
    const [kept, tx] = await Promise.all([
      records.where("driverId", "==", uid).get(),
      db.collection("driverWallets").doc(uid).collection("transactions")
          .where("type", "in", ["subscription_deduction",
            "subscription_card_payment"]).get(),
    ]);
    const have = new Set(kept.docs.map((d) => d.get("walletTransactionId"))
        .filter(Boolean));
    const batch = db.batch();
    kept.docs.forEach((d) => batch.update(d.ref, {accountDeleted: true,
      phoneHash: d.get("phoneHash") || phoneHash || null}));
    tx.docs.filter((d) => !have.has(d.id)).forEach((d) => {
      const t = d.data();
      const card = t.type === "subscription_card_payment";
      const id = card && t.paymentIntentId ? `pi_${t.paymentIntentId}` :
        `wallet_${d.id}`;
      batch.set(records.doc(id), {
        driverId: uid,
        phoneHash: phoneHash || null,
        amount: Math.abs(Number(card ? t.cardAmount : t.amount) || 0),
        plan: t.plan || null,
        periodStart: t.periodStart || null,
        periodEnd: t.periodEnd || null,
        method: card ? "card" : "wallet",
        paymentIntentId: t.paymentIntentId || null,
        walletTransactionId: d.id,
        accountDeleted: true,
        createdAt: t.createdAt || FieldValue.serverTimestamp(),
      }, {merge: true});
    });
    await batch.commit();
  }

  /* Trips that are booked or under way, as the passenger and as the
     driver, and payouts that have finished one way or another. */
  const RIDER_OPEN_TRIPS = ["searching", "scheduled", "dispatching",
    "accepted", "arrived", "ongoing"];
  const DRIVER_OPEN_TRIPS = ["accepted", "arrived", "ongoing"];
  const PAYOUT_DONE = ["completed", "rejected", "failed", "cancelled",
    "canceled", "paid"];

  /**
   * Everything deleting an account depends on, read in one go.
   * @param {string} uid Account.
   * @return {Promise<Object>} Snapshots, trips and wallet balance.
   */
  async function loadAccount(uid) {
    const refs = {
      driver: db.collection("drivers").doc(uid),
      rider: db.collection("riders").doc(uid),
      wallet: db.collection("driverWallets").doc(uid),
    };
    const [driverSnap, riderSnap, walletSnap, managerSnap, adminSnap,
      asRider, asDriver, payouts] = await Promise.all([
      refs.driver.get(), refs.rider.get(), refs.wallet.get(),
      db.collection("fleetManagers").doc(uid).get(),
      db.collection("admins").doc(uid).get(),
      db.collection("rides").where("riderId", "==", uid).get(),
      db.collection("rides").where("driverId", "==", uid).get(),
      db.collection("driverPayouts").where("driverId", "==", uid).get(),
    ]);
    const balance = walletSnap.exists ?
      Number(walletSnap.data().availableBalance) || 0 : 0;
    return {uid, refs, driverSnap, riderSnap, walletSnap, managerSnap,
      adminSnap, asRider, asDriver, payouts, balance,
      driver: driverSnap.exists ? driverSnap.data() : null,
      rider: riderSnap.exists ? riderSnap.data() : null};
  }

  /**
   * What stops this account being deleted, most serious first. The person
   * deleting their own account is spoken to ("you"); an admin is told
   * about "them". Only a blocker marked canForce may be overridden, and
   * only by an admin (adminDeleteAccount).
   * @param {Object} acct From loadAccount.
   * @param {boolean} byAdmin Worded for an admin.
   * @return {Array<Object>} {key, message, canForce}
   */
  function deleteBlockers(acct, byAdmin) {
    const found = [];
    const openTrip = (snap, statuses) => snap.docs.some((d) =>
      statuses.includes(d.data().status));
    // Fleet staff and admin logins are managed in the fleet portal and the
    // admins list; deleting one from here would lock a firm out.
    if (acct.managerSnap.exists || acct.adminSnap.exists) {
      found.push({key: "staff_login", canForce: false, message: byAdmin ?
        "This login is also fleet staff or a TakeARoute admin. Remove " +
        "that role first, then delete the account." :
        "This number is also a fleet or TakeARoute staff login, so it " +
        "can't be deleted from the app. Please contact TakeARoute."});
    }
    // A trip under way or booked would be left without its passenger or
    // driver, so this is never overridden: finish or cancel it first.
    if (openTrip(acct.asRider, RIDER_OPEN_TRIPS) ||
        openTrip(acct.asDriver, DRIVER_OPEN_TRIPS)) {
      found.push({key: "open_trip", canForce: false, message: byAdmin ?
        "They have a trip booked or in progress. Let it finish or " +
        "cancel it, then delete the account." :
        "You have a trip booked or in progress. Finish or cancel it, " +
        "then delete your account."});
    }
    // Money TakeARoute owes them. An admin may delete anyway (say it was
    // paid by hand, or is a few pence): the amount is kept on the archive
    // record and left for the Payments page as an alert.
    if (acct.balance > 0) {
      found.push({key: "wallet_balance", canForce: true, message: byAdmin ?
        `They still have ${acct.balance.toFixed(2)} in their wallet. Pay ` +
        "it out first, or delete anyway and settle it by hand." :
        `You still have ${acct.balance.toFixed(2)} in your wallet. ` +
        "Withdraw it first, or contact TakeARoute."});
    }
    // A withdrawal still on its way: deleting would strip the bank details
    // it is being paid to, so this is never overridden.
    if (acct.payouts.docs.some((d) =>
      !PAYOUT_DONE.includes(d.data().status))) {
      found.push({key: "payout_pending", canForce: false, message: byAdmin ?
        "A withdrawal to their bank is still being paid. Pay or turn it " +
        "down on the Payments page first." :
        "A withdrawal is still being paid. Delete your account once it " +
        "has arrived."});
    }
    return found;
  }

  /**
   * Personal details a deleted account leaves outside its own records:
   * account-detail change requests (bank details, address), the mobile of
   * someone they booked a ride for (rides/{id}/contact/passenger), and the
   * email on their support reports. The reports themselves stay, as
   * safety and dispute records, marked as from a deleted account; so do
   * rides, chats on them and cancellation records (the books).
   * @param {string} uid Account being deleted.
   * @param {string} tag Name for the logs.
   * @return {Promise<void>}
   */
  async function forgetLeftovers(uid, tag) {
    const step = (what, p) => p.catch((e) =>
      console.error(tag, what, uid, e.message));
    await step("changeRequests", db.collection("changeRequests")
        .where("driverId", "==", uid).get()
        .then((s) => Promise.all(s.docs.map((d) => d.ref.delete()))));
    await step("ride contacts", db.collection("rides")
        .where("riderId", "==", uid).select().get()
        .then((s) => Promise.all(s.docs.map((d) =>
          d.ref.collection("contact").doc("passenger").delete()))));
    await step("reports", db.collection("reports")
        .where("reporterId", "==", uid).get()
        .then((s) => Promise.all(s.docs.map((d) =>
          d.ref.update({reporterEmail: "", reporterDeleted: true})))));
  }

  /**
   * Removes the account once deleteBlockers has let it through: see the
   * notes at the top of this section for what goes and what is kept.
   * Shared by the person's own delete and an admin's.
   * @param {Object} acct From loadAccount.
   * @param {string} tag Name for the logs ("deleteMyAccount" etc.).
   * @return {Promise<void>}
   */
  async function wipeAccount(acct, tag) {
    const {uid, refs, driver, rider, walletSnap, payouts, balance} = acct;
    // A fleet driver's waiting offers go back to the office first.
    if (driver && driver.fleetId) {
      const {docs} = await openFleetRides(driver.fleetId, uid);
      await returnOffers(driver.fleetId, uid, docs);
    }

    for (const d of payouts.docs) {
      if (d.data().bankDetails) {
        await d.ref.update({bankDetails: FieldValue.delete(),
          driverDeleted: true});
      }
    }
    const debt = Number(driver && driver.subscription &&
      driver.subscription.debtAmount) || 0;
    if (balance < 0 || debt > 0) {
      await paymentAlerts.raise("account_deleted_owing", uid, {
        title: "Account deleted while owing money",
        detail: `Negative wallet ${Math.max(0, -balance).toFixed(2)}, ` +
          `unpaid membership ${debt.toFixed(2)}.`,
        amount: Math.round((Math.max(0, -balance) + debt) * 100) / 100,
        driverId: uid, fleetId: (driver && driver.fleetId) || null,
      });
    }
    // Read before the records holding the number are deleted.
    const phoneHash = deps.membershipPhoneHash(
        await deps.phoneFor("drivers", uid).catch(() => null));
    const stripeIds = {
      customer: rider ? rider.stripeCustomerId : null,
      accounts: [...new Set([driver && driver.payoutAccountId,
        driver && driver.stripeAccountId].filter(Boolean))],
    };

    for (const ref of [refs.driver, refs.rider,
      db.collection("users").doc(uid),
      db.collection("pushTokens").doc(uid),
      db.collection("driverLocations").doc(uid),
      db.collection("nearbyCars").doc(nearbyCarId(uid)),
      privacy.privateRef(uid), privacy.filesRef(uid),
      db.collection("riderPublic").doc(uid)]) {
      await db.recursiveDelete(ref);
    }
    await forgetLeftovers(uid, tag);
    // Membership payments outlive the account (membershipPayments, see
    // index.js): copy any the wallet holds that are not recorded yet
    // (paid before records were kept), then mark them all as from a
    // deleted account. They keep no name or number, only the phone hash.
    await keepMembershipPayments(uid, phoneHash);
    // Invite-a-friend code, profile and unspent ride credit (referrals.js).
    if (deps.forgetReferrals) {
      await deps.forgetReferrals(uid).catch((e) =>
        console.error(tag, "referrals", uid, e.message));
    }
    if (walletSnap.exists) await db.recursiveDelete(refs.wallet);
    try {
      const bucket = admin.storage().bucket();
      await Promise.all(["drivers", "riders"].map((p) =>
        bucket.deleteFiles({prefix: `${p}/${uid}/`})));
    } catch (e) {
      console.error(tag, "storage", uid, e.message);
    }
    try {
      const {customer, accounts} = stripeIds;
      if (customer) await deps.stripe.customers.del(customer);
      for (const id of accounts) await deps.stripe.accounts.del(id);
    } catch (e) {
      console.error(tag, "stripe", uid, e.message);
      await paymentAlerts.raise("stripe_cleanup_failed", uid, {
        title: "Deleted account left behind in Stripe",
        detail: `${stripeIds.customer || "no customer"}, ` +
          `${stripeIds.accounts.join(", ") || "no accounts"}: ` +
          String(e.message).slice(0, 200),
        driverId: uid,
      });
    }
    await admin.auth().deleteUser(uid).catch((e) => {
      if (e.code !== "auth/user-not-found") throw e;
    });
    console.log(tag, uid, driver ? "driver" : "",
        driver && driver.fleetId ? `fleet ${driver.fleetId}` : "");
  }

  const callsWithStripe = functions.runWith({secrets: STRIPE_SECRETS}).https;
  out.deleteMyAccount = callsWithStripe.onCall(async (data, context) => {
    if (!context.auth) throw new HttpsError("unauthenticated", "Sign in.");
    const acct = await loadAccount(context.auth.uid);
    const [first] = deleteBlockers(acct, false);
    if (first) throw new HttpsError("failed-precondition", first.message);
    // No archive record here: the person asked for their data to go (UK
    // GDPR right to erasure), so only what the books need is kept.
    await wipeAccount(acct, "deleteMyAccount");
    return {ok: true};
  });

  /* ----------------- an admin deletes a driver or passenger --------------
     For drivers and passengers TakeARoute no longer wants on the platform.
     The account goes exactly as with the person's own delete (wipeAccount:
     sign-in, profiles, documents, wallet, Stripe), and is refused for the
     same reasons, worded for the admin. Trips stay where they are, still
     keyed by riderId/driverId, so the history and the books are whole.

     Before anything is removed, archivedAccounts/{uid} keeps who they were,
     so old trips can still show a name and a complaint or licensing query
     can be answered: role, name, phone, email, the car (make, model,
     registration, class), fleet, approval state, rating, trip counts, when
     they joined, and who deleted them, when and why. Admins read it; no app
     or dashboard writes it (firestore.rules).

     Data minimisation (UK GDPR art. 5(1)(c)): only what is needed to say
     who did a trip is archived. Never copied: bank details, National
     Insurance number, date of birth, home address, emergency contact,
     document images or links, licence numbers, payout or Stripe ids, saved
     places, push tokens. Ride ids are not copied either: the rides hold the
     uid, and the archive is found by it.

     force: true overrides only a blocker marked canForce in deleteBlockers,
     today just money left in their wallet. The amount is written on the
     archive record and raised as a payment alert so it is settled by hand.
     A trip booked or under way, a withdrawal on its way, and fleet staff or
     admin logins are never overridden. */
  out.adminDeleteAccount = callsWithStripe.onCall(async (data, context) => {
    await assertAdmin(context);
    const uid = text(data && data.uid, 128);
    const role = data && data.role;
    const reason = text(data && data.reason, 300);
    const force = Boolean(data && data.force === true);
    if (!uid) throw new HttpsError("invalid-argument", "Which account?");
    if (role !== "driver" && role !== "rider") {
      throw new HttpsError("invalid-argument",
          "Say whether this is a driver or a passenger.");
    }
    if (reason.length < 3) {
      throw new HttpsError("invalid-argument",
          "Give a reason for deleting the account.");
    }
    if (uid === context.auth.uid) {
      throw new HttpsError("failed-precondition",
          "You can't delete your own admin login here.");
    }
    const acct = await loadAccount(uid);
    if (!(role === "driver" ? acct.driver : acct.rider)) {
      throw new HttpsError("not-found", role === "driver" ?
        "No such driver." : "No such passenger.");
    }
    const blockers = deleteBlockers(acct, true);
    const stop = blockers.find((b) => !force || !b.canForce);
    if (stop) {
      throw new HttpsError("failed-precondition", stop.message,
          {reason: stop.key, canForce: stop.canForce});
    }
    const forced = blockers.map((b) => b.key);

    const archiveRef = db.collection("archivedAccounts").doc(uid);
    const existing = await archiveRef.get();
    // A second go after a delete that stopped half-way keeps the first
    // record: by now some of the details it was built from may be gone.
    if (!existing.exists) {
      await archiveRef.set(await archiveRecord(acct, role, reason, forced,
          context));
    }
    if (forced.includes("wallet_balance")) {
      await paymentAlerts.raise("account_deleted_in_credit", uid, {
        title: "Account deleted with money in the wallet",
        detail: `An admin deleted the account with ` +
          `${acct.balance.toFixed(2)} still owed to them. Pay it by hand.`,
        amount: Math.round(acct.balance * 100) / 100,
        driverId: uid,
        fleetId: (acct.driver && acct.driver.fleetId) || null,
      });
    }
    await wipeAccount(acct, "adminDeleteAccount");
    await archiveRef.update({status: "deleted",
      deletedAt: FieldValue.serverTimestamp()});
    return {ok: true, archived: true, forced};
  });

  /**
   * The archive record for an account an admin is deleting. See the notes
   * above adminDeleteAccount for what is kept and what is left out.
   * @param {Object} acct From loadAccount.
   * @param {string} role "driver" or "rider", the side being deleted.
   * @param {string} reason The admin's reason.
   * @param {Array<string>} forced Blockers the admin overrode.
   * @param {Object} context Callable context (the admin).
   * @return {Promise<Object>} Record for archivedAccounts/{uid}.
   */
  async function archiveRecord(acct, role, reason, forced, context) {
    const {uid, driver, rider} = acct;
    const [privateSnap, user, adminSnap, fleetSnap] = await Promise.all([
      privacy.privateRef(uid).get(),
      admin.auth().getUser(uid).catch(() => null),
      db.collection("admins").doc(context.auth.uid).get(),
      driver && driver.fleetId ?
        db.collection("fleets").doc(driver.fleetId).get() : null,
    ]);
    // Only the phone and email are read from the private record; nothing
    // else on it is copied.
    const secret = privateSnap.exists ? privateSnap.data() : {};
    const nameOf = (p) => !p ? "" : String(p.fullName ||
      [p.firstName, p.lastName].filter(Boolean).join(" ") ||
      p.displayName || p.name || "").trim();
    const name = (role === "driver" ? nameOf(driver) || nameOf(rider) :
      nameOf(rider) || nameOf(driver)) || (user && user.displayName) || "";
    const phone = toE164(secret.phoneNumber || secret.phone ||
      (driver && (driver.phoneNumber || driver.phone)) ||
      (rider && (rider.phoneNumber || rider.phone)) ||
      (user && user.phoneNumber)) || null;
    const email = secret.email || (driver && driver.email) ||
      (rider && rider.email) || (user && user.email) || null;
    const by = adminSnap.exists ? adminSnap.data() : {};
    const count = (snap, status) => snap.docs.filter((d) =>
      !status || d.data().status === status).length;
    const joined = user && user.metadata && user.metadata.creationTime ?
      Timestamp.fromDate(new Date(user.metadata.creationTime)) :
      (driver && driver.createdAt) || (rider && rider.createdAt) || null;
    const side = role === "driver" ? driver : rider;
    const rating = side && side.rating != null ? Number(side.rating) : NaN;
    return {
      uid, role,
      roles: [driver && "driver", rider && "rider"].filter(Boolean),
      name, phone, email,
      vehicle: driver ? {
        makeModel: driver.makeModel || [driver.vehicleMake || driver.make,
          driver.vehicleModel || driver.model].filter(Boolean).join(" ") ||
          null,
        registration: driver.registrationNumber || driver.plateNumber ||
          null,
        type: driver.vehicleType || null,
        colour: driver.vehicleColor || null,
      } : null,
      fleetId: (driver && driver.fleetId) || null,
      fleetName: (driver && driver.fleetName) ||
        (fleetSnap && fleetSnap.exists ? fleetSnap.data().name : null) ||
        null,
      // "company" or "self" (self-employed), as joinInTx sets it.
      driverType: (driver && driver.fleetDriverType) || null,
      approval: driver ? {
        approved: driver.approved === true,
        onboardingStatus: driver.onboardingStatus ||
          (driver.approved ? "approved" : "pending"),
        onboardingComplete: driver.onboardingComplete === true,
        blocked: driver.blocked === true,
      } : null,
      riderBlocked: rider ? rider.blocked === true : null,
      rating: Number.isFinite(rating) ? rating : null,
      ratingCount: side && Number(side.ratingCount) || 0,
      trips: {
        asDriver: count(acct.asDriver),
        completedAsDriver: count(acct.asDriver, "completed"),
        asRider: count(acct.asRider),
        completedAsRider: count(acct.asRider, "completed"),
      },
      walletBalance: acct.walletSnap.exists ?
        Math.round(acct.balance * 100) / 100 : null,
      forced,
      createdAt: joined,
      deletedAt: FieldValue.serverTimestamp(),
      deletedBy: {
        uid: context.auth.uid,
        name: by.name || null,
        email: by.email || context.auth.token.email || null,
      },
      reason,
      status: "deleting",
    };
  }

  /* A fleet's plan changes (the admin dashboard writes fleets/{id}
     directly): self-employed drivers' memberships follow it. Onto a flat
     monthly plan the fleet takes them over; back to per driver, each gets
     their own membership back (or activates one). Company drivers follow
     it the same way (fleetCovers). */
  out.syncFleetPlanMemberships = functions.firestore
      .document("fleets/{fleetId}")
      .onUpdate(async (change, context) => {
        const before = change.before.data() || {};
        const after = change.after.data() || {};
        const wasMonthly = before.billingPlan === "monthly";
        const isMonthly = after.billingPlan === "monthly";
        if (wasMonthly === isMonthly) return null;
        const fleetId = context.params.fleetId;
        // Onto the monthly plan: paid at the start, so due now (the daily
        // billing run takes it).
        if (isMonthly) {
          await change.after.ref.update({nextBillingDate: Timestamp.now()})
              .catch(() => null);
        }
        const snap = await db.collection("drivers")
            .where("fleetId", "==", fleetId).get();
        const told = [];
        for (const d of snap.docs) {
          const changed = await db.runTransaction(async (tx) => {
            const fresh = await tx.get(d.ref);
            const driver = fresh.data();
            if (!driver || driver.fleetId !== fleetId) return false;
            const paidByFleet = Boolean(driver.subscription &&
              driver.subscription.paymentMethod === "fleet");
            if (isMonthly === paidByFleet) return false;
            tx.update(d.ref, isMonthly ?
              fleetPaysFields(driver, fleetId, after.name) :
              ownMembershipFields(driver).fields);
            return true;
          });
          if (changed) told.push(d.id);
        }
        if (told.length) {
          await sendPush(told, isMonthly ? {
            title: `${after.name || "Your fleet"} now pays your membership`,
            body: "You no longer pay it yourself.",
            channelId: "general",
          } : {
            title: "Your membership is your own again",
            body: `${after.name || "Your fleet"} no longer pays it. Check ` +
              "Membership in the app.",
            channelId: "general",
          }).catch(() => null);
        }
        console.log("syncFleetPlanMemberships", fleetId,
            isMonthly ? "monthly" : "per_driver", told.length);
        return null;
      });

  /* A TakeARoute admin changes a fleet driver between company car and
     self-employed; membership and earnings follow from the next trip. */
  out.setFleetDriverType = functions.https.onCall(async (data, context) => {
    await assertAdmin(context);
    const driverId = text(data && data.driverId, 128);
    const type = chosenType(data && data.driverType);
    const driverRef = db.collection("drivers").doc(driverId);
    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(driverRef);
      const driver = snap.exists ? snap.data() : null;
      if (!driver || !driver.fleetId) {
        throw new HttpsError("not-found", "Not in a fleet.");
      }
      if (fleetTypeOf(driver) === type && driver.fleetDriverType === type) {
        return {changed: false, fleetName: driver.fleetName};
      }
      const fleetSnap = await tx.get(db.collection("fleets")
          .doc(driver.fleetId));
      const covered = fleetCovers(type, fleetSnap.data());
      const fields = covered ?
        fleetPaysFields(driver, driver.fleetId, driver.fleetName) :
        ownMembershipFields(driver).fields;
      tx.update(driverRef, Object.assign(fields, {fleetDriverType: type}));
      return {changed: fleetTypeOf(driver) !== type,
        fleetName: driver.fleetName, covered};
    });
    if (result.changed) {
      await sendPush([driverId], {
        title: type === "company" ? "You are now a company driver" :
          "You are now self-employed in your fleet",
        body: type === "company" ?
          `${result.fleetName || "Your fleet"} now receives your card ` +
            (result.covered ? "earnings and pays your membership." :
              "earnings. You still pay your own membership.") :
          (result.covered ?
            "Card fares now go to your wallet. Your fleet still pays " +
              "your membership." :
            "Card fares now go to your wallet, and you pay your own " +
              "membership."),
        channelId: "general",
      }).catch(() => null);
    }
    return {ok: true, changed: result.changed};
  });

  /* A fleet's owner or operator suspends one of their drivers (or lifts
     it). It is the same block TakeARoute admins use (drivers/{id}.blocked),
     so the app shows "Account suspended" and no job reaches them; it is
     marked as the fleet's, and the fleet can only lift its own. What is
     owed between the fleet and the driver is for them to settle. */
  out.suspendFleetDriver = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const driverId = text(data && data.driverId, 128);
    const suspend = !(data && data.suspend === false);
    const reason = text(data && data.reason, 200);
    const driverRef = db.collection("drivers").doc(driverId);

    const {docs, onJob} = await openFleetRides(me.fleetId, driverId);
    if (suspend && onJob) {
      throw new HttpsError("failed-precondition",
          "This driver is on one of your jobs. Suspend them once it has " +
          "ended, or cancel or resend the job first.");
    }
    const by = `${me.manager.name || me.manager.email || "Staff"}, ` +
      `${me.fleet.name} (fleet)`;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(driverRef);
      const driver = snap.exists ? snap.data() : null;
      if (!driver || driver.fleetId !== me.fleetId) {
        throw new HttpsError("not-found", "Not one of your drivers.");
      }
      if (suspend) {
        if (driver.blocked === true) {
          throw new HttpsError("already-exists", "Already suspended.");
        }
        tx.update(driverRef, {
          blocked: true, blockedReason: reason,
          blockedAt: new Date().toISOString(),
          blockedBy: by,
          blockedByFleet: me.fleetId, status: "offline",
        });
      } else {
        if (driver.blocked !== true) {
          throw new HttpsError("failed-precondition", "Not suspended.");
        }
        if (driver.blockedByFleet !== me.fleetId) {
          throw new HttpsError("permission-denied",
              "TakeARoute suspended this driver. Please contact TakeARoute.");
        }
        tx.update(driverRef, {
          blocked: false, blockedReason: "", blockedByFleet: null,
          unblockedAt: new Date().toISOString(),
          unblockedBy: by,
        });
      }
    });
    if (suspend) await returnOffers(me.fleetId, driverId, docs);
    await tellSuspension(driverId, suspend, reason, me.fleet.name);
    return {ok: true, suspended: suspend};
  });

  /* A TakeARoute admin suspends an account (driver and passenger records
     alike) or lifts it, and the person is told. */
  /* A TakeARoute admin gives a chosen driver the paid membership for free,
     or takes it back. No end date and nothing charged while it is on: the
     renewal jobs only look at drivers with a due date. What they had before
     is kept and comes back when it is turned off. A driver whose fleet pays
     is left to the fleet. */
  out.adminSetDriverMembership = functions.https.onCall(
      async (data, context) => {
        await assertAdmin(context);
        const driverId = text(data && data.driverId, 128);
        const granted = Boolean(data && data.granted === true);
        const ref = db.collection("drivers").doc(driverId || "-");
        const by = context.auth.token.email || "an admin";
        const changed = await db.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          if (!snap.exists) {
            throw new HttpsError("not-found", "Driver not found.");
          }
          const driver = snap.data();
          const sub = driver.subscription || null;
          const isGranted = Boolean(sub &&
            sub.paymentMethod === "admin_granted");
          if (granted === isGranted) return false;
          if (!granted && sub.grantReason === "membership_off") {
            throw new HttpsError("failed-precondition",
                "Membership is switched off for every driver. Switch it " +
                "on in Settings > Driver subscription.");
          }
          if (granted) {
            if (driver.approved !== true) {
              throw new HttpsError("failed-precondition",
                  "Approve this driver first.");
            }
            if (sub && sub.paymentMethod === "fleet") {
              throw new HttpsError("failed-precondition",
                  "This driver's fleet already pays their membership.");
            }
            tx.update(ref, {
              subscription: {
                status: "active", tier: "granted", amount: 0,
                paymentMethod: "admin_granted", debtAmount: 0,
                lastPaidAt: FieldValue.serverTimestamp(), graceUntil: null,
                nextBillingDate: null, grantedBy: by,
                activatedAt: FieldValue.serverTimestamp(),
              },
              subscriptionBeforeGrant: sub || FieldValue.delete(),
              onboardingComplete: true,
            });
            return true;
          }
          const before = driver.subscriptionBeforeGrant;
          const restore = before &&
            ["active", "past_due", "suspended"].includes(before.status);
          tx.update(ref, {
            subscription: restore ? before : FieldValue.delete(),
            subscriptionBeforeGrant: FieldValue.delete(),
          });
          return true;
        });
        if (changed) {
          await sendPush([driverId], granted ? {
            title: "Your membership is active",
            body: "TakeARoute has given you the driver membership. " +
              "There is nothing to pay.",
            channelId: "general",
          } : {
            title: "Your membership has changed",
            body: "Your free membership has ended. Open Membership in " +
              "the app to carry on.",
            channelId: "general",
          }).catch(() => null);
        }
        return {ok: true, granted, changed};
      });

  out.setAccountSuspension = functions.https.onCall(async (data, context) => {
    await assertAdmin(context);
    const uid = text(data && data.uid, 128);
    const suspend = !(data && data.suspend === false);
    const reason = text(data && data.reason, 200);
    const adminSnap = await db.collection("admins").doc(context.auth.uid)
        .get();
    const who = (adminSnap.data() || {}).email || context.auth.token.email ||
      "an admin";
    let found = 0;
    for (const coll of ["drivers", "riders"]) {
      const ref = db.collection(coll).doc(uid);
      const snap = await ref.get();
      if (!snap.exists) continue;
      found++;
      await ref.update(suspend ? Object.assign({
        blocked: true, blockedReason: reason,
        blockedAt: new Date().toISOString(), blockedBy: who,
        blockedByFleet: null, blockedKind: FieldValue.delete(),
      }, coll === "drivers" ? {status: "offline"} : {}) : {
        blocked: false, blockedReason: "", blockedByFleet: null,
        blockedKind: FieldValue.delete(),
        removedFromFleetId: FieldValue.delete(),
        removedFromFleetName: FieldValue.delete(),
        unblockedAt: new Date().toISOString(), unblockedBy: who,
      });
    }
    if (!found) throw new HttpsError("not-found", "No such account.");
    await tellSuspension(uid, suspend, reason, "TakeARoute");
    return {ok: true, suspended: suspend};
  });

  /* --------------------------- phone bookings ------------------------ */

  /* ---------------------- callers who also use the app ---------------------
     The phone number is the key. A caller whose number is on a passenger
     account is linked on their contact card (riderId, appUser). The card
     then shows it, phone bookings for them carry customer.riderId, and
     they get their phone booking's progress in the app (notifyAppCaller).
     Their passenger account is never changed. */

  /**
   * The passenger account with this phone number, if any.
   * @param {string} e164 Number in +44... form.
   * @return {Promise<?Object>} {uid, name, currentRideId}
   */
  async function findRiderByPhone(e164) {
    let uid = null;
    try {
      uid = (await admin.auth().getUserByPhoneNumber(e164)).uid;
    } catch (error) {
      // No phone sign-in with that number; try the number on file.
    }
    let snap = uid ? await db.collection("riders").doc(uid).get() : null;
    if (!snap || !snap.exists) {
      const national = e164.startsWith("+44") ? "0" + e164.slice(3) : null;
      const forms = [e164, national].filter(Boolean);
      for (const field of ["phoneNumber", "phone"]) {
        const found = await db.collection("riders")
            .where(field, "in", forms).limit(1).get();
        if (!found.empty) {
          snap = found.docs[0];
          break;
        }
      }
    }
    if (!snap || !snap.exists) return null;
    const r = snap.data();
    return {uid: snap.id, name: r.fullName || r.name || "",
      currentRideId: r.currentRideId || null};
  }

  /* BOOKING IN PROGRESS (M&S, Dec 2026): "if a customer has booked a job
     ... and then calls the operator, can the job pop up showing booking in
     progress under that number". The live jobs for a number, shown when it
     rings and on the booking form, so the office does not have to search.
     Who sees what, as for customer history (fleetCustomerHistory):
     - an office always sees its own jobs;
     - the national desk sees every office's;
     - a fleet also sees the national desk's (never another fleet's).
     Only what the panel shows is sent: no prices, no notes. */
  const LIVE_JOBS = ["payment_pending", "scheduled", "dispatching",
    "searching", "accepted", "arrived", "ongoing"];

  /**
   * A driver as the office tells a caller about them.
   * @param {?string} driverId Driver uid.
   * @return {Promise<?Object>} {name, car}
   */
  async function driverForCaller(driverId) {
    if (!driverId) return null;
    const snap = await db.collection("drivers").doc(driverId).get()
        .catch(() => null);
    if (!snap || !snap.exists) return null;
    const d = snap.data();
    const name = passengerName(d, "Driver");
    const car = [d.vehicleColor, d.makeModel, d.registrationNumber ?
      String(d.registrationNumber).toUpperCase() : null]
        .filter(Boolean).join(" ");
    return {name, car};
  }

  /**
   * A live job as the booking-in-progress panel shows it.
   * @param {string} id Ride id.
   * @param {Object} r Ride data.
   * @param {Object} me The office asking.
   * @return {Promise<Object>} Panel row.
   */
  async function liveJobRow(id, r, me) {
    const own = r.fleetId === me.fleetId;
    return {
      id, own, app: r.source !== "phone",
      status: r.status || "",
      fleetName: r.source === "phone" ? (r.fleetName || "") : "",
      bookedVia: r.bookedVia || null,
      pickup: (r.pickupLocation || {}).address || "",
      dropoff: endAddress(r),
      pickupAt: toMillis(r.pickupAt) ||
        (typeof r.pickupAt === "string" ? r.pickupAt : null),
      createdAt: toMillis((r.timestamps || {}).createdAt),
      driver: await driverForCaller(r.driverId),
    };
  }

  /**
   * The live phone jobs for a number that this office may see.
   * @param {Object} me The office asking.
   * @param {string} phone E.164.
   * @return {Promise<Array>} Panel rows.
   */
  async function liveJobsForNumber(me, phone) {
    const found = (await contactsLib.ridesForNumber(phone,
        {newest: true, limit: 40}))
        .filter((r) => LIVE_JOBS.includes(r.data.status)).slice(0, 20);
    if (!found.length) return [];
    const desk = isNationalDesk(me.fleet);
    let desks = new Set();
    if (!desk) {
      const d = await db.collection("fleets")
          .where("nationalDesk", "==", true).get();
      desks = new Set(d.docs.map((f) => f.id));
    }
    const seen = found.filter(({data: r}) =>
      r.fleetId === me.fleetId || desk || desks.has(r.fleetId));
    return Promise.all(seen.map(({id, data}) => liveJobRow(id, data, me)));
  }

  /* The booking form and the ringing phone ask this for a number: is the
     caller an app passenger (links their card), are they on an app trip
     right now, and which phone bookings for them are still live. */
  out.fleetLookupCaller = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const phone = toE164(data && data.phone);
    if (!phone) return {appUser: false, liveJobs: []};
    // Audit 13 Dec 2026, M3: a limit per staff login, so numbers cannot be
    // run through by the thousand.
    if (await limits.overLimit(db, `lookup_${me.uid}`, LOOKUPS_PER_DAY)) {
      throw new HttpsError("resource-exhausted",
          "That's a lot of number lookups today. Try again tomorrow.");
    }
    const [rider, liveJobs] = await Promise.all([findRiderByPhone(phone),
      liveJobsForNumber(me, phone).catch((e) => {
        console.error("liveJobsForNumber", e.message);
        return [];
      })]);
    const cardRef = db.collection("fleets").doc(me.fleetId)
        .collection("customers").doc(phone);
    // Only a contact card the office already has is updated: looking a
    // number up no longer makes one (a card lets staff ring the number).
    const card = await cardRef.get();
    if (!rider) {
      if (card.exists) {
        await cardRef.set({appUser: false}, {merge: true}).catch(() => {});
      }
      return {appUser: false, liveJobs};
    }
    if (card.exists) {
      await cardRef.set(Object.assign({appUser: true, riderId: rider.uid},
          card.data().name ? {} : {name: rider.name}), {merge: true});
    }
    let activeRide = null;
    if (rider.currentRideId) {
      const r = await db.collection("rides").doc(rider.currentRideId).get();
      const live = ["searching", "accepted", "arrived", "ongoing"];
      if (r.exists && live.includes(r.data().status)) {
        // Where and with whom only for this office's own job; otherwise
        // just that they are on an app trip (audit 13 Dec 2026, M3).
        const ownTrip = r.data().fleetId === me.fleetId;
        activeRide = ownTrip ?
          Object.assign(await liveJobRow(r.id, r.data(), me), {
            pickup: (r.data().pickupLocation || {}).address || "",
            withFleet: true}) :
          {id: r.id, own: false, app: true, hidden: true,
            status: r.data().status, pickup: "", dropoff: "", driver: null,
            withFleet: false};
        if (!liveJobs.some((j) => j.id === r.id)) liveJobs.push(activeRide);
      }
    }
    return {appUser: true, name: rider.name, activeRide, liveJobs};
  });

  /* A phone booking for a caller who has the app: tell them in the app as
     it goes, since they have no tracking screen for it. */
  out.notifyAppCaller = functions.firestore
      .document("rides/{rideId}")
      .onUpdate(async (change, context) => {
        const before = change.before.data();
        const after = change.after.data();
        const uid = after.customer && after.customer.riderId;
        if (after.source !== "phone" || !uid ||
            before.status === after.status) {
          return null;
        }
        const fleet = after.fleetName || "Your taxi firm";
        let driver = null;
        if (after.driverId) {
          const snap = await db.collection("drivers").doc(after.driverId).get();
          driver = snap.exists ? snap.data() : null;
        }
        const who = driver ?
          passengerName(driver, "Your driver") : "Your driver";
        const car = driver ? [driver.vehicleColor, driver.makeModel,
          driver.registrationNumber ?
            String(driver.registrationNumber).toUpperCase() : null]
            .filter(Boolean).join(" ") : "";
        const total = after.fare ?
          Number(after.fare.finalTotal || after.fare.total || 0).toFixed(2) :
          null;
        const msg = {
          accepted: {title: `${fleet}: driver on the way`,
            body: `${who} is coming to pick you up` +
              `${car ? ` in a ${car}` : ""}.`},
          arrived: {title: `${fleet}: your driver is here`,
            body: `${who} is waiting at the pickup${car ? ` (${car})` : ""}.`},
          completed: {title: `${fleet}: trip complete`,
            body: after.collectBy === "account" ?
              "Thanks for travelling with us. This trip goes on your " +
              "company's account." :
              total ? `Please pay £${total} ` +
              `${after.collectBy === "card" ? "by card" : "in cash"} ` +
              "to your driver." :
              "Thanks for travelling with us."},
          cancelled: {title: `${fleet}: booking cancelled`,
            body: after.cancelledBy === "operator" ?
              "Your booking was cancelled. Call us if this is a mistake." :
              "Your booking was cancelled. Please call us to rebook."},
        }[after.status];
        if (!msg) return null;
        await sendPush([uid], Object.assign(msg, {channelId: "trip-updates",
          data: {type: "fleet_booking", rideId: context.params.rideId}}))
            .catch(() => null);
        return null;
      });

  /* Address search for the booking form, through Google Places (New), so
     the dashboard needs no Maps key of its own. UK addresses first. */
  /**
   * Fleet staff, or a TakeARoute admin (who sets a fleet's fixed prices
   * from the fleet's page), or throws.
   * @param {Object} context Callable context.
   * @return {Promise<void>}
   */
  async function assertStaffOrAdmin(context) {
    if (!context.auth) throw new HttpsError("unauthenticated", "Sign in.");
    const snap = await db.collection("fleetManagers").doc(context.auth.uid)
        .get();
    const m = snap.exists ? snap.data() : null;
    if (m && m.isActive === true && m.fleetId) return;
    await assertAdmin(context);
  }

  out.fleetPlaceSearch = functions.https.onCall(async (data, context) => {
    await assertStaffOrAdmin(context);
    return {results: await placeSearch(data)};
  });

  out.fleetPlaceDetails = functions.https.onCall(async (data, context) => {
    await assertStaffOrAdmin(context);
    return placeDetails(data);
  });

  /**
   * Address suggestions from Google Places (New), UK first. Shared by the
   * booking form and the customer booking link.
   * @param {Object} data {input, near, sessionToken}
   * @return {Promise<Array>} [{placeId, main, secondary}]
   */
  async function placeSearch(data) {
    const input = text(data && data.input, 120);
    if (input.length < 2) return [];
    const body = {input, includedRegionCodes: ["gb"]};
    const near = point(data && data.near);
    if (near) {
      body.locationBias = {circle: {center: {latitude: near.latitude,
        longitude: near.longitude}, radius: 50000}};
    }
    if (data && typeof data.sessionToken === "string") {
      body.sessionToken = data.sessionToken.slice(0, 64);
    }
    const res = await fetch(`${PLACES_API}/v1/places:autocomplete`,
        {method: "POST", headers: {"Content-Type": "application/json",
          "X-Goog-Api-Key": MAPS_KEY}, body: JSON.stringify(body)});
    const json = await res.json().catch(() => ({}));
    return (json.suggestions || [])
        .map((s) => s.placePrediction)
        .filter(Boolean)
        .slice(0, 6)
        .map((p) => ({
          placeId: p.placeId,
          main: p.structuredFormat && p.structuredFormat.mainText ?
            p.structuredFormat.mainText.text : (p.text && p.text.text) || "",
          secondary: p.structuredFormat && p.structuredFormat.secondaryText ?
            p.structuredFormat.secondaryText.text : "",
        }));
  }

  /**
   * A Places result's name and address as one line: "Heathrow Terminal 5,
   * Longford, Hounslow ..." reads better than the street address alone.
   * @param {Object} p Place (displayName, formattedAddress).
   * @return {string} Address.
   */
  function placeLine(p) {
    const name = p.displayName && p.displayName.text;
    const addr = p.formattedAddress || "";
    return name && !addr.startsWith(name) ? `${name}, ${addr}` : addr;
  }

  /**
   * The point for a chosen suggestion.
   * @param {Object} data {placeId, sessionToken}
   * @return {Promise<Object>} {latitude, longitude, address}
   */
  async function placeDetails(data) {
    const placeId = text(data && data.placeId, 300);
    if (!/^[A-Za-z0-9_-]+$/.test(placeId)) {
      throw new HttpsError("invalid-argument", "Unknown place.");
    }
    const token = data && typeof data.sessionToken === "string" ?
      `?sessionToken=${encodeURIComponent(data.sessionToken.slice(0, 64))}` :
      "";
    const res = await fetch(`${PLACES_API}/v1/places/${placeId}${token}`,
        {headers: {"X-Goog-Api-Key": MAPS_KEY,
          "X-Goog-FieldMask": "location,formattedAddress,displayName"}});
    const p = await res.json().catch(() => ({}));
    if (!p.location) throw new HttpsError("not-found", "Place not found.");
    return {latitude: p.location.latitude, longitude: p.location.longitude,
      address: placeLine(p)};
  }

  /**
   * The best match for an address said on the phone ("12 Station Road,
   * Redditch", "the train station"), near where the caller usually is.
   * @param {string} query What was said.
   * @param {?Object} near A point to search around.
   * @return {Promise<?Object>} {latitude, longitude, address}, or null.
   */
  async function placeFromText(query, near) {
    const textQuery = text(query, 200);
    if (textQuery.length < 3) return null;
    const body = {textQuery, regionCode: "gb", maxResultCount: 1};
    if (near) {
      body.locationBias = {circle: {center: {latitude: near.latitude,
        longitude: near.longitude}, radius: 40000}};
    }
    const res = await fetch(`${PLACES_API}/v1/places:searchText`, {
      method: "POST",
      headers: {"Content-Type": "application/json", "X-Goog-Api-Key": MAPS_KEY,
        "X-Goog-FieldMask":
          "places.location,places.formattedAddress,places.displayName"},
      body: JSON.stringify(body)});
    const json = await res.json().catch(() => ({}));
    const p = json.places && json.places[0];
    if (!p || !p.location) return null;
    return {latitude: p.location.latitude, longitude: p.location.longitude,
      address: placeLine(p)};
  }

  /* A CUSTOMER'S JOBS ELSEWHERE (M&S, Dec 2026): "national booking centre
     needs to have customers history so that will help them to price a job;
     same number I typed from a fleet is showing no history". The office's
     own jobs for a number are read by its portal directly. This adds what
     the rules keep from it:
     - the national desk sees that number's phone bookings with every fleet;
     - a fleet sees that number's bookings with the national desk (never
       another fleet's: those prices and customers stay that fleet's).
     Only what the history list and the price shortcut show is sent. */
  const HISTORY_ELSEWHERE = 300;
  out.fleetCustomerHistory = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const phone = toE164(data && data.phone) || "";
    if (!phone) return {rides: [], capped: false};
    const byNumber = (fleetId) => contactsLib.ridesForNumber(phone,
        {fleetId, limit: HISTORY_ELSEWHERE})
        .then((list) => ({docs: list.map(({id, data}) => ({id,
          data: () => data}))}));
    let snaps;
    if (isNationalDesk(me.fleet)) {
      snaps = [await byNumber(null)];
    } else {
      const desks = await db.collection("fleets")
          .where("nationalDesk", "==", true).get();
      snaps = await Promise.all(desks.docs
          .filter((f) => f.id !== me.fleetId &&
            f.data().status !== "suspended").slice(0, 3)
          .map((f) => byNumber(f.id)));
    }
    const num = (v) => typeof v === "number" ? v : null;
    const place = (p) => p ? {address: p.address || "",
      latitude: num(p.latitude), longitude: num(p.longitude)} : null;
    const rides = [];
    snaps.forEach((s) => s.docs.forEach((doc) => {
      const r = doc.data();
      if (r.source !== "phone" || r.fleetId === me.fleetId ||
          typeof r.fleetId !== "string") {
        return;
      }
      const fare = r.fare || {};
      const ts = r.timestamps || {};
      rides.push({
        id: doc.id, elsewhere: true, source: "phone",
        fleetId: r.fleetId, fleetName: r.fleetName || "",
        bookedVia: r.bookedVia || null,
        status: r.status || "", cancelledBy: r.cancelledBy || null,
        cancelReason: r.cancelReason || null,
        rideType: r.rideType || "", currency: r.currency || "GBP",
        pickupLocation: place(r.pickupLocation),
        dropoffLocation: place(r.dropoffLocation),
        stops: (r.stops || []).map(place).filter(Boolean),
        returnTrip: r.returnTrip === true,
        fare: {total: Number(fare.total) || 0,
          fullTotal: Number(fare.fullTotal) || 0,
          agreedPrice: fare.agreedPrice === true},
        pickupAt: toMillis(r.pickupAt) ||
          (typeof r.pickupAt === "string" ? r.pickupAt : null),
        timestamps: {createdAt: toMillis(ts.createdAt)},
      });
    }));
    return {rides, capped: snaps.some((s) => s.size >= HISTORY_ELSEWHERE)};
  });

  /* Distance, time and the fare for each vehicle class, for the booking
     form. */
  out.quoteFleetBooking = loggedCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const pickup = point(data && data.pickup);
    const dropoff = point(data && data.dropoff);
    const stops = ((data && data.stops) || []).map(point).filter(Boolean)
        .slice(0, 3);
    if (!pickup || !dropoff) {
      throw new HttpsError("invalid-argument",
          "Choose a pickup and a drop-off.");
    }
    // Out and back: dropoff is where they are going (returnTrip.js asPhone).
    const isReturn = Boolean(data && data.returnTrip === true);
    // Priced at the pickup time: Day, Night or Holiday prices.
    const atMs = data && data.pickupAt ? Number(new Date(data.pickupAt)) :
      null;
    const [{route, fareOn}, raw] = await Promise.all([
      phoneRoute(pickup, dropoff, stops, isReturn),
      phonePricing(me.fleet, Number.isFinite(atMs) ? atMs : null, pickup)]);
    const fares = {};
    // The way back's part of each price, for the operator to read out.
    const backs = {};
    // Which classes are at one of the fleet's fixed prices, and its name.
    const fixed = {};
    const plain = !isReturn && !stops.length;
    BOOKABLE_TYPES.forEach((id) => {
      const fare = withFixedPrice(fareOn(raw, id), raw, pickup, dropoff, id,
          plain);
      fares[id] = fare.total;
      if (fare.fixedRoute) fixed[id] = fare.fixedRoute;
      if (isReturn) {
        backs[id] = Number((fare.returnFare *
          (1 + fare.vatPercent / 100)).toFixed(2));
      }
    });
    return {
      ...(isReturn ? {backs} : {}),
      distanceKm: Number(route.distanceKm.toFixed(2)),
      durationMinutes: Math.round(route.durationMinutes),
      currency: (raw.currency || "GBP").toUpperCase(),
      fares,
      tariff: raw.tariff || "day",
      fixed,
    };
  }, "quoteFleetBooking");

  /* THE FLEET'S PRICES (fleetTariffs.js): its Day, Night and Holiday
     price lists, when each applies, its waiting charge and its fixed
     prices. Saved by the fleet's owner from their dashboard, or by a
     TakeARoute admin from the fleet's page (M&S, 23 Dec 2026: fleets set
     their own prices, live straight away). Every value is checked, and
     each save is recorded in fleets/{id}/priceChanges: who, when, what. */
  out.saveFleetPrices = functions.https.onCall(async (data, context) => {
    const d = data || {};
    let fleetId;
    let by;
    if (d.fleetId) {
      // An admin, from the fleet's page in the admin dashboard.
      await assertAdmin(context);
      fleetId = text(d.fleetId, 128);
      const a = await db.collection("admins").doc(context.auth.uid).get();
      by = {uid: context.auth.uid, name: (a.exists && (a.data().name ||
        a.data().email)) || "TakeARoute", role: "admin"};
    } else {
      // The fleet's owner, from their own dashboard.
      const me = await assertFleetManager(context, true);
      fleetId = me.fleetId;
      by = {uid: me.uid, name: me.manager.name || me.manager.email || "Owner",
        role: "owner"};
    }
    let clean;
    try {
      clean = tariffs.cleanPrices(d);
    } catch (error) {
      throw new HttpsError("invalid-argument", error.message);
    }
    const done = await changeFleetPrices(fleetId, by, () => clean);
    if (done.changes && by.role === "owner") {
      await flagHighPrices(fleetId, done).catch((error) =>
        console.error("High price check failed", fleetId, error));
    }
    return {saved: done.changes > 0, changes: done.changes};
  });

  /**
   * Changes a fleet's price settings, records what changed, and puts the
   * app's copy (config/pricing) right.
   * @param {string} fleetId Fleet.
   * @param {Object} by {uid, name, role}.
   * @param {Function} patchFor async (old fleet data, tx) => fields to set.
   *   It may read with tx, and throw to refuse.
   * @return {Promise<Object>} {changes, changeId, before, after}
   */
  async function changeFleetPrices(fleetId, by, patchFor) {
    const ref = db.collection("fleets").doc(fleetId);
    const done = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw new HttpsError("not-found", "This fleet no longer exists.");
      }
      const old = snap.data();
      const patch = await patchFor(old, tx);
      const before = {};
      Object.keys(patch).forEach((k) => {
        before[k] = old[k] === undefined ? null : old[k];
      });
      const after = Object.assign({}, old, patch);
      const diff = tariffs.priceChanges(before, patch);
      if (!diff.length) return {changes: 0, before: old, after};
      tx.update(ref, Object.assign({}, patch, {
        pricesUpdatedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      }));
      const record = ref.collection("priceChanges").doc();
      tx.set(record, {
        at: FieldValue.serverTimestamp(), by, changes: diff,
        count: diff.length,
      });
      return {changes: diff.length, changeId: record.id, before: old, after};
    });
    // The trigger does this too; done here so it is live when the screen
    // says so.
    if (done.changes) {
      await rebuildPricing().catch((error) =>
        console.error("Price areas not rebuilt", fleetId, error));
    }
    return done;
  }

  /* TakeARoute sets no maximum on fleets' prices, but is told when a fleet
     raises its own to this many times TakeARoute's or more. The dashboard
     marks the same ones (HIGH_TIMES in FleetPricesOverview.jsx). */
  const HIGH_TIMES = 1.5;
  const HIGH_MILES = [5, 20];

  /**
   * How far above TakeARoute's a fleet's prices go, at worst.
   * @param {Object} raw config/app data.
   * @param {Object} fleet Fleet data.
   * @return {?Object} {times, theirs, ours, miles, type, list}, or null when
   *   it has no prices in use.
   */
  function highestGap(raw, fleet) {
    const f = tariffs.inUse(fleet);
    if (!tariffs.hasOwnPrices(f)) return null;
    const ours = tariffs.nationalList(raw);
    const on = (s, list) => list === "day" ||
      Boolean(s.tariffs && s.tariffs[list] && s.tariffs[list].on === true);
    let worst = null;
    Object.keys(tariffs.LISTS).filter((l) => on(f, l)).forEach((list) => {
      const a = withFleetPrices(raw, f, list);
      const b = withFleetPrices(raw, ours, on(ours, list) ? list : "day");
      BOOKABLE_TYPES.forEach((type) => HIGH_MILES.forEach((miles) => {
        const trip = {distanceKm: miles / 0.621371, durationMinutes: 0,
          stops: 0};
        const theirs = fareFor(a, trip, type).total;
        const national = fareFor(b, trip, type).total;
        const times = national > 0 ? theirs / national : 0;
        if (!worst || times > worst.times) {
          worst = {times, theirs, ours: national, miles, type, list};
        }
      }));
    });
    return worst;
  }

  /**
   * Tells the admins (Payments > Alerts) when a fleet has just put its
   * prices well above TakeARoute's, or further above than they were.
   * @param {string} fleetId Fleet.
   * @param {Object} done From changeFleetPrices.
   * @return {Promise<void>}
   */
  async function flagHighPrices(fleetId, done) {
    const raw = await rawConfig();
    const now = highestGap(raw, done.after);
    if (!now || now.times < HIGH_TIMES) return;
    const was = highestGap(raw, done.before);
    if (was && now.times <= was.times + 0.01) return;
    const label = {day: "Day", night: "Night", holiday: "Holiday"}[now.list];
    const cls = RIDE_TYPES[now.type];
    const sum = (n) => `${raw.currency || "GBP"} ${n.toFixed(2)}`;
    await paymentAlerts.raise("fleet_prices_high",
        `${fleetId}_${done.changeId}`, {
          title: `${done.after.name || "A fleet"}'s prices are well above ` +
            "TakeARoute's",
          detail: `${label} prices, ${cls}, ${now.miles} miles: ` +
            `${sum(now.theirs)} against ${sum(now.ours)}. You can switch ` +
            "their prices off or reset them on the fleet's page.",
          fleetId,
        });
  }

  /* What only TakeARoute sets on a fleet's prices: its area, whether they
     are used, and starting again from TakeARoute's. */
  out.adminSetFleetPricing = functions.https.onCall(async (data, context) => {
    await assertAdmin(context);
    const d = data || {};
    const fleetId = text(d.fleetId, 128);
    if (!fleetId) throw new HttpsError("invalid-argument", "Which fleet?");
    const a = await db.collection("admins").doc(context.auth.uid).get();
    const by = {uid: context.auth.uid, name: (a.exists && (a.data().name ||
      a.data().email)) || "TakeARoute", role: "admin"};
    let area;
    try {
      area = d.area ? tariffs.cleanArea(d.area) : null;
    } catch (error) {
      throw new HttpsError("invalid-argument", error.message);
    }
    const done = await changeFleetPrices(fleetId, by, async (old, tx) => {
      const patch = {};
      if (d.reset === true) {
        Object.assign(patch, tariffs.cleanPrices({}));
      }
      if (typeof d.pricesOff === "boolean") patch.pricesOff = d.pricesOff;
      if (d.area !== undefined) {
        patch.priceArea = area;
        if (area) {
          const others = await tx.get(db.collection("fleets")
              .where("priceArea.radiusKm", ">", 0));
          const hit = others.docs.find((o) => o.id !== fleetId &&
            !o.data().closedAt &&
            tariffs.areasOverlap(area, o.data().priceArea));
          if (hit) {
            throw new HttpsError("failed-precondition", "This area overlaps " +
              `${hit.data().name || "another fleet"}'s. Make it smaller or ` +
              "move it: only one fleet can set the prices in a place.");
          }
        }
      }
      return patch;
    });
    return {saved: done.changes > 0};
  });

  /* TakeARoute's own night and holiday prices (config/app). Its Day prices
     are on the Fares page, as before. */
  out.adminSaveNationalPrices = functions.https.onCall(
      async (data, context) => {
        await assertAdmin(context);
        const d = data || {};
        let clean;
        try {
          clean = tariffs.cleanPrices({nightFares: d.nightFares,
            holidayFares: d.holidayFares, tariffs: d.tariffs,
            ownFares: true, fares: fullDay()});
        } catch (error) {
          throw new HttpsError("invalid-argument", error.message);
        }
        // Whole lists, not merged: a price taken out goes back to Day's.
        await db.collection("config").doc("app").update({
          nightFares: clean.nightFares, holidayFares: clean.holidayFares,
          tariffs: clean.tariffs, updatedAt: FieldValue.serverTimestamp(),
          updatedBy: (context.auth.token && context.auth.token.email) || null,
        });
        return {saved: true};
      });

  /**
   * A Day list with every price cleanPrices asks for: only the night and
   * holiday lists are being saved, so their checks are what is wanted.
   * @return {Object} Price fields.
   */
  function fullDay() {
    const out = {};
    tariffs.CLASSES.forEach((c) => {
      out[`${c}FirstMile`] = 0;
      out[`${c}PerMile`] = 0;
    });
    return out;
  }

  /* Books a phone job and sends it to a driver now, or at the booked
     time. */
  out.createFleetBooking = loggedCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    return bookPhoneJob(me, data || {});
  }, "createFleetBooking");

  /**
   * Books a phone job for a fleet. The booking form, the phone bot and the
   * customer booking link all come here.
   * @param {Object} me {uid, fleetId, fleet, manager}, plus bookedBy when it
   *   is not an operator ({uid: null, name, via: "bot" | "link"}).
   * @param {Object} d The booking, as createFleetBooking takes it.
   * @param {Object=} opts Server-only: {paidOnline, extra} (the web booker:
   *   a card job held until paid, and fields added to the ride).
   * @return {Promise<Object>} {rideId, status, fare, currency, later,
   *   phone, pickupAtMs}
   */
  async function bookPhoneJob(me, d, opts) {
    // Set by the server only (the web booker), never from a request.
    const o = opts || {};
    const phone = toE164(d.customer && d.customer.phone);
    const name = text(d.customer && d.customer.name, 80);
    if (!phone) {
      throw new HttpsError("invalid-argument",
          "Enter the customer's phone number.");
    }
    const pickup = point(d.pickup);
    // Where they are going, and any stops on the way there. On a return trip
    // the ride itself ends back at the pickup (returnTrip.js asPhone).
    const goingTo = point(d.dropoff);
    const via = (d.stops || []).map(point).filter(Boolean).slice(0, 3);
    if (!pickup || !goingTo) {
      throw new HttpsError("invalid-argument",
          "Choose a pickup and a drop-off.");
    }
    const {returnTrip, stops, dropoff} = asPhone(d.returnTrip === true,
        pickup, via, goingTo);
    const rideType = RIDE_TYPES[d.rideType] ? d.rideType : "RouteMini";

    // Now, or a booked time at least a few minutes ahead.
    const now = Date.now();
    const pickupAtMs = d.pickupAt ? Number(new Date(d.pickupAt)) : null;
    if (pickupAtMs !== null && !Number.isFinite(pickupAtMs)) {
      throw new HttpsError("invalid-argument",
          "That pickup time is not valid.");
    }
    if (pickupAtMs !== null && pickupAtMs < now - 60 * 1000) {
      throw new HttpsError("invalid-argument",
          "That pickup time has passed.");
    }
    if (pickupAtMs !== null && pickupAtMs > now + 90 * 24 * 3600 * 1000) {
      throw new HttpsError("invalid-argument",
          "Bookings can be made up to 90 days ahead.");
    }
    const leadRaw = Number(d.leadMinutes !== undefined ? d.leadMinutes :
      me.fleet.dispatchLeadMinutes);
    const lead = Number.isFinite(leadRaw) ?
      Math.min(MAX_LEAD_MINUTES, Math.max(0, Math.round(leadRaw))) :
      DEFAULT_LEAD_MINUTES;
    const dispatchAtMs = pickupAtMs === null ? now :
      Math.max(now, pickupAtMs - lead * 60 * 1000);
    const later = dispatchAtMs > now + 30 * 1000;

    // The chosen driver must be in this fleet and able to do the job.
    const driverId = text(d.driverId, 128) || null;
    const {mode, nearest, network} = dispatchChoice(d.dispatchMode, driverId,
        me.fleet);
    if (driverId) {
      const snap = await db.collection("drivers").doc(driverId).get();
      const drv = snap.exists ? snap.data() : null;
      if (!drv || !canTakeFleetJob(drv,
          {fleetId: me.fleetId, rideType, dispatch: {network}})) {
        throw new HttpsError("failed-precondition",
            "That driver cannot take this job (not in your fleet, not " +
            "approved, documents expired, membership unpaid, resting, or " +
            "the wrong vehicle).");
      }
      // Sent now, not kept for a booked time.
      if (!later) assertReachable(drv);
    }

    const raw = await phonePricing(me.fleet, pickupAtMs, pickup);
    if (returnTrip) assertReturnsOn(raw);
    const [{route, fareOn}, cfg] = await Promise.all([
      phoneRoute(pickup, goingTo, via, returnTrip), loadAppConfig()]);
    const mileage = Object.assign(fareOn(raw, rideType), {tariff: raw.tariff});
    let fare = withFixedPrice(mileage, raw, pickup, goingTo, rideType,
        !returnTrip && !via.length);
    const agreed = d.agreedPrice !== undefined && d.agreedPrice !== null &&
      d.agreedPrice !== "" ? Number(d.agreedPrice) : null;
    if (agreed !== null) {
      if (!(agreed > 0) || agreed > 10000) {
        throw new HttpsError("invalid-argument",
            "Enter a price above zero, or leave it empty.");
      }
      fare = fareAtAgreedPrice(fare, agreed);
    }

    // The same person may also book in the app: link the booking to their
    // account (notifications only; the booking stays the fleet's, in cash).
    const appRider = await findRiderByPhone(phone).catch(() => null);

    // How the driver takes the money. A label only: TakeARoute never handles
    // it, so paymentMethod stays "cash" and nothing is charged or credited.
    const collectBy = o.paidOnline ? "online" :
      ["card", "account"].includes(d.collectBy) ? d.collectBy : "cash";
    if (network) assertNetworkJob(me.fleet, collectBy);
    const notes = text(d.notes, 500);
    // An account job goes on the client's bill: the driver takes no money.
    let account = null;
    if (collectBy === "account") {
      const accountId = text(d.accountId, 128);
      const snap = accountId ? await db.collection("fleets").doc(me.fleetId)
          .collection("accounts").doc(accountId).get() : null;
      if (!snap || !snap.exists || snap.data().active === false) {
        throw new HttpsError("invalid-argument",
            "Choose which account this job goes on.");
      }
      account = {id: snap.id, company: snap.data().company || ""};
    }
    // Paid online: held until the card is authorised (fleetWeb.js).
    const held = o.paidOnline === true;

    const rideRef = db.collection("rides").doc();
    const ts = FieldValue.serverTimestamp();
    const national = isNationalDesk(me.fleet);
    // The number first, so it is there for every trigger on the new ride;
    // the ride itself only has its last three digits.
    if (phone) {
      const contactWrite = db.batch();
      contactsLib.writeContact(contactWrite, rideRef, {fleetId: me.fleetId},
          phone, null);
      await contactWrite.commit();
    }
    await rideRef.set(Object.assign({
      source: "phone",
      fleetId: me.fleetId,
      // The national desk's jobs say where they came from wherever a driver
      // app shows the fleet's name (offer, push, job screen, receipts).
      fleetName: national ? NATIONAL_DESK_NAME : me.fleet.name,
      riderId: null,
      driverId: null,
      customer: rideCustomer({name: name || (appRider ? appRider.name : ""),
        phone, riderId: appRider ? appRider.uid : null}, 0),
      // How the money is taken is on the job (collectBy, account); the
      // driver app shows it as a banner. The notes are the office's own.
      notes: String(notes || "").trim(),
      bookedBy: me.bookedBy ||
        {uid: me.uid, name: me.manager.name || me.manager.email || ""},
      status: held ? "payment_pending" : later ? "scheduled" : "dispatching",
      rideType,
      pickupLocation: pickup,
      stops,
      stopsCompleted: 0,
      dropoffLocation: dropoff,
      route: {
        distanceKm: Number(route.distanceKm.toFixed(2)),
        distanceMiles: fare.distanceInMiles,
        durationMinutes: Number(route.durationMinutes.toFixed(2)),
        status: "calculated",
      },
      fare,
      fareEstimate: fare.total,
      bidding: false,
      offeredFare: null,
      femaleDriverOnly: false,
      cityId: null,
      cityName: null,
      currency: fare.currency,
      blockedDriverIds: [],
      declinedBy: [],
      // The fleet's own waiting charge, when it set one (fleetTariffs.js).
      waitingPolicy: tariffs.waitingFor(raw.fleetData, cfg.waiting),
      // Phone jobs are cash, so no cancellation fee is ever charged.
      cancellationPolicy: {fee: 0, freeMinutes: 0, arrivedFee: 0,
        noShowWaitMinutes: cfg.cancellation.noShowWaitMinutes,
        driverSharePercent: 0},
      paymentMethod: held ? "card" : "cash",
      collectBy,
      account,
      payment: {method: held ? "card" : "cash", status: "pending",
        transactionId: null},
      pickupAt: pickupAtMs === null ? null : Timestamp.fromMillis(pickupAtMs),
      dispatchAt: Timestamp.fromMillis(dispatchAtMs),
      dispatch: Object.assign({
        mode,
        nearest,
        network,
        driverId,
        leadMinutes: lead,
        offeredAt: later || held || mode === "office" ? null : ts,
        // How long a driver sent it alone has to answer (timeFleetOffers).
        offerSeconds: offerMsFor({}, me.fleet) / 1000,
        rounds: later || held || mode === "office" ? 0 : 1,
      }, mode === "office" ? {heldReason: "manual"} : {}),
      timestamps: {createdAt: ts, acceptedAt: null, startedAt: null,
        completedAt: null},
      cancellation: {by: null, reason: null, at: null},
      rating: {riderToDriver: null, driverToRider: null, feedback: null},
    }, returnTrip ? {returnTrip: true,
      // What waiting at the far end costs, as booked (returnTrip.js).
      returnWaitingPolicy: returnSettings(raw)} : {},
    national ? {bookedVia: "national"} : {}, o.extra || {}));

    if (appRider) {
      await db.collection("fleets").doc(me.fleetId).collection("customers")
          .doc(phone).set({appUser: true, riderId: appRider.uid},
              {merge: true}).catch(() => null);
    }
    // The price goes on the journey for next time (keepJourneyPrices keeps
    // it right as the job is changed, done or cancelled). Only a plain A to
    // B: a journey with stops is priced differently. A booking waiting to
    // be paid online is priced once it is paid.
    const price = !stops.length && !held ? {total: fare.total,
      currency: fare.currency, agreed: agreed !== null, rideId: rideRef.id,
      done: false} : null;
    await rememberCustomer(me.fleetId, {name, phone},
        [pickup].concat(via, [goingTo]),
        {from: pickup, to: goingTo, rideType}, price).catch((error) => {
      console.error("Could not save customer:", error.message);
    });
    return {rideId: rideRef.id,
      status: held ? "payment_pending" : later ? "scheduled" : "dispatching",
      fare: fare.total, currency: fare.currency, later, phone,
      pickupAtMs};
  }

  /**
   * Distance, time and fare for one vehicle class (the phone bot and the
   * booking link quote before booking, as the booking form does).
   * @param {Object} pickup Point.
   * @param {Object} dropoff Point.
   * @param {string} rideType Vehicle class.
   * @param {Object|string} fleet The fleet (or its id): its own prices.
   * @param {?number=} atMs Pickup time (now when left out).
   * @return {Promise<Object>} {distanceKm, durationMinutes, total, currency}
   */
  async function quoteOne(pickup, dropoff, rideType, fleet, atMs) {
    const [route, raw] = await Promise.all([
      routeFor(pickup, dropoff, []), phonePricing(fleet, atMs, pickup)]);
    const fare = withFixedPrice(fareFor(raw, route, rideType), raw, pickup,
        dropoff, rideType, true);
    return {distanceKm: Number(route.distanceKm.toFixed(2)),
      durationMinutes: Math.round(route.durationMinutes),
      total: fare.total, currency: fare.currency};
  }

  /**
   * One route, a fare for each vehicle class (the web booker).
   * @param {Object} pickup Point.
   * @param {Object} dropoff Point.
   * @param {Array} stops Points in between.
   * @param {Array} types Vehicle class ids.
   * @param {Object|string} fleet The fleet (or its id): its own prices.
   * @param {?number=} atMs Pickup time (now when left out).
   * @return {Promise<Object>} {distanceKm, durationMinutes, fares, currency}
   */
  async function quoteTypes(pickup, dropoff, stops, types, fleet, atMs) {
    const [route, raw] = await Promise.all([
      routeFor(pickup, dropoff, stops || []),
      phonePricing(fleet, atMs, pickup)]);
    const fares = {};
    let currency = "GBP";
    types.forEach((t) => {
      const f = withFixedPrice(fareFor(raw, route, t), raw, pickup, dropoff,
          t, !(stops || []).length);
      fares[t] = f.total;
      currency = f.currency;
    });
    return {distanceKm: Number(route.distanceKm.toFixed(2)),
      durationMinutes: Math.round(route.durationMinutes), fares, currency};
  }

  /* Sends a phone job again: to another driver, to the whole fleet, or
     straight away instead of at its booked time. With keepTime, a booked
     job is given to another driver (or way of sending) and still goes out
     at its booked time. */
  out.redispatchFleetBooking = loggedCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const rideId = text(data && data.rideId, 128);
    const driverId = text(data && data.driverId, 128) || null;
    const keepTime = Boolean(data && data.keepTime);
    const {mode, nearest, network} = dispatchChoice(data && data.mode,
        driverId, me.fleet);
    const rideRef = db.collection("rides").doc(rideId);
    if (driverId) {
      const [snap, rideSnap] = await Promise.all([
        db.collection("drivers").doc(driverId).get(), rideRef.get()]);
      const drv = snap.exists ? snap.data() : null;
      const ride = rideSnap.exists ? rideSnap.data() : null;
      // The national desk sends by name to any driver (dispatchChoice).
      const asSent = ride && isNationalDesk(me.fleet) ? Object.assign({}, ride,
          {dispatch: Object.assign({}, ride.dispatch, {network: true})}) :
        ride;
      if (!drv || !ride || !canTakeFleetJob(drv, asSent)) {
        throw new HttpsError("failed-precondition",
            "That driver cannot take this job right now.");
      }
      // Sent now (not a booked job kept for its time): a driver who is
      // offline, or whose app has stopped reporting where they are, would
      // only be rung for nothing while the customer waits.
      if (!(keepTime && ride.status === "scheduled")) assertReachable(drv);
    }
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(rideRef);
      const ride = snap.exists ? snap.data() : null;
      if (!ride || ride.fleetId !== me.fleetId || ride.source !== "phone") {
        throw new HttpsError("not-found", "Not one of your bookings.");
      }
      if (!["dispatching", "scheduled"].includes(ride.status)) {
        throw new HttpsError("failed-precondition",
            "A driver already has this job, or it has ended.");
      }
      if (network) assertNetworkJob(me.fleet, ride.collectBy);
      // Sent again by the office: an ordinary offer, never a BID JOB first
      // (bidJobs.js: the first offer is always a normal job), with the
      // fleet's answer time as it is now.
      const fresh = {
        "bidJob": FieldValue.delete(),
        "gaveBackBy": FieldValue.delete(),
        "dispatch.heldReason": mode === "office" ? "manual" :
          FieldValue.delete(),
        "dispatch.offerSeconds": offerMsFor({}, me.fleet) / 1000,
      };
      if (keepTime && ride.status === "scheduled") {
        tx.update(rideRef, Object.assign(fresh, {
          "dispatch.mode": mode,
          "dispatch.nearest": nearest,
          "dispatch.network": network,
          "dispatch.driverId": driverId,
          "dispatch.returnedBy": FieldValue.delete(),
          "dispatch.returnedAt": FieldValue.delete(),
          "declinedBy": driverId ?
            (ride.declinedBy || []).filter((id) => id !== driverId) : [],
        }));
        return;
      }
      tx.update(rideRef, Object.assign(fresh, {
        "status": "dispatching",
        "dispatchAt": Timestamp.now(),
        "dispatch.mode": mode,
        "dispatch.nearest": nearest,
        "dispatch.network": network,
        "dispatch.driverId": driverId,
        "dispatch.offeredAt": mode === "office" ? null :
          FieldValue.serverTimestamp(),
        "dispatch.rounds": FieldValue.increment(mode === "office" ? 0 : 1),
        "dispatch.returnedBy": FieldValue.delete(),
        "dispatch.queueDone": false,
        "dispatch.missed": [],
        "dispatch.reRings": 0,
        "dispatch.unansweredAt": FieldValue.delete(),
        // Sending to the whole fleet or the queue again: anyone who said no
        // before is asked again, since the operator chose to resend.
        "declinedBy": driverId ?
          (ride.declinedBy || []).filter((id) => id !== driverId) : [],
      }));
    });
    return {ok: true};
  }, "redispatchFleetBooking");

  /**
   * The driver a booked phone job is allocated to, if any.
   * @param {?Object} r Ride data.
   * @return {?string} Driver id.
   */
  function allocatedTo(r) {
    const d = r && r.dispatch;
    return r && r.source === "phone" && r.status === "scheduled" && d &&
      d.mode === "driver" && typeof d.driverId === "string" ?
      d.driverId : null;
  }

  /**
   * A day and time in UK time, for a text: "Fri 14 Nov at 14:30".
   * @param {?number} ms Time.
   * @return {string} Text.
   */
  function ukWhen(ms) {
    if (!ms) return "booked";
    return new Intl.DateTimeFormat("en-GB", {timeZone: "Europe/London",
      weekday: "short", day: "numeric", month: "short", hour: "2-digit",
      minute: "2-digit", hour12: false}).format(new Date(ms))
        .replace(",", "").replace(/ (\d\d:\d\d)$/, " at $1");
  }

  /**
   * The allocated job as the driver's app shows it, without the
   * customer's number.
   * @param {string} rideId Ride id.
   * @param {Object} r Ride data.
   * @param {string} driverId Driver.
   * @return {Object} fleetAllocations document.
   */
  function allocationDoc(rideId, r, driverId) {
    const place = (p) => p ? {address: p.address || "",
      latitude: p.latitude, longitude: p.longitude} : null;
    return {
      rideId,
      driverId,
      fleetId: r.fleetId,
      fleetName: r.fleetName || null,
      rideType: r.rideType || "RouteMini",
      pickupLocation: place(r.pickupLocation),
      dropoffLocation: place(r.dropoffLocation),
      stops: (r.stops || []).map(place),
      returnTrip: r.returnTrip === true,
      pickupAt: r.pickupAt || null,
      dispatchAt: r.dispatchAt || null,
      fare: Number((r.fare && r.fare.total) || 0),
      currency: r.currency || "GBP",
      collectBy: r.collectBy || null,
      accountCompany: (r.account && r.account.company) || null,
      notes: r.notes || "",
      customerName: (r.customer && r.customer.name) || "",
      // "national": booked by the national desk (fleetName says so too).
      bookedVia: r.bookedVia || null,
      updatedAt: FieldValue.serverTimestamp(),
    };
  }

  /* A booked job allocated to a driver: kept in fleetAllocations for their
     app, and the driver is told when they get one, when it changes and
     when it is cancelled or moved to someone else. Sending it out at its
     time is the usual ring, so nothing extra is said then. */
  out.syncFleetAllocation = functions.firestore
      .document("rides/{rideId}")
      .onWrite(async (change, context) => {
        const before = change.before.exists ? change.before.data() : null;
        const after = change.after.exists ? change.after.data() : null;
        const was = allocatedTo(before);
        const now = allocatedTo(after);
        if (!was && !now) return null;
        const rideId = context.params.rideId;
        const ref = db.collection("fleetAllocations").doc(rideId);
        const shown = (r) => JSON.stringify([toMillis(r.pickupAt),
          (r.pickupLocation || {}).address, (r.dropoffLocation || {}).address,
          (r.stops || []).map((p) => p && p.address), r.rideType,
          r.returnTrip === true, (r.fare || {}).total, r.collectBy, r.notes,
          (r.customer || {}).name, toMillis(r.dispatchAt)]);
        // Only time and places are worth a notification.
        const whereWhen = (r) => JSON.stringify([toMillis(r.pickupAt),
          (r.pickupLocation || {}).address, (r.dropoffLocation || {}).address,
          (r.stops || []).map((p) => p && p.address)]);
        const changed = was && now && was === now &&
          shown(before) !== shown(after);
        // The list copy follows the ride as it is now, not this event, in
        // case events arrive out of order.
        if (now !== was || changed) {
          const live = await db.collection("rides").doc(rideId).get();
          const cur = live.exists ? live.data() : null;
          const holder = allocatedTo(cur);
          if (holder) {
            await ref.set(allocationDoc(rideId, cur, holder));
          } else {
            await ref.delete().catch(() => null);
          }
        }

        const r = after || before;
        const fleet = r.fleetName || "The office";
        const when = ukWhen(toMillis(r.pickupAt));
        const from = String((r.pickupLocation || {}).address || "the pickup")
            .split(",")[0];
        const tell = (id, title, body) => sendPush([id], {title, body,
          channelId: "trip-updates",
          data: {type: "booked_job", rideId}}).catch(() => null);
        if (now && now !== was) {
          await tell(now, "New booked job",
              `${fleet} booked you for ${when} from ${from}. ` +
              "It's under Booked jobs in the app.");
        }
        if (was && was !== now) {
          const released = after && after.status === "dispatching" &&
            (after.dispatch || {}).driverId === was;
          const ownAnswer = after && (after.dispatch || {}).returnedBy === was;
          if (!after || ["cancelled", "canceled"].includes(after.status)) {
            await tell(was, "Booked job cancelled",
                `${fleet} cancelled the job ${when} from ${from}.`);
          } else if (!released && !ownAnswer) {
            await tell(was, "Booked job taken off you",
                `${fleet} has given the job ${when} from ${from} to ` +
                "someone else.");
          }
        } else if (changed && whereWhen(before) !== whereWhen(after)) {
          await tell(now, "Booked job changed",
              `${fleet} changed your booked job: now ${when} from ${from}.`);
        }
        return null;
      });

  /* The driver can't do a booked job allocated to them: it goes back to
     the office, held, for the operator to give to someone else. */
  out.declineFleetAllocation = functions.https.onCall(
      async (data, context) => {
        const uid = context.auth && context.auth.uid;
        if (!uid) throw new HttpsError("unauthenticated", "Sign in.");
        const rideRef = db.collection("rides")
            .doc(text(data && data.rideId, 128) || "-");
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(rideRef);
          const ride = snap.exists ? snap.data() : null;
          if (allocatedTo(ride) !== uid) {
            throw new HttpsError("failed-precondition",
                "This booked job is no longer yours.");
          }
          tx.update(rideRef, heldForOffice(uid, "cannot_do"));
        });
        return {ok: true};
      });

  /* The office changes a phone booking before any driver has accepted it:
     customer, addresses, car type, time, price, payment and notes. A
     changed route is priced again (or keeps the agreed price). A new time
     moves the release time; a job already being offered that changes where
     it goes is offered again from the start. */
  out.editFleetBooking = loggedCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const d = data || {};
    const rideRef = db.collection("rides").doc(text(d.rideId, 128) || "-");
    const first = await rideRef.get();
    const ride = first.exists ? first.data() : null;
    if (!ride || ride.fleetId !== me.fleetId || ride.source !== "phone") {
      throw new HttpsError("not-found", "Not one of your bookings.");
    }
    if (!["scheduled", "dispatching"].includes(ride.status) || ride.driverId) {
      throw new HttpsError("failed-precondition",
          "A driver has already accepted this job, so it can no longer be " +
          "changed. Cancel it and book again if needed.");
    }
    // The customer's card was authorised for this route and price.
    if (ride.collectBy === "online") {
      throw new HttpsError("failed-precondition",
          "The customer paid for this booking online, so it can't be " +
          "changed here. Cancel it (the card hold is released) and ask " +
          "them to book again.");
    }

    const update = {};
    // Customer.
    // The number is in rideContacts (customerContact.js); a new one is
    // saved with the edit, and the old kept as prevPhone.
    let newPhone = null;
    let oldPhone = null;
    if (d.customer) {
      oldPhone = await contactsLib.customerPhone(rideRef.id, ride);
      const typed = toE164(d.customer.phone);
      const phone = typed || oldPhone;
      const changed = Boolean(typed && typed !== oldPhone);
      if (changed) newPhone = typed;
      const rev = ((ride.customer || {}).phoneRev || 0) + (changed ? 1 : 0);
      update.customer = rideCustomer(Object.assign({}, ride.customer, {
        name: text(d.customer.name, 80), phone}), rev);
    }
    // Where and what.
    // As the form has it: where they are going, and the stops on the way
    // there (returnTrip.js asPhone). Left out, returnTrip stays as booked.
    const wasReturn = ride.returnTrip === true;
    const isReturn = d.returnTrip === undefined ? wasReturn :
      d.returnTrip === true;
    const oldTo = turnPoint(ride) || ride.dropoffLocation;
    const oldVia = wasReturn ? (ride.stops || []).slice(0, -1) :
      ride.stops || [];
    const pickup = d.pickup ? point(d.pickup) : ride.pickupLocation;
    const goingTo = d.dropoff ? point(d.dropoff) : oldTo;
    const via = d.stops ? d.stops.map(point).filter(Boolean).slice(0, 3) :
      oldVia;
    if (!pickup || !goingTo) {
      throw new HttpsError("invalid-argument",
          "Choose a pickup and a drop-off.");
    }
    const {stops, dropoff} = asPhone(isReturn, pickup, via, goingTo);
    const rideType = RIDE_TYPES[d.rideType] ? d.rideType :
      ride.rideType;
    const key = (p) => p ? `${p.latitude},${p.longitude}` : "";
    const moved = isReturn !== wasReturn ||
      key(pickup) !== key(ride.pickupLocation) ||
      key(dropoff) !== key(ride.dropoffLocation) ||
      stops.map(key).join("|") !== (ride.stops || []).map(key).join("|");
    const priceGiven = d.agreedPrice !== undefined;
    const agreed = priceGiven && d.agreedPrice !== null &&
      d.agreedPrice !== "" ? Number(d.agreedPrice) : null;
    if (agreed !== null && (!(agreed > 0) || agreed > 10000)) {
      throw new HttpsError("invalid-argument",
          "Enter a price above zero, or leave it empty.");
    }
    // Priced at the pickup time (Day, Night or Holiday prices): a new time
    // that falls in other prices prices it again.
    const oldAt = toMillis(ride.pickupAt) || null;
    const newAt = d.pickupAt === undefined ? oldAt :
      d.pickupAt ? Number(new Date(d.pickupAt)) : null;
    const atMs = Number.isFinite(newAt) ? newAt : null;
    let priced = null;
    if (moved || rideType !== ride.rideType || priceGiven) {
      priced = await phonePricing(ride.fleetId, atMs, pickup);
    } else if (newAt !== oldAt) {
      const p = await phonePricing(ride.fleetId, atMs, pickup);
      if (p.tariff !== ((ride.fare && ride.fare.tariff) || "day")) priced = p;
    }
    if (priced) {
      const raw = priced;
      // One already booked can still be changed if they are switched off.
      if (isReturn && !wasReturn) assertReturnsOn(raw);
      const {route, fareOn} = await phoneRoute(pickup, goingTo, via, isReturn);
      let fare = Object.assign(fareOn(raw, rideType), {tariff: raw.tariff});
      if (isReturn && !wasReturn) {
        update.returnTrip = true;
        update.returnWaitingPolicy = returnSettings(raw);
      } else if (!isReturn && wasReturn) {
        update.returnTrip = FieldValue.delete();
        update.returnWaitingPolicy = FieldValue.delete();
      }
      // Keep an agreed price unless the office cleared or changed it.
      const keep = !priceGiven && ride.fare && ride.fare.agreedPrice === true ?
        Number(ride.fare.total) : null;
      const price = priceGiven ? agreed : keep;
      if (price !== null) {
        fare = fareAtAgreedPrice(fare, price);
      } else {
        fare = withFixedPrice(fare, raw, pickup, goingTo, rideType,
            !isReturn && !via.length);
      }
      Object.assign(update, {
        pickupLocation: pickup, dropoffLocation: dropoff, stops, rideType,
        route: {
          distanceKm: Number(route.distanceKm.toFixed(2)),
          distanceMiles: fare.distanceInMiles,
          durationMinutes: Number(route.durationMinutes.toFixed(2)),
          status: "calculated",
        },
        fare, fareEstimate: fare.total, currency: fare.currency,
      });
    }

    // Payment and notes.
    const collectBy = d.collectBy === undefined ? ride.collectBy || "cash" :
      ["card", "account"].includes(d.collectBy) ? d.collectBy : "cash";
    if (onNetwork(ride) && !NETWORK_COLLECT.includes(collectBy)) {
      throw new HttpsError("failed-precondition", "This job is out to the " +
        "TakeARoute network, where only cash and card-machine jobs can go. " +
        "Send it to your own drivers first, then change how it is paid.");
    }
    let account = ride.account || null;
    if (collectBy === "account" && (d.accountId !== undefined || !account)) {
      const accountId = text(d.accountId, 128) || (account && account.id);
      const snap = accountId ? await fleetDoc(me.fleetId)
          .collection("accounts").doc(accountId).get() : null;
      if (!snap || !snap.exists || snap.data().active === false) {
        throw new HttpsError("invalid-argument",
            "Choose which account this job goes on.");
      }
      account = {id: snap.id, company: snap.data().company || ""};
    }
    if (collectBy !== "account") account = null;
    // Jobs booked before 17 Nov 2026 have the payment written at the start
    // of the notes too (for driver apps before the payment banner); it is
    // taken off when the job is edited.
    const prefixes = new RegExp("^(ACCOUNT JOB for .*?: do not take " +
        "payment\\.|PAID ONLINE: do not take payment\\.|CARD PAYMENT: " +
        "take it on your terminal\\.)\\s*");
    const plainNotes = d.notes !== undefined ? text(d.notes, 500) :
      String(ride.notes || "").replace(prefixes, "");
    Object.assign(update, {collectBy, account, notes: plainNotes.trim()});

    // Time and release.
    const now = Date.now();
    let pickupAtMs = toMillis(ride.pickupAt) || null;
    if (d.pickupAt !== undefined) {
      pickupAtMs = d.pickupAt ? Number(new Date(d.pickupAt)) : null;
      if (pickupAtMs !== null && (!Number.isFinite(pickupAtMs) ||
          pickupAtMs < now - 60 * 1000)) {
        throw new HttpsError("invalid-argument",
            "That pickup time is not valid or has passed.");
      }
      update.pickupAt = pickupAtMs === null ? null :
        Timestamp.fromMillis(pickupAtMs);
    }
    const leadRaw = d.leadMinutes !== undefined ? Number(d.leadMinutes) :
      (ride.dispatch || {}).leadMinutes;
    const lead = Number.isFinite(Number(leadRaw)) ?
      Math.min(MAX_LEAD_MINUTES, Math.max(0, Math.round(Number(leadRaw)))) :
      DEFAULT_LEAD_MINUTES;
    const dispatchAtMs = pickupAtMs === null ? now :
      Math.max(now, pickupAtMs - lead * 60 * 1000);
    const later = dispatchAtMs > now + 30 * 1000;
    update.dispatchAt = Timestamp.fromMillis(dispatchAtMs);
    update["dispatch.leadMinutes"] = lead;
    update.editedAt = FieldValue.serverTimestamp();
    update.editedBy = {uid: me.uid,
      name: me.manager.name || me.manager.email || ""};

    let resend = false;
    if (later) {
      update.status = "scheduled";
      update["dispatch.offeredAt"] = null;
    } else if (ride.status === "scheduled" || moved) {
      // Due now, or the job now goes somewhere else: offer it afresh.
      resend = true;
      update.status = "dispatching";
      update.declinedBy = [];
      // Offered afresh: an ordinary offer first, not a BID JOB.
      update.bidJob = FieldValue.delete();
      update["dispatch.missed"] = [];
      update["dispatch.queueDone"] = false;
      update["dispatch.reRings"] = 0;
      update["dispatch.offeredAt"] = FieldValue.serverTimestamp();
      update["dispatch.rounds"] = FieldValue.increment(1);
      if ((ride.dispatch || {}).mode === "queue") {
        update["dispatch.driverId"] = null;
      }
    }

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(rideRef);
      const nowRide = snap.exists ? snap.data() : null;
      if (!nowRide || !["scheduled", "dispatching"].includes(nowRide.status) ||
          nowRide.driverId) {
        throw new HttpsError("failed-precondition",
            "A driver accepted this job while you were editing it.");
      }
      if (newPhone) {
        contactsLib.writeContact(tx, rideRef, nowRide, newPhone, oldPhone);
      }
      tx.update(rideRef, update);
    });
    return {rideId: rideRef.id, status: update.status || ride.status,
      fare: update.fare ? update.fare.total : (ride.fare || {}).total,
      resent: resend};
  }, "editFleetBooking");

  /* The office sends one of its drivers a short message. It arrives as a
     notification; the driver phones the office to answer. */
  out.messageFleetDriver = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const driverId = text(data && data.driverId, 128);
    const body = text(data && data.text, 1000);
    if (!driverId || !body) {
      throw new HttpsError("invalid-argument", "Write a message first.");
    }
    const snap = await db.collection("drivers").doc(driverId).get();
    if (!snap.exists || snap.data().fleetId !== me.fleetId) {
      throw new HttpsError("not-found", "Not one of your drivers.");
    }
    const notified = await sendPush([driverId], {
      title: `Message from ${me.fleet.name}`,
      body,
      channelId: "messages",
      data: {type: "fleet_chat"},
    });
    await addChatMessage(me.fleetId, driverId, {from: "office", text: body,
      byUid: me.uid, byName: me.manager.name || me.manager.email || "Office",
      notified}, snap.data());
    return {notified};
  });

  /* ------------------- office and driver messages ---------------------- */

  /* One thread per driver: fleets/{fleetId}/driverChats/{driverId}
     {driverName, lastText, lastAt, lastFrom, unreadOffice, unreadDriver},
     messages in .../messages. The office writes through messageFleetDriver,
     the driver (app, Fleet > Messages) through messageFleetOffice. Staff
     and that driver read it (rules); only these functions write. */
  const chatRef = (fleetId, driverId) => db.collection("fleets").doc(fleetId)
      .collection("driverChats").doc(driverId);

  /**
   * Adds a message to a driver's thread with the office.
   * @param {string} fleetId Fleet.
   * @param {string} driverId Driver.
   * @param {Object} m {from: "office"|"driver", text, byUid, byName}
   * @param {Object} driver Driver data (for the name).
   * @return {Promise<void>}
   */
  async function addChatMessage(fleetId, driverId, m, driver) {
    const ref = chatRef(fleetId, driverId);
    const now = new Date().toISOString();
    await ref.collection("messages").add(Object.assign({}, m, {
      createdAt: FieldValue.serverTimestamp(), at: now}));
    await ref.set({
      driverId,
      driverName: [driver.firstName, driver.lastName].filter(Boolean)
          .join(" ") || driver.fullName || driver.name || "Driver",
      lastText: m.text.slice(0, 140), lastAt: now, lastFrom: m.from,
      [m.from === "office" ? "unreadDriver" : "unreadOffice"]:
        FieldValue.increment(1),
    }, {merge: true});
  }

  /* The driver writes to their fleet's office. */
  out.messageFleetOffice = functions.https.onCall(async (data, context) => {
    if (!context.auth) throw new HttpsError("unauthenticated", "Sign in.");
    const uid = context.auth.uid;
    const body = text(data && data.text, 1000);
    if (!body) throw new HttpsError("invalid-argument", "Write a message.");
    const snap = await db.collection("drivers").doc(uid).get();
    const driver = snap.exists ? snap.data() : null;
    if (!driver || !driver.fleetId) {
      throw new HttpsError("failed-precondition",
          "You're not driving for a taxi firm.");
    }
    await addChatMessage(driver.fleetId, uid, {from: "driver", text: body,
      byUid: uid}, driver);
    return {ok: true};
  });

  /* Marks a thread read: by the office (driverId given) or the driver. */
  out.markFleetChatRead = functions.https.onCall(async (data, context) => {
    if (!context.auth) throw new HttpsError("unauthenticated", "Sign in.");
    if (data && data.driverId) {
      const me = await assertFleetManager(context, false);
      await chatRef(me.fleetId, text(data.driverId, 128))
          .set({unreadOffice: 0}, {merge: true});
      return {ok: true};
    }
    const d = (await db.collection("drivers").doc(context.auth.uid).get())
        .data() || {};
    if (d.fleetId) {
      await chatRef(d.fleetId, context.auth.uid)
          .set({unreadDriver: 0}, {merge: true});
    }
    return {ok: true};
  });

  /* ---------------------- a driver's contact details ------------------ */

  /**
   * Who may see and change a driver's contact details: TakeARoute admins,
   * and staff of the fleet the driver works for.
   * @param {Object} context Callable context.
   * @param {string} driverId Driver.
   * @return {Promise<Object>} {isAdmin, by, driver}
   */
  async function contactAccess(context, driverId) {
    if (!context.auth) throw new HttpsError("unauthenticated", "Sign in.");
    const snap = driverId ?
      await db.collection("drivers").doc(driverId).get() : null;
    if (!snap || !snap.exists) {
      throw new HttpsError("not-found", "No such driver.");
    }
    const asAdmin = await adminAllowed(db, context, HttpsError);
    const driver = await privacy.withPrivate(driverId, snap.data());
    if (asAdmin) {
      return {isAdmin: true, by: asAdmin.name || asAdmin.email ||
        "TakeARoute", driver};
    }
    const me = await assertFleetManager(context, false);
    if (snap.data().fleetId !== me.fleetId) {
      throw new HttpsError("permission-denied", "Not one of your drivers.");
    }
    return {isAdmin: false, by: `${me.manager.name || me.manager.email ||
      "Staff"}, ${me.fleet.name || "fleet"}`, driver};
  }

  /**
   * The sign-in account behind a driver, or null.
   * @param {string} uid Driver.
   * @return {Promise<?Object>} Auth user record.
   */
  const authUser = (uid) => admin.auth().getUser(uid).catch(() => null);

  /* A driver's email and phone, wherever they were saved: the driver
     record, their app account (an email sign-up keeps the email there) or
     their sign-in. */
  out.driverContact = functions.https.onCall(async (data, context) => {
    const driverId = text(data && data.driverId, 128);
    const {isAdmin, driver} = await contactAccess(context, driverId);
    const user = (await db.collection("users").doc(driverId).get()).data() ||
      {};
    const auth = await authUser(driverId);
    const providers = ((auth && auth.providerData) || [])
        .map((x) => x.providerId);
    const email = driver.email || user.email || (auth && auth.email) || "";
    // Email sign-ups keep it on the app account: copy it to the driver
    // record so lists and searches show it too.
    if (email && !driver.email) {
      await privacy.privateRef(driverId).set({email}, {merge: true})
          .catch(() => null);
    }
    return {
      email,
      phone: driver.phoneNumber || driver.phone || user.phoneNumber ||
        (auth && auth.phoneNumber) || "",
      signsInWith: providers.includes("password") ? "email" :
        providers.includes("phone") ? "phone" : (providers[0] || ""),
      canEditEmail: isAdmin,
    };
  });

  /* The phone numbers of this fleet's drivers, its applicants and the
     drivers it removed, for its driver pages. Numbers are private
     (functions/privacy.js), so they come from here and not from the driver
     records. */
  out.fleetDriverPhones = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const drivers = db.collection("drivers");
    const lists = await Promise.all([
      drivers.where("fleetId", "==", me.fleetId).get(),
      drivers.where("fleetRequest.fleetId", "==", me.fleetId).get(),
      drivers.where("removedFromFleetId", "==", me.fleetId).get(),
    ]);
    const ids = new Set();
    lists.forEach((l) => l.docs.forEach((d) => ids.add(d.id)));
    const refs = [...ids].map((id) => privacy.privateRef(id));
    const secrets = refs.length ? await db.getAll(...refs) : [];
    const phones = {};
    secrets.forEach((s) => {
      const phone = s.exists && (s.data().phoneNumber || s.data().phone);
      if (phone) phones[s.id] = phone;
    });
    // Drivers who signed up with their phone number may only have it on
    // their app account or their sign-in, as driverContact also finds.
    const missing = [...ids].filter((id) => !phones[id]);
    if (missing.length) {
      const users = await db.getAll(
          ...missing.map((id) => db.collection("users").doc(id)));
      users.forEach((u) => {
        const phone = u.exists && (u.data().phoneNumber || u.data().phone);
        if (phone) phones[u.id] = phone;
      });
      const left = missing.filter((id) => !phones[id]);
      for (let i = 0; i < left.length; i += 100) {
        const r = await admin.auth()
            .getUsers(left.slice(i, i + 100).map((uid) => ({uid})))
            .catch(() => ({users: []}));
        r.users.forEach((a) => {
          if (a.phoneNumber) phones[a.uid] = a.phoneNumber;
        });
      }
    }
    return {phones};
  });

  /* Staff correct a driver's phone number (and admins their email). The
     phone is the one the office and passengers ring; it doesn't change how
     the driver signs in. An email change by an admin also changes the
     email they sign in with, if they sign in by email. */
  out.saveDriverContact = functions.https.onCall(async (data, context) => {
    const d = data || {};
    const driverId = text(d.driverId, 128);
    const {isAdmin, by, driver} = await contactAccess(context, driverId);
    // Only a real driver's sign-in: never an admin's or fleet staff's,
    // whose email or phone this would move to someone else's (an admin
    // could make a driver record for any account and so take over a super
    // admin; audit 13 Dec 2026, M1).
    const [asAdmin, asStaff] = await Promise.all([
      db.collection("admins").doc(driverId).get(),
      db.collection("fleetManagers").doc(driverId).get(),
    ]);
    if (asAdmin.exists || asStaff.exists) {
      throw new HttpsError("failed-precondition",
          "This account is a staff login. Change it on the staff page.");
    }
    if (driver.onboardingComplete !== true) {
      throw new HttpsError("failed-precondition",
          "This driver hasn't finished applying yet.");
    }
    const update = {};
    const userUpdate = {};
    if (d.phone !== undefined) {
      const phone = toE164(d.phone);
      if (!phone || !/^\+\d{8,15}$/.test(phone)) {
        throw new HttpsError("invalid-argument",
            "Enter a phone number, for example 07700 900123.");
      }
      // One driver account per number, however it was typed.
      await phoneOwners.claimOrRefuse(driverId, phone);
      update.phoneNumber = phone;
      userUpdate.phoneNumber = phone;
    }
    if (d.email !== undefined) {
      if (!isAdmin) {
        throw new HttpsError("permission-denied",
            "Only TakeARoute can change a driver's email.");
      }
      const email = text(d.email, 200).toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new HttpsError("invalid-argument", "Enter a valid email.");
      }
      const auth = await authUser(driverId);
      if (auth && auth.email !== email) {
        try {
          await admin.auth().updateUser(driverId, {email});
        } catch (error) {
          throw new HttpsError("already-exists",
              error.code === "auth/email-already-exists" ?
                "Another account already uses that email." :
                "Could not change the email.");
        }
      }
      update.email = email;
      userUpdate.email = email;
    }
    if (!Object.keys(update).length) {
      throw new HttpsError("invalid-argument", "Nothing to save.");
    }
    update.contactUpdatedAt = new Date().toISOString();
    update.contactUpdatedBy = by;
    await privacy.privateRef(driverId).set(update, {merge: true});
    // Who changed it shows on the fleet's driver page; the number does not.
    await db.collection("drivers").doc(driverId).update({
      contactUpdatedAt: update.contactUpdatedAt,
      contactUpdatedBy: update.contactUpdatedBy,
    });
    await db.collection("users").doc(driverId).set(userUpdate, {merge: true});
    return Object.assign({ok: true}, update);
  });

  /* General notification: the office sends one message to many of its
     drivers. Each driver gets it as a push and in the app's Inbox (one
     announcements doc each, audience "user": notifyAnnouncement pushes it,
     and the Inbox already shows messages "For you"). Logged in
     fleets/{id}/notices. */
  const NOTICE_TO = ["all", "online", "offline"];
  const NOTICES_PER_DAY = 30;
  out.sendFleetNotice = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const d = data || {};
    const title = text(d.title, 80);
    const body = text(d.body, 1000);
    const to = NOTICE_TO.includes(d.to) ? d.to : "all";
    const vehicleType = d.vehicleType ? text(d.vehicleType, 40) : "";
    if (!title || !body) {
      throw new HttpsError("invalid-argument",
          "Write a title and a message.");
    }
    const fleetRef = db.collection("fleets").doc(me.fleetId);
    const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const recent = await fleetRef.collection("notices")
        .where("sentAt", ">", since).get();
    if (recent.size >= NOTICES_PER_DAY) {
      throw new HttpsError("resource-exhausted",
          "That's a lot of notices today. Try again tomorrow.");
    }
    const drivers = (await db.collection("drivers")
        .where("fleetId", "==", me.fleetId).get()).docs.filter((s) => {
      const x = s.data();
      if (x.approved !== true || x.blocked === true) return false;
      const online = x.status === "online" || x.isOnRide === true;
      if (to === "online" && !online) return false;
      if (to === "offline" && online) return false;
      // Old Plus and Eco cars count as Normal (RouteMini).
      const own = ["RoutePlus", "RouteEco"].includes(x.vehicleType) ?
        "RouteMini" : x.vehicleType || "RouteMini";
      if (vehicleType && own !== vehicleType) {
        return false;
      }
      return true;
    });
    if (!drivers.length) {
      throw new HttpsError("failed-precondition",
          "None of your drivers match who you chose to send it to.");
    }
    const fleetName = me.fleet.name || "Your taxi firm";
    const noticeRef = fleetRef.collection("notices").doc();
    const sentAt = new Date().toISOString();
    for (let i = 0; i < drivers.length; i += 400) {
      const batch = db.batch();
      drivers.slice(i, i + 400).forEach((s) => {
        batch.set(db.collection("announcements").doc(), {
          audience: "user", userId: s.id,
          title: `${fleetName}: ${title}`, body,
          fromFleetId: me.fleetId, noticeId: noticeRef.id,
          createdAt: FieldValue.serverTimestamp(),
        });
      });
      await batch.commit();
    }
    await noticeRef.set({title, body, to, vehicleType: vehicleType || null,
      count: drivers.length, sentAt, sentBy: me.uid,
      sentByName: me.manager.name || me.manager.email || ""});
    return {ok: true, count: drivers.length};
  });

  out.cancelFleetBooking = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const rideId = text(data && data.rideId, 128);
    const reason = text(data && data.reason, 200) || "cancelled_by_operator";
    const rideRef = db.collection("rides").doc(rideId);
    let driverId = null;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(rideRef);
      const ride = snap.exists ? snap.data() : null;
      if (!ride || ride.fleetId !== me.fleetId || ride.source !== "phone") {
        throw new HttpsError("not-found", "Not one of your bookings.");
      }
      if (["completed", "cancelled", "ongoing"].includes(ride.status)) {
        throw new HttpsError("failed-precondition", ride.status === "ongoing" ?
          "The trip has started. The driver can end it in the app." :
          "This booking has already ended.");
      }
      driverId = ride.driverId || null;
      tx.update(rideRef, {
        status: "cancelled",
        cancelledBy: "operator",
        cancelReason: reason,
        cancelledAt: FieldValue.serverTimestamp(),
        cancelledByUid: me.uid,
      });
    });
    if (driverId) {
      await sendPush([driverId], {
        title: "Job cancelled",
        body: `${me.fleet.name} cancelled this booking. ` +
          "You are free for the next one.",
        channelId: "trip-updates",
        data: {type: "trip", rideId},
      }).catch(() => null);
    }
    return {ok: true};
  });

  /* The owner saves the fleet's zones (circles) and how long a queued
     driver has to answer. */
  out.saveFleetZones = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, true);
    const raw = Array.isArray(data && data.zones) ? data.zones : [];
    if (raw.length > MAX_ZONES) {
      throw new HttpsError("invalid-argument",
          `A fleet can have up to ${MAX_ZONES} zones.`);
    }
    const used = new Set();
    const zones = raw.map((z, i) => {
      const name = text(z && z.name, 40);
      const center = point(z && z.center);
      const radiusKm = Number(z && z.radiusKm);
      if (!name || !center) {
        throw new HttpsError("invalid-argument",
            `Zone ${i + 1} needs a name and a centre.`);
      }
      if (!(radiusKm >= 0.2 && radiusKm <= 30)) {
        throw new HttpsError("invalid-argument",
            `${name}: the radius must be between 0.15 and 18 miles.`);
      }
      let id = text(z.id, 20).replace(/[^A-Za-z0-9]/g, "");
      while (!id || used.has(id)) {
        id = Math.random().toString(36).slice(2, 10);
      }
      used.add(id);
      return {id, name, center, radiusKm: Math.round(radiusKm * 10) / 10};
    });
    const secondsRaw = Number(data && data.queueOfferSeconds);
    const queueOfferSeconds = Number.isFinite(secondsRaw) ?
      Math.min(180, Math.max(20, Math.round(secondsRaw))) :
      me.fleet.queueOfferSeconds || DEFAULT_QUEUE_OFFER_SECONDS;
    await db.collection("fleets").doc(me.fleetId).update({
      zones, zoneCount: zones.length, queueOfferSeconds,
      updatedAt: FieldValue.serverTimestamp(),
    });
    await refreshQueue(me.fleetId, zones).catch(() => null);
    return {zones, queueOfferSeconds};
  });

  /* The office calls a customer or one of its drivers. Twilio rings the
     operator's own phone first, then connects them; both see the
     TakeARoute number, so the operator's number stays private. */
  out.fleetCall = functions
      .runWith({secrets: TWILIO_SECRETS})
      .https.onCall(async (data, context) => {
        const me = await assertFleetManager(context, false);
        const d = data || {};

        const typed = d.myPhone ? toE164(d.myPhone) : null;
        if (d.myPhone && !typed) {
          throw new HttpsError("invalid-argument",
              "Your phone number does not look right.");
        }
        const mine = typed || toE164(me.manager.phone);
        if (!mine) {
          throw new HttpsError("failed-precondition",
              "Add the phone you take calls on first.");
        }
        if (typed && typed !== me.manager.phone) {
          await db.collection("fleetManagers").doc(me.uid)
              .update({phone: typed}).catch(() => null);
        }

        let other = null;
        let label = "";
        let who = null;
        if (d.to === "driver") {
          const driverId = text(d.driverId, 128);
          const snap = driverId ?
            await db.collection("drivers").doc(driverId).get() : null;
          const drv = snap && snap.exists ? snap.data() : null;
          // A driver from outside who has one of this fleet's network jobs
          // may be called about it, through the office line as usual.
          const job = drv && drv.fleetId !== me.fleetId && drv.currentRideId ?
            await db.collection("rides").doc(drv.currentRideId).get() : null;
          const onOurJob = Boolean(job && job.exists &&
            job.data().fleetId === me.fleetId &&
            job.data().driverId === driverId);
          if (!drv || (drv.fleetId !== me.fleetId && !onOurJob)) {
            throw new HttpsError("not-found", "Not one of your drivers.");
          }
          other = await phoneFor("drivers", driverId);
          label = [drv.firstName, drv.lastName].filter(Boolean).join(" ") ||
            drv.name || "your driver";
          who = {driverId};
        } else {
          other = toE164(d.phone);
          if (!other) {
            throw new HttpsError("invalid-argument",
                "Enter the customer's phone number.");
          }
          // Only people the fleet knows: a contact card is made as soon as
          // a number is typed on the booking form, and someone who rang
          // the office can be rung back.
          const office = db.collection("fleets").doc(me.fleetId);
          const card = await office.collection("customers").doc(other).get();
          if (!card.exists) {
            const called = await office.collection("phoneCalls")
                .where("from", "==", other).limit(1).get();
            if (called.empty) {
              throw new HttpsError("not-found",
                  "That number is not one of your customers.");
            }
          }
          label = (card.exists && card.data().name) || "your customer";
          who = {customer: other};
        }
        if (!other) {
          throw new HttpsError("failed-precondition",
              "There is no phone number on file for them.");
        }
        if (other === mine) {
          throw new HttpsError("invalid-argument",
              "That is your own number.");
        }

        const twilio = twilioConfig();

        // A daily cap per fleet.
        const day = new Date().toISOString().slice(0, 10);
        const countRef = db.collection("fleets").doc(me.fleetId)
            .collection("callDays").doc(day);
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(countRef);
          const count = snap.exists ? snap.data().count || 0 : 0;
          if (count >= MAX_FLEET_CALLS_PER_DAY) {
            throw new HttpsError("resource-exhausted",
                "Your fleet has reached today's call limit.");
          }
          tx.set(countRef, {count: count + 1}, {merge: true});
        });

        const result = await bridgeCall(twilio, mine, other,
            `Connecting you to ${label}.`);
        await db.collection("fleets").doc(me.fleetId).collection("calls")
            .add(Object.assign({
              callSid: result.sid || null,
              by: me.uid,
              rideId: text(d.rideId, 128) || null,
              createdAt: FieldValue.serverTimestamp(),
            }, who)).catch(() => null);
        return {connecting: true, to: label};
      });

  /* Rings the right drivers whenever a phone job starts dispatching, is
     sent again, or a driver gives it back. */
  out.dispatchFleetJob = functions.firestore
      .document("rides/{rideId}")
      .onWrite(async (change, context) => {
        if (!change.after.exists) return null;
        const after = change.after.data();
        // Real phone jobs have no passenger account on them; a fake one
        // written from the passenger app must never ring the fleet.
        if (after.source !== "phone" || after.riderId) return null;
        const before = change.before.exists ? change.before.data() : null;
        const rideId = context.params.rideId;

        // A driver gave the job back (the app sets status dispatching and
        // driverId null). A job the office sent to that driver by name goes
        // back to the office, held, for the operator to send again. Others
        // are sent on by themselves: the same queue carries on and a
        // whole-fleet job rings the fleet again. The driver who gave it back
        // is not asked again. The office still sees who returned it and can
        // resend or cancel.
        if (before && ["accepted", "arrived"].includes(before.status) &&
            after.status === "dispatching" && !after.driverId &&
            before.driverId) {
          const old = after.dispatch || {};
          if (old.mode === "driver") {
            await holdIfStill(change.after.ref, (cur) =>
              cur.status === "dispatching" && !cur.driverId &&
              (cur.dispatch || {}).mode === "driver" &&
              (cur.dispatch || {}).driverId === old.driverId,
            Object.assign(heldForOffice(before.driverId, "gave_back"),
                {declinedBy: FieldValue.arrayUnion(before.driverId)}));
            return null;
          }
          // Given back after it was taken: out again as a BID JOB to every
          // available fleet driver in range (bidJobs.js), first to accept
          // gets it. With BID JOBs off, as before: the queue carries on, or
          // the whole fleet is rung again.
          const bidOn = bidJobs.settings(await loadAppConfig()).enabled === 1;
          const toQueue = old.mode === "queue" && !bidOn;
          await change.after.ref.update({
            "declinedBy": FieldValue.arrayUnion(before.driverId),
            // Not asked again, even when the BID JOB asks everyone else.
            "gaveBackBy": FieldValue.arrayUnion(before.driverId),
            "dispatch.mode": toQueue ? "queue" : "all",
            "dispatch.nearest": old.nearest === true,
            "dispatch.driverId": null,
            "dispatch.queueDone": false,
            "dispatch.returnedBy": before.driverId,
            "dispatch.returnedAt": FieldValue.serverTimestamp(),
            "dispatch.autoResent": true,
            "dispatch.reRings": 0,
            "dispatch.unansweredAt": FieldValue.delete(),
            // A queue picks the next driver itself; the whole fleet is rung
            // when offeredAt changes (bidJobs.open sets it for a BID JOB).
            "dispatch.offeredAt": toQueue || bidOn ? null :
              FieldValue.serverTimestamp(),
          });
          if (bidOn) {
            await bidJobs.open(change.after.ref, "given_back",
                {again: true, keep: [before.driverId]});
          }
          return null;
        }
        if (after.status !== "dispatching") return null;

        // The driver the office chose said no: back to the office, not on
        // to anyone else.
        const chosen = (after.dispatch || {}).mode === "driver" &&
          (after.dispatch || {}).driverId;
        if (chosen && (after.declinedBy || []).includes(chosen) &&
            !((before && before.declinedBy) || []).includes(chosen)) {
          await holdIfStill(change.after.ref, (cur) =>
            cur.status === "dispatching" && !cur.driverId &&
            (cur.dispatch || {}).mode === "driver" &&
            (cur.dispatch || {}).driverId === chosen &&
            (cur.declinedBy || []).includes(chosen),
          heldForOffice(chosen, "declined"));
          return null;
        }

        // Out to the whole fleet and a driver said no: if nobody else is
        // left in range, a second chance as a BID JOB (bidJobs.js).
        const wasDeclined = new Set((before && before.declinedBy) || []);
        if (before && before.status === "dispatching" && outToFleet(after) &&
            !after.bidJob &&
            (after.declinedBy || []).some((id) => !wasDeclined.has(id))) {
          const cfg = await loadAppConfig();
          const left = (await fleetPool(after))
              .some((p) => p.km <= cfg.dispatch.searchRadiusKm);
          if (!left) {
            await bidJobs.open(change.after.ref, "declined");
            return null;
          }
        }

        // By queue: pick the first driver in the pickup zone, and the next
        // one each time the current one says no (or runFleetQueues marks
        // them as not answering). offerNextInQueue writes the choice, which
        // brings us back here to ring them.
        const dispatch = after.dispatch || {};
        if (dispatch.mode === "queue") {
          const current = dispatch.driverId || null;
          const turnedDown = current &&
            (after.declinedBy || []).includes(current);
          if ((!current && !dispatch.queueDone) || turnedDown) {
            await offerNextInQueue(change.after.ref, after);
            return null;
          }
        }

        const offeredNow = !before || before.status !== "dispatching" ||
          toMillis(before.dispatch && before.dispatch.offeredAt) !==
            toMillis(after.dispatch && after.dispatch.offeredAt) ||
          (before.dispatch && before.dispatch.driverId) !==
            (after.dispatch && after.dispatch.driverId);
        if (!offeredNow || !after.dispatch || !after.dispatch.offeredAt) {
          return null;
        }
        await offerFleetJob(rideId, after);
        return null;
      });

  /* Each offer of a phone job to one driver (by name, by queue, to the
     nearest) is timed here: wait out the answer time, then, if it is still
     the same offer, move it on (offerRanOut). The phone's countdown is for
     show; this decides. runFleetQueues catches any this misses. */
  out.timeFleetOffers = functions.runWith({timeoutSeconds: 300}).firestore
      .document("rides/{rideId}")
      .onWrite(async (change) => {
        if (!change.after.exists) return null;
        const after = change.after.data();
        if (after.source !== "phone" || after.riderId ||
            after.status !== "dispatching") {
          return null;
        }
        const d = after.dispatch || {};
        const offeredMs = toMillis(d.offeredAt);
        if (!d.driverId || !offeredMs ||
            !["driver", "queue"].includes(d.mode)) {
          return null;
        }
        const before = change.before.exists ? change.before.data() : null;
        const b = (before && before.dispatch) || {};
        // The same offer as before this write. That includes a driver who
        // took it and gave it back: the hold for the office is
        // dispatchFleetJob's, not a missed offer.
        if (before && b.driverId === d.driverId &&
            toMillis(b.offeredAt) === offeredMs) {
          return null;
        }
        const fleet = d.offerSeconds ? null :
          (await db.collection("fleets").doc(after.fleetId).get()).data();
        const left = offeredMs + offerMsFor(after, fleet) - Date.now();
        // Longer than this function may run: left to runFleetQueues.
        if (left > 240 * 1000) return null;
        await waitThen(left + 700, async () => {
          if (await offerRanOut(change.after.ref, d.driverId, offeredMs)) {
            console.log(`Fleet job ${change.after.id}: no answer from ` +
              `${d.driverId} (${d.mode})`);
          }
        });
        return null;
      });

  /* Every minute: pre-booked jobs whose time has come are sent out. A pause
     for an unpaid subscription does not touch them: the passenger was
     promised a car and the bill is between the fleet and TakeARoute. When
     an admin has paused a fleet its work stops, so the job is cancelled (a
     web customer is texted and their card released) and an admin is alerted
     to ring anyone else. A closed fleet cannot have open jobs. A ride a
     passenger booked for later in the app is "scheduled" the same way, but
     goes out to app drivers as "searching" (bookLater.js dispatchDue),
     never to a fleet as "dispatching". */
  out.dispatchScheduledRides = functions.pubsub
      .schedule("every 1 minutes")
      .onRun(async () => {
        const due = await db.collection("rides")
            .where("status", "==", "scheduled")
            .where("dispatchAt", "<=", Timestamp.now())
            .limit(100)
            .get();
        const fleets = {};
        for (const doc of due.docs) {
          const ride = doc.data();
          if (ride.source !== "phone") {
            if (deps.bookLater) await deps.bookLater.dispatchDue(doc);
            continue;
          }
          if (ride.fleetId && !(ride.fleetId in fleets)) {
            fleets[ride.fleetId] = (await db.collection("fleets")
                .doc(ride.fleetId).get()).data() || null;
          }
          const fleet = ride.fleetId ? fleets[ride.fleetId] : null;
          const stopped = Boolean(fleet && fleet.status === "suspended" &&
            fleet.suspendedReason !== "unpaid");
          const moved = await db.runTransaction(async (tx) => {
            const snap = await tx.get(doc.ref);
            if (!snap.exists || snap.data().status !== "scheduled") {
              return false;
            }
            tx.update(doc.ref, stopped ? {
              status: "cancelled",
              cancelledBy: "system",
              cancelReason: "fleet_paused",
              cancelledAt: FieldValue.serverTimestamp(),
            } : {
              "status": "dispatching",
              "dispatch.offeredAt": FieldValue.serverTimestamp(),
              "dispatch.rounds": FieldValue.increment(1),
            });
            return true;
          }).catch((error) => {
            console.error("Could not send booking:", doc.id, error.message);
            return false;
          });
          if (moved && stopped) {
            await paymentAlerts.raise("fleet_paused_job_cancelled", doc.id, {
              title: "Booked job cancelled: its fleet is paused",
              detail: `Customer ${(ride.customer || {}).phone || "unknown"}` +
                " may need a call.",
              rideId: doc.id, fleetId: ride.fleetId,
            });
          }
        }
        if (due.size) console.log(`Sent ${due.size} booked job(s)`);
        return null;
      });

  /* Every minute: zone queues follow where free drivers are, and a queued
     job whose driver has not answered moves to the next in line. */
  out.runFleetQueues = functions.pubsub
      .schedule("every 1 minutes")
      .onRun(async () => {
        const fleets = await db.collection("fleets")
            .where("zoneCount", ">", 0).get();
        // Fleets read once per run, for jobs without their own answer time.
        const fleetCache = {};
        for (const f of fleets.docs) {
          const fleet = f.data();
          fleetCache[f.id] = fleet;
          if (fleet.status === "suspended") continue;
          await refreshQueue(f.id, fleet.zones || []).catch((error) => {
            console.error("Queue refresh failed:", f.id, error.message);
          });
        }

        // Offers to one driver that ran out and timeFleetOffers did not
        // move on (it was stopped, or the time is too long for it): by
        // queue or nearest the next driver is rung, by name it is held for
        // the office. Equality filters only, so no composite index is
        // needed.
        const [queued, named] = await Promise.all(["queue", "driver"]
            .map((mode) => db.collection("rides")
                .where("status", "==", "dispatching")
                .where("dispatch.mode", "==", mode)
                .limit(200).get()));
        let moved = 0;
        for (const doc of queued.docs.concat(named.docs)) {
          const ride = doc.data();
          if (ride.source !== "phone") continue;
          const current = ride.dispatch && ride.dispatch.driverId;
          const offered = toMillis(ride.dispatch && ride.dispatch.offeredAt);
          if (!current || !offered ||
              (ride.declinedBy || []).includes(current)) {
            continue;
          }
          if (!ride.dispatch.offerSeconds && !(ride.fleetId in fleetCache)) {
            fleetCache[ride.fleetId] = (await db.collection("fleets")
                .doc(ride.fleetId).get()).data() || null;
          }
          if (Date.now() - offered < offerMsFor(ride,
              fleetCache[ride.fleetId])) {
            continue;
          }
          if (await offerRanOut(doc.ref, current, offered)) moved++;
        }
        if (moved) console.log(`Queue: ${moved} unanswered offer(s) moved on`);

        // Whole-fleet offers nobody answered ring again, a few times, so a
        // job does not sit waiting for the office to notice it. New drivers
        // who came online in the meantime are included.
        const appCfg = await loadAppConfig();
        const bidAfterMs = 1000 * (Number(bidJobs.settings(appCfg)
            .afterSeconds) || 60);
        const open = await db.collection("rides")
            .where("status", "==", "dispatching")
            .where("source", "==", "phone")
            .limit(300).get();
        let rung = 0;
        for (const doc of open.docs) {
          const ride = doc.data();
          const d = ride.dispatch || {};
          // Nobody has taken it for a while: the office should look. The
          // clock restarts when the job is resent or a driver gives it back.
          const waitingSince = Math.max(toMillis(ride.dispatchAt) || 0,
              toMillis(d.returnedAt) || 0);
          if (!d.unansweredAt && waitingSince &&
              Date.now() - waitingSince > JOB_UNANSWERED_MS) {
            await doc.ref.update({
              "dispatch.unansweredAt": FieldValue.serverTimestamp(),
            }).catch(() => null);
          }
          const toFleet = outToFleet(ride);
          const offered = toMillis(d.offeredAt);
          if (!toFleet || !offered) continue;
          // A BID JOB rings again every bidJobs.ringEverySeconds, to every
          // driver in range, those who declined it included, until someone
          // takes it (bidJobs.js timeBidJobs); this catches a ring it
          // missed.
          if (ride.bidJob) {
            if (await bidJobs.ringIfOverdue(doc, appCfg)) rung++;
            continue;
          }
          if ((d.reRings || 0) >= MAX_RE_RINGS) continue;
          // Nobody answered the first ring within bidJobs.afterSeconds
          // (also when nobody was in range to ring): instead of ringing the
          // same drivers again, open it as a BID JOB (it rings them, and
          // anyone who only missed a queue offer, highlighted). With BID
          // JOBs off it is rung again a few times, every RE_RING_MS.
          if (Date.now() - offered < bidAfterMs) continue;
          if (await bidJobs.open(doc.ref, "unanswered")) {
            rung++;
            continue;
          }
          if (Date.now() - offered < RE_RING_MS) continue;
          await db.runTransaction(async (tx) => {
            const snap = await tx.get(doc.ref);
            const now = snap.exists ? snap.data() : null;
            if (!now || now.status !== "dispatching" ||
                toMillis((now.dispatch || {}).offeredAt) !== offered) {
              return;
            }
            tx.update(doc.ref, {
              "dispatch.offeredAt": FieldValue.serverTimestamp(),
              "dispatch.reRings": FieldValue.increment(1),
            });
          }).then(() => rung++).catch((error) => {
            console.error("Re-ring failed:", doc.id, error.message);
          });
        }
        if (rung) console.log(`Re-rang ${rung} unanswered fleet job(s)`);
        return null;
      });

  /**
   * One online driver as the national desk's board shows them: who, which
   * car, where and whether free. Nothing private (no phone, documents,
   * bank, membership), and no more than the map and the "Send to" list
   * use.
   * @param {Object} snap Driver snapshot.
   * @return {Object} Board entry.
   */
  function boardEntry(snap) {
    const d = snap.data();
    const loc = d.location && Number.isFinite(Number(d.location.latitude)) &&
      Number.isFinite(Number(d.location.longitude)) ?
      {latitude: Number(d.location.latitude),
        longitude: Number(d.location.longitude)} : null;
    return {
      id: snap.id,
      name: [d.firstName, d.lastName].filter(Boolean).join(" ") ||
        d.name || d.fullName || "Driver",
      vehicleType: d.vehicleType || "RouteMini",
      registrationNumber: String(d.registrationNumber ||
        d.vehicleRegistration || "").slice(0, 16),
      car: [d.vehicleColor, d.vehicleMake, d.vehicleModel].filter(Boolean)
          .join(" ").slice(0, 60),
      // Their own fleet, or null for an independent driver.
      fleetName: d.fleetId ? d.fleetName || "A fleet" : null,
      status: d.status === "on_ride" || d.isOnRide === true ? "on_ride" :
        "online",
      isOnRide: d.isOnRide === true || d.status === "on_ride",
      location: loc,
      heading: Number.isFinite(Number(d.heading)) ? Number(d.heading) : null,
      lastUpdated: d.lastUpdated || null,
      // May be given a job now (approved, documents in date, membership
      // paid, not resting or on a penalty), and app filters dispatch keeps
      // to, so the desk does not choose a driver the server would refuse.
      approved: canWork(d),
      stale: positionStale(d),
      cashJobs: d.cashJobs === false || feeBlocked(d) ? false : true,
      jobTypes: Array.isArray(d.jobTypes) ? d.jobTypes : null,
      minJobFare: Number(d.minJobFare) > 0 ? Number(d.minJobFare) : null,
    };
  }

  /* Every minute: the national desk's board of every online driver
     (nationalBoard/{fleetId}), for its portal's map and driver list. One
     document, read by the desk's staff (firestore.rules), instead of the
     desk listening to every driver record: those change every few seconds
     and carry more than the desk needs. Boards of a fleet that is no longer
     the national desk are taken down. */
  out.refreshNationalBoards = functions.pubsub
      .schedule("every 1 minutes")
      .onRun(async () => {
        const [desks, boards] = await Promise.all([
          db.collection("fleets").where("nationalDesk", "==", true).get(),
          db.collection("nationalBoard").get()]);
        const live = desks.docs.filter((f) => f.data().status !== "suspended");
        await Promise.all(boards.docs
            .filter((b) => !live.some((f) => f.id === b.id))
            .map((b) => b.ref.delete().catch(() => null)));
        if (!live.length) return null;
        const online = await db.collection("drivers")
            .where("status", "in", ["online", "on_ride"]).get();
        const drivers = online.docs
            // Apple's App Review driver is never shown or sent a real job.
            .filter((snap) => snap.data().appReview !== true)
            .map(boardEntry);
        const board = {
          drivers: drivers.slice(0, MAX_BOARD_DRIVERS),
          count: drivers.length,
          capped: drivers.length > MAX_BOARD_DRIVERS,
          updatedAt: FieldValue.serverTimestamp(),
        };
        await Promise.all(live.map((f) => db.collection("nationalBoard")
            .doc(f.id).set(board).catch((error) => {
              console.error("National board failed:", f.id, error.message);
            })));
        return null;
      });

  /* A fleet driver accepted an ordinary app job: tag it with the fleet, so
     the earnings go to the fleet's wallet and it shows on their
     statement. */
  out.tagFleetRides = functions.firestore
      .document("rides/{rideId}")
      .onUpdate(async (change) => {
        const before = change.before.data();
        const after = change.after.data();
        if (after.source === "phone" || !after.driverId ||
            before.driverId === after.driverId ||
            after.status !== "accepted") {
          return null;
        }
        const snap = await db.collection("drivers").doc(after.driverId).get();
        // Only company drivers' app trips are the fleet's (their fares go
        // to its wallet); a self-employed driver's stay their own.
        const fleetId = snap.exists && fleetTypeOf(snap.data()) === "company" ?
          snap.data().fleetId || null : null;
        if ((after.fleetId || null) === fleetId) return null;
        await change.after.ref.update({
          fleetId,
          fleetName: fleetId ? snap.data().fleetName || null : null,
        });
        return null;
      });

  /* A network job (onNetwork) was taken: record whether the driver is
     outside the booking fleet, and which fleet's books it goes in (another
     fleet's company driver's), for settleFleetJob. Written on every
     acceptance, so a job given back and taken by someone else is right. */
  out.tagNetworkJobs = functions.firestore
      .document("rides/{rideId}")
      .onUpdate(async (change) => {
        const before = change.before.data();
        const after = change.after.data();
        if (after.source !== "phone" || !onNetwork(after)) return null;
        // Given back: the driver's own fleet stops seeing it (driverFleetId,
        // below) until someone takes it again.
        if (!after.driverId) {
          if (before.driverId && after.driverFleetId) {
            await change.after.ref.update(
                {driverFleetId: FieldValue.delete()});
          }
          return null;
        }
        if (before.driverId === after.driverId ||
            after.status !== "accepted") {
          return null;
        }
        const snap = await db.collection("drivers").doc(after.driverId).get();
        const d = snap.exists ? snap.data() : {};
        const outside = (d.fleetId || null) !== after.fleetId;
        const fleetId = outside && d.fleetId &&
          fleetTypeOf(d) === "company" ? d.fleetId : null;
        await change.after.ref.update({networkDriver: outside ? {
          outside: true, fleetId,
          fleetName: fleetId ? d.fleetName || null : null,
          at: FieldValue.serverTimestamp(),
        } : FieldValue.delete(),
        // The fleet the driver belongs to (company or self-employed), when
        // it is not the fleet that booked the job: that fleet's office sees
        // the job on its own dashboard too (firestore.rules, rides read),
        // as "a job your driver did for the National booking centre".
        driverFleetId: outside && d.fleetId ? d.fleetId :
          FieldValue.delete()});
        console.log(`Network job ${change.after.id} taken by ` +
          `${after.driverId}` + (outside ? (fleetId ?
            ` (company driver of ${fleetId})` : " (their own fare)") :
            " (the fleet's own driver)"));
        return null;
      });

  /**
   * Whether a phone job's price belongs on its customer's journey: a plain
   * A to B, for a known number, that went ahead or is still due to.
   * @param {?Object} r Ride data.
   * @return {boolean} Priced.
   */
  function journeyPriced(r) {
    return Boolean(r) && r.source === "phone" &&
      typeof r.fleetId === "string" && Boolean(r.customer) &&
      typeof r.customer.phone === "string" && r.customer.phone !== "" &&
      !(r.stops || []).length && Boolean(r.pickupLocation) &&
      Boolean(r.dropoffLocation) &&
      !["cancelled", "canceled", "payment_pending"].includes(r.status) &&
      journeyTotal(r) > 0;
  }

  /**
   * A journey's route, as rememberCustomer matches them.
   * @param {Object} from Pickup point.
   * @param {Object} to Drop-off point.
   * @return {string} Key.
   */
  function routeKey(from, to) {
    return `${String(from.address).toLowerCase()}|` +
      String(to.address).toLowerCase();
  }

  /**
   * Changes one journey on a customer's card in a transaction. Nothing
   * happens if the card is gone.
   * @param {string} fleetId Fleet.
   * @param {string} phone Customer's number (the card's id).
   * @param {string} route routeKey of the journey.
   * @param {Function} edit (journey or null) => the new journey, or
   *   undefined to leave the card as it is.
   * @return {Promise<void>}
   */
  async function editJourney(fleetId, phone, route, edit) {
    const ref = db.collection("fleets").doc(fleetId)
        .collection("customers").doc(phone);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const journeys = (snap.data().journeys || []).slice();
      const i = journeys.findIndex((j) => j && j.from && j.to &&
        routeKey(j.from, j.to) === route);
      const next = edit(i >= 0 ? journeys[i] : null);
      if (next === undefined) return;
      if (i >= 0) journeys[i] = next;
      else journeys.unshift(next);
      tx.update(ref, {journeys: journeys.slice(0, 10)});
    });
  }

  /* Keeps the price on the customer's journey (withJourneyPrice) right as a
     phone job goes: the full price once it is done, the new one when the
     office changes it, the new route or class when those change, and taken
     back when it is cancelled. Only acts when one of those changed. */
  out.keepJourneyPrices = functions.firestore
      .document("rides/{rideId}")
      .onUpdate(async (change, context) => {
        const after = change.after.data();
        if (after.source !== "phone" || typeof after.fleetId !== "string") {
          return null;
        }
        const rideId = context.params.rideId;
        const before = change.before.data();
        let was = journeyPriced(before) ? before : null;
        let now = journeyPriced(after) ? after : null;
        if (!was && !now) return null;
        // The card is keyed by the full number, which is in rideContacts
        // (customerContact.js); older rides still have it on the ride.
        const phones = await contactsLib.phonesForChange(rideId, before,
            after);
        const withPhone = (r, phone) => r && phone ?
          Object.assign({}, r, {customer: Object.assign({}, r.customer,
              {phone})}) : null;
        was = withPhone(was, phones.was);
        now = withPhone(now, phones.now);
        const sig = (r) => r ? JSON.stringify([r.customer.phone,
          routeKey(r.pickupLocation, r.dropoffLocation), r.rideType,
          journeyTotal(r), r.status === "completed",
          (r.fare || {}).agreedPrice === true]) : "";
        if (sig(was) === sig(now)) return null;
        const same = (a, b) => a.customer.phone === b.customer.phone &&
          routeKey(a.pickupLocation, a.dropoffLocation) ===
            routeKey(b.pickupLocation, b.dropoffLocation) &&
          a.rideType === b.rideType;
        try {
          if (was && (!now || !same(was, now))) {
            await editJourney(was.fleetId, was.customer.phone,
                routeKey(was.pickupLocation, was.dropoffLocation), (j) => {
                  const mine = j && j.prices && j.prices[was.rideType];
                  if (!mine || mine.rideId !== rideId) return undefined;
                  const prices = Object.assign({}, j.prices);
                  if (mine.prev) prices[was.rideType] = mine.prev;
                  else delete prices[was.rideType];
                  return Object.assign({}, j, {prices});
                });
          }
          if (now) {
            const clean = (p) => ({latitude: p.latitude,
              longitude: p.longitude, address: p.address});
            await editJourney(now.fleetId, now.customer.phone,
                routeKey(now.pickupLocation, now.dropoffLocation), (j) => {
                  const base = j || {from: clean(now.pickupLocation),
                    to: clean(now.dropoffLocation), rideType: now.rideType,
                    at: Timestamp.now()};
                  return Object.assign({}, base, {prices: withJourneyPrice(
                      base.prices, now.rideType, {total: journeyTotal(now),
                        currency: now.currency || (now.fare || {}).currency,
                        agreed: (now.fare || {}).agreedPrice === true,
                        rideId, done: now.status === "completed"})});
                });
          }
        } catch (error) {
          console.error("Journey price not kept:", rideId, error.message);
        }
        return null;
      });

  /* Daily: a fleet on a flat monthly plan pays its price on its billing
     date, from its wallet and then its saved card. A per-driver fleet is
     billed nothing: its drivers pay their own memberships. */
  /**
   * Bills one fleet if its bill is due: the plan's price from its wallet,
   * and any shortfall from its saved card.
   * @param {Object} doc Fleet snapshot.
   * @param {Object} cfg loadAppConfig().
   * @return {Promise<string>} What happened.
   */
  async function billOne(doc, cfg) {
    const fleet = doc.data();
    if (fleet.status === "suspended") return "suspended";
    const members = await db.collection("drivers")
        .where("fleetId", "==", doc.id).get();
    const drivers = {docs: members.docs.filter((d) =>
      fleetTypeOf(d.data()) === "company")};
    const count = drivers.docs.length;
    // Per driver, or the fleet's flat monthly price (fleetBilling.js).
    const bill = fleetBilling.billFor(fleet, count, cfg);
    // Per-driver plan: each driver pays their own membership, so the fleet
    // is billed nothing (the date still moves on).
    const amount = fleet.billingPlan === "monthly" ? bill.amount : 0;
    const price = bill.price;
    const walletRef = db.collection("fleetWallets").doc(doc.id);
    await db.runTransaction(async (tx) => {
      const fresh = await tx.get(doc.ref);
      const next = toMillis(fresh.data().nextBillingDate);
      if (!next || next > Date.now()) return;
      tx.update(doc.ref, {nextBillingDate: Timestamp.fromDate(
          addOneMonth(new Date(next))),
      billingPeriodStart: Timestamp.fromMillis(next)});
      if (!(amount > 0)) return;
      tx.set(walletRef, {
        availableBalance: FieldValue.increment(-amount),
        totalCharged: FieldValue.increment(amount),
        updatedAt: FieldValue.serverTimestamp(),
      }, {merge: true});
      tx.set(walletRef.collection("transactions").doc(), {
        type: "membership", amount: -amount, drivers: count,
        plan: fleet.billingPlan === "monthly" ? "monthly" : "per_driver",
        pricePerDriver: fleet.billingPlan === "monthly" ? null : price,
        driverIds: drivers.docs.map((d) => d.id),
        description: bill.description,
        createdAt: FieldValue.serverTimestamp(),
      });
    });
    console.log(`Fleet ${doc.id} billed ${amount} for ${count}`);
    if (!(amount > 0)) return "nothing to bill";
    // Anything the wallet could not cover goes on the saved card; no
    // card or a declined card starts the grace period.
    const paid = await fleetBilling.chargeShortfall(doc.id)
        .catch((error) => `error: ${error.message}`);
    console.log(`Fleet ${doc.id} billing: ${paid}`);
    return paid;
  }

  /**
   * Bills a fleet now if it is due (a monthly fleet is billed at the start of
   * each month, so it is due the day it starts).
   * @param {string} fleetId Fleet.
   * @return {Promise<string>} What happened.
   */
  async function billIfDue(fleetId) {
    const doc = await db.collection("fleets").doc(fleetId).get();
    const next = doc.exists ? toMillis(doc.data().nextBillingDate) : 0;
    if (!next || next > Date.now()) return "not due";
    return billOne(doc, await loadAppConfig());
  }
  fleetBilling.billIfDue = billIfDue;

  /**
   * Drivers whose membership a per-driver fleet still pays (from before
   * per-driver fleets stopped paying) go back to paying their own.
   * @return {Promise<number>} How many moved.
   */
  async function ownMembershipsOnPerDriverFleets() {
    const snap = await db.collection("drivers")
        .where("subscription.paymentMethod", "==", "fleet").get();
    const fleets = {};
    const moved = [];
    for (const d of snap.docs) {
      const fleetId = d.data().fleetId;
      if (fleetId && !(fleetId in fleets)) {
        fleets[fleetId] = (await db.collection("fleets").doc(fleetId).get())
            .data() || null;
      }
      if (fleetId && fleetCovers(fleetTypeOf(d.data()), fleets[fleetId])) {
        continue;
      }
      const ok = await db.runTransaction(async (tx) => {
        const fresh = (await tx.get(d.ref)).data();
        if (!fresh || !fresh.subscription ||
            fresh.subscription.paymentMethod !== "fleet" ||
            fresh.fleetId !== fleetId) {
          return false;
        }
        tx.update(d.ref, ownMembershipFields(fresh).fields);
        return true;
      });
      if (ok) moved.push(d.id);
    }
    if (moved.length) {
      await sendPush(moved, {
        title: "Your TakeARoute membership is your own",
        body: "Your fleet no longer pays it. Check Membership in the app.",
        channelId: "general",
      }).catch(() => null);
    }
    console.log("ownMembershipsOnPerDriverFleets", moved.length);
    return moved.length;
  }

  /* REPEAT BOOKINGS (repeatJobs.js): the same trip on set days at the same
     time and the same price, booked about a week ahead, skipping the
     fleet's closed dates (school holidays) and bank holidays. The office
     makes them; the server books each job, once. */

  /**
   * The repeat's jobs for the coming week, booked once each.
   * @param {string} fleetId Fleet id.
   * @param {Object} fleet Fleet data.
   * @param {Object} snap The repeat's document.
   * @param {?Set<string>} bank Bank holidays.
   * @param {number} nowMs Now.
   * @return {Promise<{made: number, problems: Array<string>}>} What happened.
   */
  async function makeRepeatJobsFor(fleetId, fleet, snap, bank, nowMs) {
    const r = snap.data();
    const due = repeats.jobsDue(r, fleet.closedDates || [], bank, nowMs);
    let made = 0;
    const problems = [];
    for (const job of due) {
      const claim = snap.ref.collection("made").doc(job.date);
      try {
        await claim.create({at: FieldValue.serverTimestamp(),
          pickupAt: Timestamp.fromMillis(job.pickupAtMs)});
      } catch (error) {
        continue; // Booked before (or being booked now).
      }
      const me = {uid: null, fleetId, fleet, manager: {name: "Repeat booking"},
        bookedBy: {uid: null, name: "Repeat booking", via: "repeat"}};
      const booking = (driverId) => ({
        customer: r.customer, pickup: r.pickup, dropoff: r.dropoff,
        rideType: r.rideType, pickupAt: new Date(job.pickupAtMs).toISOString(),
        leadMinutes: r.leadMinutes === null || r.leadMinutes === undefined ?
          undefined : r.leadMinutes,
        agreedPrice: r.price, collectBy: r.collectBy, accountId: r.accountId,
        driverId: driverId || null, dispatchMode: driverId ? undefined :
          "nearest",
        notes: ["Repeat booking", r.notes].filter(Boolean).join(". "),
      });
      const extra = {extra: {repeat: {id: snap.id, date: job.date}}};
      try {
        let result;
        try {
          result = await bookPhoneJob(me, booking(r.driverId), extra);
        } catch (error) {
          // Their usual driver cannot take it (resting, documents): it goes
          // to the nearest driver instead.
          if (!r.driverId || error.code !== "failed-precondition") throw error;
          result = await bookPhoneJob(me, booking(null), extra);
        }
        await claim.set({rideId: result.rideId}, {merge: true});
        made++;
      } catch (error) {
        const message = error.message || String(error);
        problems.push(`${job.date}: ${message}`);
        console.warn(`Repeat ${fleetId}/${snap.id} ${job.date} not booked:`,
            message);
        await claim.set({problem: message}, {merge: true}).catch(() => null);
        await snap.ref.set({lastProblem: {date: job.date, message,
          at: FieldValue.serverTimestamp()}}, {merge: true}).catch(() => null);
      }
    }
    return {made, problems};
  }

  out.saveFleetRepeat = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const d = data || {};
    let clean;
    try {
      clean = repeats.cleanRepeat(d);
    } catch (error) {
      throw new HttpsError("invalid-argument", error.message);
    }
    const phone = toE164(d.customer && d.customer.phone);
    if (!phone) {
      throw new HttpsError("invalid-argument",
          "Enter the customer's phone number.");
    }
    const pickup = point(d.pickup);
    const dropoff = point(d.dropoff);
    if (!pickup || !dropoff) {
      throw new HttpsError("invalid-argument",
          "Choose a pickup and a drop-off.");
    }
    const rideType = RIDE_TYPES[d.rideType] ? d.rideType : "RouteMini";
    let accountId = null;
    if (clean.collectBy === "account") {
      accountId = text(d.accountId, 128);
      const acc = accountId ? await fleetDoc(me.fleetId).collection("accounts")
          .doc(accountId).get() : null;
      if (!acc || !acc.exists || acc.data().active === false) {
        throw new HttpsError("invalid-argument",
            "Choose which account these jobs go on.");
      }
    }
    const driverId = text(d.driverId, 128) || null;
    if (driverId) {
      const drv = await db.collection("drivers").doc(driverId).get();
      if (!drv.exists || drv.data().fleetId !== me.fleetId) {
        throw new HttpsError("invalid-argument",
            "That driver is not in your fleet.");
      }
    }
    const col = fleetDoc(me.fleetId).collection("repeats");
    const repeatId = text(d.repeatId, 128);
    const old = repeatId ? await col.doc(repeatId).get() : null;
    if (repeatId && (!old || !old.exists)) {
      throw new HttpsError("not-found", "That repeat booking was deleted.");
    }
    if (!repeatId) {
      const all = await col.get();
      if (all.size >= repeats.MAX_REPEATS) {
        throw new HttpsError("resource-exhausted",
            `Up to ${repeats.MAX_REPEATS} repeat bookings.`);
      }
    }
    // The price is set now and never goes up by itself. Left empty, it is
    // priced as the first job would be.
    let price = d.price === "" || d.price === null || d.price === undefined ?
      null : Number(d.price);
    if (price !== null && (!(price > 0) || price > 10000)) {
      throw new HttpsError("invalid-argument",
          "Enter a price above zero, or leave it empty.");
    }
    if (price === null) {
      const q = await quoteOne(pickup, dropoff, rideType, me.fleet,
          repeats.ukMs(clean.startDate, clean.time));
      price = q.total;
    }
    const ref = repeatId ? col.doc(repeatId) : col.doc();
    const ts = FieldValue.serverTimestamp();
    const priceChanged = !old || Number(old.data().price) !== price;
    await ref.set(Object.assign({}, clean, {
      customer: {phone, name: text(d.customer && d.customer.name, 80)},
      pickup, dropoff, rideType, accountId, driverId,
      price: Math.round(price * 100) / 100,
      updatedAt: ts,
      updatedBy: {uid: me.uid, name: me.manager.name || me.manager.email || ""},
    }, priceChanged ? {priceSetAt: ts} : {}, old ? {} : {
      createdAt: ts,
      createdBy: {uid: me.uid, name: me.manager.name || me.manager.email || ""},
      lastProblem: null,
    }), {merge: true});
    // So the hourly run only looks at fleets that have repeats.
    if (!old) {
      await fleetDoc(me.fleetId).set({repeatCount: FieldValue.increment(1)},
          {merge: true});
    }
    // The coming week's jobs straight away (a run starting tomorrow).
    const bank = await bankHolidays();
    const snap = await ref.get();
    const fleetNow = (await fleetDoc(me.fleetId).get()).data();
    const res = await makeRepeatJobsFor(me.fleetId, fleetNow, snap, bank,
        Date.now());
    return {repeatId: ref.id, price: snap.data().price, made: res.made,
      problems: res.problems,
      next: repeats.nextDates(snap.data(), fleetNow.closedDates || [], bank,
          Date.now(), 5)};
  });

  /* Deleted: no new jobs. Jobs already booked stay, to be cancelled one by
     one if they are not wanted. */
  out.deleteFleetRepeat = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const repeatId = text(data && data.repeatId, 128);
    const ref = fleetDoc(me.fleetId).collection("repeats").doc(repeatId || "-");
    const snap = await ref.get();
    if (!repeatId || !snap.exists) return {deleted: false};
    const made = await ref.collection("made").get();
    const batch = db.batch();
    made.docs.forEach((m) => batch.delete(m.ref));
    batch.delete(ref);
    await batch.commit();
    await fleetDoc(me.fleetId).set({repeatCount: FieldValue.increment(-1)},
        {merge: true});
    return {deleted: true};
  });

  /* The fleet's closed dates (school holidays): repeat bookings skip them. */
  out.saveFleetClosedDates = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    let closedDates;
    try {
      closedDates = repeats.cleanClosed(data && data.closedDates);
    } catch (error) {
      throw new HttpsError("invalid-argument", error.message);
    }
    await fleetDoc(me.fleetId).set({closedDates,
      updatedAt: FieldValue.serverTimestamp()}, {merge: true});
    return {saved: closedDates.length};
  });

  /* Every hour: the coming week's repeat jobs for every fleet with repeats. */
  out.makeRepeatJobs = functions.runWith({timeoutSeconds: 300}).pubsub
      .schedule("every 60 minutes").timeZone("Europe/London")
      .onRun(async () => {
        const fleets = await db.collection("fleets")
            .where("repeatCount", ">", 0).get();
        if (fleets.empty) return null;
        const bank = await bankHolidays();
        const now = Date.now();
        let made = 0;
        for (const f of fleets.docs) {
          const fleet = f.data();
          if (fleet.status && fleet.status !== "active") continue;
          const list = await f.ref.collection("repeats")
              .where("active", "==", true).get();
          for (const r of list.docs) {
            made += (await makeRepeatJobsFor(f.id, fleet, r, bank, now)).made;
          }
        }
        if (made) console.log("makeRepeatJobs booked", made);
        return null;
      });

  out.billFleets = functions.runWith({secrets: STRIPE_SECRETS}).pubsub
      .schedule("every day 06:30").timeZone("Europe/London")
      .onRun(async () => {
        const cfg = await loadAppConfig();
        const due = await db.collection("fleets")
            .where("nextBillingDate", "<=", Timestamp.now()).get();
        for (const doc of due.docs) await billOne(doc, cfg);
        await ownMembershipsOnPerDriverFleets();
        return null;
      });

  /* A TakeARoute admin starts a fleet's billing now: this month is charged
     straight away (wallet, then card) and the next bill is a month on. */
  out.adminBillFleetNow = functions.runWith({secrets: STRIPE_SECRETS})
      .https.onCall(async (data, context) => {
        await assertAdmin(context);
        const fleetId = text(data && data.fleetId, 60);
        const ref = db.collection("fleets").doc(fleetId || "x");
        const snap = await ref.get();
        if (!fleetId || !snap.exists) {
          throw new HttpsError("not-found", "No such fleet.");
        }
        if (snap.data().status === "suspended") {
          throw new HttpsError("failed-precondition",
              "The fleet is paused. Lift the pause first.");
        }
        await ref.update({nextBillingDate: Timestamp.now()});
        const result = await billIfDue(fleetId);
        const fresh = (await ref.get()).data() || {};
        return {result, billingStatus: (fresh.billing || {}).status || "ok",
          owed: await fleetBilling.owedBy(fleetId)};
      });

  /* ---------------- driver balances, account clients, invoices ------- */

  const toPence = (v) => Math.round(Number(v || 0) * 100);
  const fareOf = (ride) => {
    const fare = ride.fare || {};
    return toPence(fare.finalTotal !== undefined && fare.finalTotal !== null ?
      fare.finalTotal : fare.total);
  };
  const fleetDoc = (fleetId) => db.collection("fleets").doc(fleetId);
  const validEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

  /**
   * Which money rule a ride falls under, once it counts towards the driver's
   * balance. Card fares on the app only count once the fleet's wallet has
   * them, so a failed payment never shows as owed to the driver.
   * @param {Object} ride Ride document.
   * @return {?string} Kind of settlement, or null if it doesn't count yet.
   */
  function settlementKind(ride) {
    if (!ride.fleetId || !ride.driverId) return null;
    if (ride.source === "phone") {
      if (ride.status !== "completed") return null;
      // A network job done by a driver outside the booking fleet: theirs,
      // unless they are another fleet's company driver (settleFleetOf).
      if (outsideDriver(ride) && !settleFleetOf(ride)) return null;
      // Paid online through TakeARoute: counts once the money is taken.
      if (ride.collectBy === "online") {
        return ride.webPayment && ride.webPayment.status === "captured" ?
          "online" : null;
      }
      return ride.collectBy === "account" ? "account" :
        ride.collectBy === "card" ? "card" : "cash";
    }
    if (ride.status === "completed") {
      if (ride.paymentMethod === "cash") return "appCash";
      return ride.walletProcessed && ride.earnings &&
        ride.earnings.paidTo === "fleet" ? "appCard" : null;
    }
    return ride.cancellationFeePaid &&
      Number(ride.cancellationFeeDriverShare) > 0 ? "cancelFee" : null;
  }

  /**
   * Whether a phone job was done by a driver outside the booking fleet (it
   * was out to the network; tagNetworkJobs).
   * @param {Object} ride Ride document.
   * @return {boolean} Outside driver.
   */
  function outsideDriver(ride) {
    return Boolean(ride.networkDriver && ride.networkDriver.outside);
  }

  /**
   * The fleet whose books a finished job goes in: the booking fleet, or for
   * a network job done by another fleet's company driver, that fleet.
   * @param {Object} ride Ride document.
   * @return {?string} Fleet id.
   */
  function settleFleetOf(ride) {
    return outsideDriver(ride) ? ride.networkDriver.fleetId || null :
      ride.fleetId;
  }

  /**
   * The amount a ride's settlement is worked out on.
   * @param {Object} ride Ride document.
   * @param {string} kind From settlementKind.
   * @return {number} Pence.
   */
  function settledPence(ride, kind) {
    // What actually reached the fleet's wallet, which never changes
    // afterwards, plus any part the passenger paid the driver in cash
    // because their card would not cover a raised fare (destinationChange.js).
    if (kind === "appCard") {
      return toPence(ride.earnings.driverEarning) +
        toPence(ride.earnings.cashExtra);
    }
    if (kind === "cancelFee") return toPence(ride.cancellationFeeDriverShare);
    if (kind === "online") return toPence(ride.webPayment.capturedAmount);
    return fareOf(ride);
  }

  /**
   * What one finished job does to the driver's balance. Money the fleet holds
   * (account jobs, app card fares, cancellation fees) is owed on to the driver
   * less commission. Money the driver holds (cash, their own card terminal)
   * means the driver owes the fleet its commission.
   * @param {Object} ride Ride document.
   * @param {string} kind From settlementKind.
   * @param {number} percent Driver's commission percent.
   * @return {Object} Settlement to store on the ride.
   */
  function settlementOf(ride, kind, percent) {
    const farePence = settledPence(ride, kind);
    const commissionPence = Math.round(farePence * percent / 100);
    const fleetHoldsIt = ["account", "appCard", "cancelFee", "online"]
        .includes(kind);
    // Commission is on the whole fare; the cash part is already with the
    // driver, so it is not owed on to them.
    const driverHolds = kind === "appCard" ?
      toPence(ride.earnings.cashExtra) : 0;
    return {
      kind, farePence, commissionPercent: percent, commissionPence,
      balancePence: fleetHoldsIt ?
        farePence - driverHolds - commissionPence : -commissionPence,
    };
  }

  /**
   * Whether a job is still settled under the same rule. Only a cash job
   * the passenger then paid by card (cardSwitch.js) moves from one to
   * another: the driver no longer holds the money, the fleet does.
   * @param {Object} old The settlement on the ride.
   * @param {Object} ride Ride document.
   * @param {string} kind From settlementKind now.
   * @return {boolean} Same rule.
   */
  function sameKind(old, ride, kind) {
    return !ride.paymentSwitch || old.kind === kind;
  }

  /* Locks the commission onto a finished job and moves the driver's balance.
     A fare that changes after completion (waiting time is added then) moves
     it by the difference, at the same locked rate. */
  out.settleFleetJob = functions.firestore
      .document("rides/{rideId}")
      .onUpdate(async (change) => {
        const seen = change.after.data();
        const kind = settlementKind(seen);
        if (!kind) return null;
        // Jobs finished before this existed stay out of the balance, even if
        // something on them changes later.
        if (!seen.settlement && settlementKind(change.before.data())) {
          return null;
        }
        if (seen.settlement &&
            seen.settlement.farePence === settledPence(seen, kind) &&
            sameKind(seen.settlement, seen, kind)) {
          return null;
        }
        const settleFleet = settleFleetOf(seen);
        const accountRef = fleetDoc(settleFleet).collection("driverAccounts")
            .doc(seen.driverId);
        // Another fleet's company driver did a network job: it is listed in
        // their fleet's books here (the ride stays the booking fleet's).
        const listRef = outsideDriver(seen) ? fleetDoc(settleFleet)
            .collection("networkJobs").doc(change.after.id) : null;
        await db.runTransaction(async (tx) => {
          const [rideSnap, accountSnap] = await Promise.all([
            tx.get(change.after.ref), tx.get(accountRef)]);
          const ride = rideSnap.data();
          const old = ride.settlement || null;
          const nowKind = settlementKind(ride);
          if (!nowKind ||
              (old && old.farePence === settledPence(ride, nowKind) &&
                sameKind(old, ride, nowKind))) {
            return;
          }
          const percent = old ? old.commissionPercent :
            Number((accountSnap.exists && accountSnap.data()
                .commissionPercent) || 0);
          const next = settlementOf(ride, nowKind, percent);
          tx.update(change.after.ref, {settlement: Object.assign({}, next, {
            settledAt: FieldValue.serverTimestamp()})});
          if (listRef) {
            const at = (x) => (x && x.address) || "";
            tx.set(listRef, {
              rideId: change.after.id, driverId: ride.driverId,
              source: "phone", network: true, status: ride.status,
              bookedBy: {fleetId: ride.fleetId,
                fleetName: ride.fleetName || ""},
              pickupLocation: {address: at(ride.pickupLocation)},
              dropoffLocation: {address: endAddress(ride)},
              fare: {total: Number((ride.fare || {}).total) || 0},
              finalTotal: ride.finalTotal || null,
              collectBy: ride.collectBy || "cash",
              rideType: ride.rideType || null,
              timestamps: ride.timestamps || {},
              settlement: Object.assign({}, next,
                  {settledAt: FieldValue.serverTimestamp()}),
            });
          }
          tx.set(accountRef, {
            driverId: seen.driverId,
            owedPence: FieldValue.increment(
                next.balancePence - (old ? old.balancePence : 0)),
            updatedAt: FieldValue.serverTimestamp(),
          }, {merge: true});
        });
        return null;
      });

  /* The owner sets a driver's commission. It applies to jobs that complete
     from now on; finished jobs keep the rate they were settled at. */
  out.setFleetDriverCommission = functions.https.onCall(
      async (data, context) => {
        const me = await assertFleetManager(context, true);
        const driverId = text(data && data.driverId, 128);
        const percent = Number(data && data.percent);
        if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
          throw new HttpsError("invalid-argument",
              "Commission must be between 0 and 100 percent.");
        }
        const snap = driverId ?
          await db.collection("drivers").doc(driverId).get() : null;
        if (!snap || !snap.exists || snap.data().fleetId !== me.fleetId) {
          throw new HttpsError("not-found", "Not one of your drivers.");
        }
        await fleetDoc(me.fleetId).collection("driverAccounts").doc(driverId)
            .set({
              driverId,
              commissionPercent: Math.round(percent * 100) / 100,
              updatedAt: FieldValue.serverTimestamp(),
            }, {merge: true});
        return {percent};
      });

  /* The owner records money that moved outside TakeARoute: the fleet paid the
     driver, or the driver paid the fleet. To correct a mistake, record the
     same amount the other way. */
  out.recordFleetDriverPayment = functions.https.onCall(
      async (data, context) => {
        const me = await assertFleetManager(context, true);
        const d = data || {};
        const driverId = text(d.driverId, 128);
        const pence = toPence(d.amount);
        const direction = d.direction === "fromDriver" ?
          "fromDriver" : "toDriver";
        if (!(pence > 0) || pence > 10000000) {
          throw new HttpsError("invalid-argument", "Enter an amount above £0.");
        }
        const accountRef = fleetDoc(me.fleetId).collection("driverAccounts")
            .doc(driverId || "-");
        const [driver, account] = await Promise.all([
          driverId ? db.collection("drivers").doc(driverId).get() : null,
          accountRef.get()]);
        const inFleet = driver && driver.exists &&
          driver.data().fleetId === me.fleetId;
        // Someone who has left can still be paid what they are owed.
        if (!inFleet && !account.exists) {
          throw new HttpsError("not-found", "Not one of your drivers.");
        }
        const ref = fleetDoc(me.fleetId).collection("driverPayments").doc();
        const batch = db.batch();
        batch.set(ref, {
          driverId, direction, amountPence: pence, note: text(d.note, 200),
          recordedBy: {uid: me.uid, name: me.manager.name || ""},
          paidAt: FieldValue.serverTimestamp(),
        });
        batch.set(accountRef, {
          driverId,
          owedPence: FieldValue.increment(
              direction === "toDriver" ? -pence : pence),
          updatedAt: FieldValue.serverTimestamp(),
        }, {merge: true});
        await batch.commit();
        return {paymentId: ref.id};
      });

  /**
   * The fleet's details as printed on an invoice.
   * @param {Object} fleet Fleet document.
   * @return {Object} Name, address, phone, vatNumber, footer.
   */
  function invoiceFrom(fleet) {
    return {name: fleet.name || "", address: fleet.address || "",
      phone: fleet.phone || "", vatNumber: fleet.vatNumber || "",
      footer: fleet.invoiceFooter || ""};
  }

  /* Creates an invoice: jobs from an account, lines typed in, or both. Prices
     include any VAT, so a job's line is exactly its fare and the total never
     changes with the rate; the VAT within it is shown separately. */
  out.createFleetInvoice = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const d = data || {};
    const rideIds = [...new Set((Array.isArray(d.rideIds) ? d.rideIds : [])
        .map((id) => text(id, 128)).filter(Boolean))];
    const typed = (Array.isArray(d.lines) ? d.lines : []).map((l) => {
      const quantity = Number(l && l.quantity);
      const unitPence = toPence(l && l.unitPrice);
      return {description: text(l && l.description, 200), quantity, unitPence,
        amountPence: Math.round(quantity * unitPence)};
    });
    if (typed.some((l) => !l.description || !(l.quantity > 0) ||
        l.quantity > 10000 || !l.unitPence ||
        Math.abs(l.amountPence) > 100000000)) {
      throw new HttpsError("invalid-argument",
          "Each line needs a description, a quantity and a price.");
    }
    if (rideIds.length + typed.length > MAX_INVOICE_LINES) {
      throw new HttpsError("invalid-argument",
          `An invoice can have up to ${MAX_INVOICE_LINES} lines.`);
    }
    const vatPercent = Number(d.vatPercent || 0);
    if (!Number.isFinite(vatPercent) || vatPercent < 0 || vatPercent > 100) {
      throw new HttpsError("invalid-argument",
          "VAT must be between 0 and 100 percent.");
    }
    const dueDays = Math.min(365, Math.max(0, Math.round(
        Number(d.dueDays === undefined ? 30 : d.dueDays) || 0)));
    const accountId = text(d.accountId, 128) || null;
    if (rideIds.length && !accountId) {
      throw new HttpsError("invalid-argument",
          "Jobs can only go on an invoice to their own account.");
    }

    let billTo;
    if (accountId) {
      const snap = await fleetDoc(me.fleetId).collection("accounts")
          .doc(accountId).get();
      if (!snap.exists) throw new HttpsError("not-found", "Account not found.");
      const a = snap.data();
      billTo = {company: a.company || "", address: a.address || "",
        telephone: a.telephone || "", email: a.email || ""};
    } else {
      const b = d.billTo || {};
      billTo = {company: text(b.company, 120), address: text(b.address, 300),
        telephone: text(b.telephone, 30), email: text(b.email, 200)};
      if (!billTo.company) {
        throw new HttpsError("invalid-argument",
            "Enter who the invoice is for.");
      }
      if (billTo.email && !validEmail(billTo.email)) {
        throw new HttpsError("invalid-argument",
            "That email address does not look right.");
      }
    }

    const fleetRef = fleetDoc(me.fleetId);
    const invoiceRef = fleetRef.collection("invoices").doc();
    const number = await db.runTransaction(async (tx) => {
      const refs = rideIds.map((id) => db.collection("rides").doc(id));
      const [fleetSnap, ...rides] = await Promise.all([
        tx.get(fleetRef), ...refs.map((r) => tx.get(r))]);
      const jobLines = rides.map((snap) => {
        const r = snap.exists ? snap.data() : null;
        if (!r || r.fleetId !== me.fleetId || r.status !== "completed" ||
            !r.account || r.account.id !== accountId) {
          throw new HttpsError("failed-precondition",
              "One of those jobs is not a finished job on this account.");
        }
        if (r.invoiceId) {
          throw new HttpsError("failed-precondition",
              "One of those jobs is already on an invoice.");
        }
        const place = (p) => ((p && p.address) || "").split(",")[0];
        const at = r.completedAt || (r.timestamps || {}).completedAt ||
          (r.timestamps || {}).createdAt;
        const when = at && at.toDate ? at.toDate().toLocaleDateString("en-GB", {
          day: "numeric", month: "short", timeZone: "Europe/London"}) : "";
        const who = (r.customer || {}).name;
        const amountPence = fareOf(r);
        return {
          description: [when, `${place(r.pickupLocation)} to ` +
            (turnPoint(r) ? `${place(turnPoint(r))} and back` :
              place(r.dropoffLocation)), who ? `(${who})` : ""]
              .filter(Boolean).join(" "),
          quantity: 1, unitPence: amountPence, amountPence, rideId: snap.id,
        };
      });
      const lines = jobLines.concat(typed);
      const totalPence = lines.reduce((sum, l) => sum + l.amountPence, 0);
      if (!lines.length || !(totalPence > 0)) {
        throw new HttpsError("invalid-argument",
            "Add at least one job or line, with a total above £0.");
      }
      const seq = Number(fleetSnap.data().invoiceSeq || 0) + 1;
      const invoiceNumber = `INV-${String(seq).padStart(4, "0")}`;
      const now = Date.now();
      tx.update(fleetRef, {invoiceSeq: seq});
      tx.set(invoiceRef, {
        number: invoiceNumber, accountId, billTo, from: invoiceFrom(me.fleet),
        lines, rideIds, totalPence, vatPercent,
        vatPence: Math.round(totalPence * vatPercent / (100 + vatPercent)),
        currency: me.fleet.currency || "GBP", notes: text(d.notes, 1000),
        status: "unpaid", issuedAt: Timestamp.fromMillis(now),
        dueAt: Timestamp.fromMillis(now + dueDays * 24 * 3600 * 1000),
        sentAt: null, sentTo: null, paidAt: null,
        createdBy: {uid: me.uid, name: me.manager.name || ""},
      });
      refs.forEach((r) => tx.update(r, {invoiceId: invoiceRef.id,
        invoiceNumber}));
      return invoiceNumber;
    });
    return {invoiceId: invoiceRef.id, number};
  });

  /**
   * Sends one email through Resend, with replies going to the fleet.
   * @param {Object} fleet Fleet document.
   * @param {string} to Recipient.
   * @param {Object} mail {subject, html, text}.
   * @param {string} fleetId The fleet, for its daily limit.
   * @return {Promise<void>}
   */
  async function sendFleetEmail(fleet, to, mail, fleetId) {
    // A day's limit per fleet: the emails go from our sending domain to
    // any address staff type (audit 13 Dec 2026).
    if (await limits.overLimit(db, `fleet_email_${fleetId || "x"}`,
        EMAILS_PER_FLEET_DAY)) {
      throw new HttpsError("resource-exhausted",
          "That's the most emails for today. Try again tomorrow.");
    }
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      throw new HttpsError("failed-precondition",
          "Email is not set up. Please contact TakeARoute.");
    }
    const name = String(fleet.name || "TakeARoute").replace(/[<>"\r\n]/g, "");
    const response = await fetch(
        process.env.RESEND_API_URL || "https://api.resend.com/emails", {
          method: "POST",
          headers: {"Authorization": `Bearer ${apiKey}`,
            "Content-Type": "application/json"},
          body: JSON.stringify(Object.assign({
            from: `${name} <invoices@invoice.takearoute.ltd>`,
            to: [to], subject: mail.subject, html: mail.html, text: mail.text,
          }, fleet.ownerEmail ? {reply_to: fleet.ownerEmail} : {})),
        });
    if (!response.ok) {
      console.error("Invoice email failed:", response.status,
          (await response.text()).slice(0, 300));
      throw new HttpsError("internal",
          "The email could not be sent. Try again.");
    }
  }

  const asDate = (t) => (t && t.toDate ? t.toDate() : null);

  /* Emails an invoice to the address on file. */
  out.sendFleetInvoice = functions.runWith({secrets: EMAIL_SECRETS}).https
      .onCall(async (data, context) => {
        const me = await assertFleetManager(context, false);
        const ref = fleetDoc(me.fleetId).collection("invoices")
            .doc(text(data && data.invoiceId, 128) || "-");
        const snap = await ref.get();
        if (!snap.exists) {
          throw new HttpsError("not-found", "Invoice not found.");
        }
        const invoice = snap.data();
        if (invoice.status === "void") {
          throw new HttpsError("failed-precondition",
              "This invoice has been cancelled.");
        }
        // Use the account's current email, in case it changed since.
        let to = (invoice.billTo || {}).email || "";
        if (invoice.accountId) {
          const account = await fleetDoc(me.fleetId).collection("accounts")
              .doc(invoice.accountId).get();
          if (account.exists && account.data().email) {
            to = account.data().email;
          }
        }
        if (!validEmail(to)) {
          throw new HttpsError("failed-precondition",
              "There is no email address on file for this client.");
        }
        await sendFleetEmail(me.fleet, to, invoiceEmail(Object.assign({},
            invoice, {issuedAt: asDate(invoice.issuedAt),
              dueAt: asDate(invoice.dueAt)})), me.fleetId);
        await ref.update({sentAt: FieldValue.serverTimestamp(), sentTo: to});
        return {sentTo: to};
      });

  /* Emails an account client the total they owe: unpaid invoices, plus
     finished jobs not on an invoice yet. */
  out.emailFleetAccountBalance = functions.runWith({secrets: EMAIL_SECRETS})
      .https.onCall(async (data, context) => {
        const me = await assertFleetManager(context, false);
        const accountId = text(data && data.accountId, 128);
        const snap = accountId ? await fleetDoc(me.fleetId)
            .collection("accounts").doc(accountId).get() : null;
        if (!snap || !snap.exists) {
          throw new HttpsError("not-found", "Account not found.");
        }
        const account = snap.data();
        if (!validEmail(account.email || "")) {
          throw new HttpsError("failed-precondition",
              "There is no email address on file for this client.");
        }
        const [invoices, rides] = await Promise.all([
          fleetDoc(me.fleetId).collection("invoices")
              .where("accountId", "==", accountId)
              .where("status", "==", "unpaid").get(),
          db.collection("rides").where("fleetId", "==", me.fleetId)
              .where("account.id", "==", accountId)
              .where("status", "==", "completed").get(),
        ]);
        const jobs = rides.docs.map((r) => r.data())
            .filter((r) => !r.invoiceId);
        const owed = {
          invoices: invoices.docs.map((i) => ({number: i.data().number,
            dueAt: asDate(i.data().dueAt), totalPence: i.data().totalPence})),
          jobs: jobs.length,
          jobsPence: jobs.reduce((sum, r) => sum + fareOf(r), 0),
        };
        const total = owed.invoices.reduce((sum, i) => sum + i.totalPence, 0) +
          owed.jobsPence;
        if (!(total > 0)) {
          throw new HttpsError("failed-precondition",
              "This account owes nothing at the moment.");
        }
        await sendFleetEmail(me.fleet, account.email,
            balanceEmail(invoiceFrom(me.fleet), account, owed), me.fleetId);
        return {sentTo: account.email, totalPence: total};
      });

  /* The owner marks an invoice paid or unpaid, or cancels it. Cancelling
     frees its jobs, so they can go on a new invoice. */
  out.setFleetInvoiceStatus = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, true);
    const status = data && data.status;
    if (!["paid", "unpaid", "void"].includes(status)) {
      throw new HttpsError("invalid-argument", "Unknown status.");
    }
    const ref = fleetDoc(me.fleetId).collection("invoices")
        .doc(text(data && data.invoiceId, 128) || "-");
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HttpsError("not-found", "Invoice not found.");
      const invoice = snap.data();
      if (invoice.status === "void") {
        throw new HttpsError("failed-precondition",
            "This invoice has been cancelled.");
      }
      tx.update(ref, {status, paidAt: status === "paid" ?
        FieldValue.serverTimestamp() : null});
      if (status === "void") {
        (invoice.rideIds || []).forEach((id) => {
          tx.update(db.collection("rides").doc(id), {
            invoiceId: FieldValue.delete(),
            invoiceNumber: FieldValue.delete(),
          });
        });
      }
    });
    return {status};
  });

  /* ------------------------- closing a fleet --------------------------
     A TakeARoute admin closes a fleet for good (there is no way back). Not
     while it has jobs open or money in its wallet. Drivers come out as if
     removed one by one (company drivers suspended, self-employed carry on),
     its phone line ends, and its staff logins go, which frees their emails
     and numbers; a login that is also a driver, passenger or admin keeps
     its sign-in. Customers, trips, invoices and payments all stay. The
     fleet stays "suspended", which every booking route already refuses, and
     closedAt marks it. Safe to press again if it stops part way. */
  const lineTools = {};
  const OPEN_JOBS = ["scheduled", "dispatching", "accepted", "arrived",
    "ongoing"];

  out.adminCloseFleet = functions
      .runWith({secrets: TWILIO_SECRETS, timeoutSeconds: 300})
      .https.onCall(async (data, context) => {
        await assertAdmin(context);
        const d = data || {};
        const fleetId = text(d.fleetId, 128);
        const fleetRef = db.collection("fleets").doc(fleetId || "-");
        const snap = await fleetRef.get();
        if (!snap.exists) throw new HttpsError("not-found", "No such fleet.");
        const fleet = snap.data();
        if (fleet.closedAt) {
          throw new HttpsError("already-exists", "This fleet is closed.");
        }
        if (text(d.confirmName, 200) !== fleet.name) {
          throw new HttpsError("invalid-argument",
              "Type the fleet's name exactly to close it.");
        }
        const wallet = await db.collection("fleetWallets").doc(fleetId).get();
        const balance = wallet.exists ?
          Number(wallet.data().availableBalance) || 0 : 0;
        if (balance > 0) {
          throw new HttpsError("failed-precondition",
              `This fleet still has ${balance.toFixed(2)} in its wallet. ` +
              "Pay it out first.");
        }
        const openJobs = async () => (await db.collection("rides")
            .where("fleetId", "==", fleetId)
            .where("status", "in", OPEN_JOBS).get()).size;
        const refuseOpen = (n) => new HttpsError("failed-precondition",
            `This fleet has ${n} job${n === 1 ? "" : "s"} still open. ` +
            "Finish or cancel them first.");
        const open = await openJobs();
        if (open) throw refuseOpen(open);

        // Paused first, so nothing new can be booked while it closes.
        const by = `${context.auth.token.email || "an admin"} (TakeARoute)`;
        await fleetRef.update({status: "suspended", suspendedReason: "closed",
          closing: true});
        const late = await openJobs();
        if (late) {
          await fleetRef.update({status: fleet.status || "active",
            suspendedReason: fleet.suspendedReason || FieldValue.delete(),
            closing: FieldValue.delete()});
          throw refuseOpen(late);
        }

        const drivers = await db.collection("drivers")
            .where("fleetId", "==", fleetId).get();
        let stuck = 0;
        for (const doc of drivers.docs) {
          await takeOutOfFleet(doc.id, () => null, by, {closing: true})
              .catch((error) => {
                stuck += 1;
                console.error("closeFleet driver", doc.id, error.message);
              });
        }
        if (stuck) {
          throw new HttpsError("aborted", `${stuck} driver` +
            `${stuck === 1 ? "" : "s"} could not be taken out. ` +
            "Press Close fleet again.");
        }
        const asking = await db.collection("drivers")
            .where("fleetRequest.fleetId", "==", fleetId).get();
        await Promise.all(asking.docs.map((doc) => doc.ref.update({
          fleetRequest: FieldValue.delete()})));

        if (fleet.phoneLine && fleet.phoneLine.number) {
          await lineTools.release(fleetRef, fleet.phoneLine);
        }

        const staff = await db.collection("fleetManagers")
            .where("fleetId", "==", fleetId).get();
        const closedStaff = [];
        for (const doc of staff.docs) {
          const m = doc.data();
          closedStaff.push({uid: doc.id, name: m.name || "",
            email: m.email || "", role: m.role || ""});
          const others = await Promise.all(["drivers", "riders", "admins"]
              .map((c) => db.collection(c).doc(doc.id).get()));
          await doc.ref.delete();
          if (!others.some((o) => o.exists)) {
            await admin.auth().deleteUser(doc.id).catch((error) => {
              if (error.code !== "auth/user-not-found") throw error;
            });
          }
        }
        await db.collection("fleetQueues").doc(fleetId).delete();
        const previously = fleet.closedStaff || [];
        await fleetRef.update({closedAt: FieldValue.serverTimestamp(),
          closedBy: by, closing: FieldValue.delete(),
          closedStaff: previously.concat(closedStaff)});
        return {ok: true, drivers: drivers.size, logins: closedStaff.length};
      });

  /* The fleet office phone (fleetPhone.js). */
  Object.assign(out, require("./fleetPhone")({functions, db, toE164,
    TWILIO_SECRETS, twilioConfig, assertFleetManager, assertAdmin, lineTools,
    findRiderByPhone, findDriversByPhone, phoneFor, text, FieldValue,
    stripe: deps.stripe, STRIPE_SECRETS, shared: deps.shared,
    settleEndedEarly: deps.settleDriverEndedEarly,
    booking: {bookPhoneJob, quoteOne, quoteTypes, placeSearch, placeDetails,
      placeFromText, point, RIDE_TYPES}}));

  /* Tickets and Lost & Found (fleetSupport.js). */
  Object.assign(out, require("./fleetSupport")({functions, db, FieldValue,
    text, toE164, assertFleetManager, sendPush}));

  return out;
};
