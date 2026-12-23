/* ======================================
   WEB BOOKER AND TRACKING
   Each fleet can switch on its own booking page (fleets/{id}.webBooking,
   saved by the owner): admin.takearoute.ltd/b/{slug}, linked or embedded
   on the firm's own website.

   - The customer proves their UK mobile with a texted code; a session
     token (webSessions/{token}, 90 days) then lets that phone search
     addresses, see fares and book. Code sends are capped per phone, per
     IP and per fleet per day, so nobody can run up the text bill.
   - The booking is a normal phone job (source "phone", channel "web",
     bookedBy.via "web"), so dispatch, queues, commission and the office
     screens all work as for an operator's booking.
   - Pay the driver (cash, as phone jobs), or pay online by card when the
     fleet allows it: Stripe Checkout on TakeARoute's account puts a hold on
     the card (manual capture), the job is only sent to drivers once the
     hold is in place, the fare is taken when the trip completes and
     credited to the fleet's wallet (paid out with its other card fares),
     and the hold is released if the job is cancelled.
   - Tracking: every web booking has a tracking page /t/{token}, texted to
     the customer, with the driver, car and position once accepted. Texts
     go out at booking, when a driver accepts, when they arrive and if the
     job is cancelled.

   webBookers/{slug}        fleetId (server only)
   webCodes/{phone}         codeHash, expiresAt, tries, sends[] (server only)
   webLimits/{key}          count per hour or day (server only)
   webSessions/{token}      fleetId, phone, expiresAt, lookups (server only)
   rides/{id}               channel "web", trackToken, webPayment {sessionId,
                            intentId, status pending|authorised|captured|
                            released|failed, amount, capturedAmount}
   fleets/{id}/customers/{phone}.webRides   latest web booking ids
   tripShares/{rideId}      token "s...", riderId, expiresAt, shares: a
                            passenger's "Share my trip" link (server only)
   ====================================== */

const crypto = require("crypto");
const limits = require("./limits");
const {passengerName} = require("./driverName");
const {adminAllowed} = require("./twoStep");

const BASE = process.env.WEB_BOOKER_BASE || "https://admin.takearoute.ltd";
const CODE_MINUTES = 10;
const CODE_TRIES = 5;
const CODES_PER_PHONE_HOUR = 3;
const CODES_PER_IP_HOUR = 10;
// Was 300 a day per fleet: anyone could use it up and lock the fleet's page
// for the day. Now an hour, with per-number and per-address day limits
// (audit 13 Dec 2026, M12).
const CODES_PER_FLEET_HOUR = 100;
const CODES_PER_PHONE_DAY = 8;
const CODES_PER_IP_DAY = 30;
// Bookings one mobile may make on one fleet's page in a day.
const BOOKINGS_PER_PHONE_DAY = 10;
// Days a tracking link shows the trip after it ended.
const TRACK_DAYS_AFTER = 2;
const SESSION_DAYS = 90;
const LOOKUPS_PER_DAY = 200;
const OPEN_BOOKINGS = 3;
// A card hold lasts 7 days, so card bookings are for the next 5.
const CARD_DAYS_AHEAD = 5;
const PAY_MINUTES = 30;
// Flag a card hold to the office a day before it can lapse.
const HOLD_WARN_MS = 6 * 86400000;
// Plus and Eco are no longer offered but stay valid for fleets that saved
// them before.
const ALL_TYPES = ["RouteMini", "RoutePriority", "RouteUrgent", "RouteXL",
  "RouteExecutive", "RouteWheelchair", "RoutePlus", "RouteEco"];
const TYPE_INFO = {
  RouteMini: {label: "Normal", seats: 4},
  RoutePriority: {label: "Priority", seats: 4},
  RouteUrgent: {label: "Urgent", seats: 4},
  RouteXL: {label: "XL (6 seats)", seats: 6},
  RouteExecutive: {label: "Executive", seats: 4},
  RouteWheelchair: {label: "Wheelchair accessible", seats: 4},
  RoutePlus: {label: "Plus", seats: 4},
  RouteEco: {label: "Eco", seats: 4},
};
const LIVE = ["payment_pending", "scheduled", "dispatching", "accepted",
  "arrived", "ongoing"];

module.exports = (deps) => {
  const {functions, db, FieldValue, text, toE164, booking, sendText,
    customerCard, assertFleetManager, TWILIO_SECRETS, stripe,
    STRIPE_SECRETS} = deps;
  // Numbers the fleet has blocked can't book online either (fleetPhone.js).
  const isBlocked = deps.isBlocked || (async () => false);
  const alerts = require("./paymentAlerts")({functions, db});
  // The customer's number is in rideContacts (customerContact.js).
  const contactsLib = require("./customerContact")({functions, db});
  const BLOCKED_TEXT = "Sorry, we can't take online bookings from this " +
    "number. Please call us.";
  const {HttpsError} = functions.https;
  const {Timestamp} = require("firebase-admin/firestore");
  const {idOf} = require("./ids");
  const out = {};
  const SECRETS = TWILIO_SECRETS.concat(STRIPE_SECRETS || []);

  /* ------------------------------ helpers ---------------------------- */

  /**
   * Throws unless the caller is an active admin (twoStep.js).
   * @param {Object} context Callable context.
   */
  async function assertAdmin(context) {
    if (!context.auth) throw new HttpsError("unauthenticated", "Sign in.");
    if (!(await adminAllowed(db, context, HttpsError))) {
      throw new HttpsError("permission-denied", "Admins only.");
    }
  }

  const sha = (s) => crypto.createHash("sha256").update(String(s))
      .digest("hex");
  const token = (n) => crypto.randomBytes(n).toString("base64url");
  const money = (n) => `£${Number(n || 0).toFixed(2)}`;
  const isUkMobile = (p) => /^\+447\d{9}$/.test(String(p || ""));
  const dayKey = () => new Date().toISOString().slice(0, 10);

  /**
   * A page address from a fleet name: "A2B Taxis" -> "a2b-taxis".
   * @param {string} raw Name or address.
   * @return {string} Slug.
   */
  function slugOf(raw) {
    return String(raw || "").toLowerCase().replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "").slice(0, 40);
  }

  /**
   * The name customers see: "TakeARoute" for the national booking centre,
   * whose fleet record is named for the office.
   * @param {Object} fleet Fleet data.
   * @return {string} Name, possibly empty.
   */
  function publicName(fleet) {
    if (fleet && fleet.nationalDesk === true) return "TakeARoute";
    return (fleet && fleet.name) || "";
  }

  /**
   * The fleet's web booker settings with defaults.
   * @param {Object} fleet Fleet data.
   * @return {Object} {enabled, slug, payDriver, payOnline, types}
   */
  function settingsOf(fleet) {
    const w = (fleet && fleet.webBooking) || {};
    const types = Array.isArray(w.types) ?
      w.types.filter((t) => ALL_TYPES.includes(t)) : [];
    return {
      enabled: w.enabled === true,
      slug: w.slug || "",
      payDriver: w.payDriver !== false,
      payOnline: w.payOnline === true,
      types: types.length ? types : ["RouteMini", "RouteXL"],
    };
  }

  /**
   * The fleet behind a booking page, if it is switched on.
   * @param {*} slug From the page address.
   * @return {Promise<Object>} {fleetId, fleet, settings}
   */
  async function fleetBySlug(slug) {
    const s = slugOf(slug);
    const map = s ? await db.collection("webBookers").doc(s).get() : null;
    const fleetId = map && map.exists ? map.data().fleetId : null;
    const snap = fleetId ?
      await db.collection("fleets").doc(fleetId).get() : null;
    const fleet = snap && snap.exists ? snap.data() : null;
    const settings = settingsOf(fleet);
    if (!fleet || !settings.enabled || settings.slug !== s) {
      throw new HttpsError("not-found",
          "This booking page is not available.");
    }
    if (fleet.status === "suspended" || fleet.status === "paused") {
      throw new HttpsError("failed-precondition",
          "Online booking is closed at the moment. Please call us.");
    }
    return {fleetId, fleet, settings};
  }

  /**
   * Stops new online bookings for a paused or closed fleet.
   * @param {Object} fleet Fleet data.
   */
  function refuseIfClosed(fleet) {
    if (fleet.status === "suspended" || fleet.status === "paused" ||
        fleet.closedAt) {
      throw new HttpsError("failed-precondition",
          "Online booking is closed at the moment. Please call us.");
    }
  }

  /**
   * A signed-in customer's session, checked against the page's fleet.
   * @param {*} t Session token.
   * @param {boolean=} lookup Counts as an address or fare lookup.
   * @return {Promise<Object>} {ref, session, fleetId, fleet, settings}
   */
  async function sessionFor(t, lookup) {
    const tk = typeof t === "string" && /^[A-Za-z0-9_-]{32}$/.test(t) ? t : "";
    const ref = tk ? db.collection("webSessions").doc(tk) : null;
    const snap = ref ? await ref.get() : null;
    const session = snap && snap.exists ? snap.data() : null;
    if (!session || Date.now() > Number(session.expiresAt || 0)) {
      throw new HttpsError("unauthenticated",
          "Please confirm your mobile number again.");
    }
    const fleetSnap = await db.collection("fleets").doc(session.fleetId).get();
    const fleet = fleetSnap.exists ? fleetSnap.data() : null;
    const settings = settingsOf(fleet);
    if (!fleet || !settings.enabled) {
      throw new HttpsError("not-found",
          "This booking page is not available.");
    }
    // Searching and quoting stop with a pause. A customer can still see
    // their bookings and finish paying for one already made.
    if (lookup) refuseIfClosed(fleet);
    if (lookup) {
      const n = await db.runTransaction(async (tx) => {
        const s = (await tx.get(ref)).data() || {};
        const used = s.lookupDay === dayKey() ? Number(s.lookups || 0) + 1 : 1;
        tx.update(ref, {lookupDay: dayKey(), lookups: used});
        return used;
      });
      if (n > LOOKUPS_PER_DAY) {
        throw new HttpsError("resource-exhausted",
            "Too many searches today. Please call us to book.");
      }
    }
    return {ref, session, fleetId: session.fleetId, fleet, settings};
  }


  /**
   * The words for when a booking is for.
   * @param {?number} ms Pickup time, or null for as soon as possible.
   * @return {string} "as soon as possible" or "Sat 8 Nov at 18:30".
   */
  function whenText(ms) {
    if (!ms) return "as soon as possible";
    return new Intl.DateTimeFormat("en-GB", {timeZone: "Europe/London",
      weekday: "short", day: "numeric", month: "short", hour: "2-digit",
      minute: "2-digit", hour12: false}).format(new Date(ms))
        .replace(",", "").replace(/ (\d\d:\d\d)$/, " at $1");
  }

  /**
   * First part of an address, for a text.
   * @param {Object} p Point.
   * @return {string} "12 Station Road".
   */
  const short = (p) => String((p && p.address) || "").split(",")[0]
      .slice(0, 40);
  const trackUrl = (ride) => `${BASE}/t/${ride.trackToken}`;
  const msOf = (ts) => ts && typeof ts.toMillis === "function" ?
    ts.toMillis() : (ts ? Number(ts) : null);

  /**
   * Texts the customer about their web booking. Never throws.
   * @param {Object} ride Ride data.
   * @param {string} body Message (the tracking link is added).
   * @param {string} rideId Ride (its number is in rideContacts).
   * @return {Promise<boolean>} Sent.
   */
  async function textCustomer(ride, body, rideId) {
    const phone = await contactsLib.customerPhone(rideId || "-", ride);
    if (!isUkMobile(phone)) return false;
    const fleetSnap = await db.collection("fleets").doc(ride.fleetId).get()
        .catch(() => null);
    const fleet = fleetSnap && fleetSnap.exists ? fleetSnap.data() :
      {name: ride.fleetName};
    const from = publicName(fleet) || "Your taxi";
    return sendText(fleet, phone, `${from}: ${body}`).catch(() => false);
  }

  /**
   * The text sent when a web booking is confirmed.
   * @param {Object} ride Ride data.
   * @return {string} Message.
   */
  function bookedText(ride) {
    const paid = ride.collectBy === "online" ?
      ` Paid by card: ${money(ride.fare && ride.fare.total)}.` :
      ` Fare about ${money(ride.fare && ride.fare.total)}, ` +
        "paid to the driver.";
    return `taxi booked, ${whenText(msOf(ride.pickupAt))} from ` +
      `${short(ride.pickupLocation)}.${paid} Track or cancel: ` +
      `${trackUrl(ride)}`;
  }

  /* --------------------------- owner settings ------------------------ */

  /**
   * Saves a fleet's booking page settings: on/off, its address, how
   * customers pay and which cars they can book.
   * @param {string} fleetId Fleet id.
   * @param {Object} fleet Fleet data.
   * @param {Object} d The caller's choices (missing = keep).
   * @param {string} uid Who saved it.
   * @return {Promise<Object>} {ok, slug, url}
   */
  async function saveWebBooking(fleetId, fleet, d, uid) {
    const old = settingsOf(fleet);
    const slug = slugOf(d.slug || old.slug || fleet.name);
    if (slug.length < 3) {
      throw new HttpsError("invalid-argument",
          "Choose a page address of at least 3 letters or numbers.");
    }
    const types = (Array.isArray(d.types) ? d.types : old.types)
        .filter((t) => ALL_TYPES.includes(t));
    if (!types.length) {
      throw new HttpsError("invalid-argument",
          "Choose at least one type of car customers can book.");
    }
    const payDriver = d.payDriver !== undefined ? d.payDriver === true :
      old.payDriver;
    const payOnline = d.payOnline !== undefined ? d.payOnline === true :
      old.payOnline;
    if (!payDriver && !payOnline) {
      throw new HttpsError("invalid-argument",
          "Customers need at least one way to pay.");
    }
    // The national desk's jobs go to every TakeARoute driver, and paid-
    // online jobs stay with a fleet's own drivers (fleet.js
    // assertNetworkJob): its customers pay the driver.
    if (fleet.nationalDesk === true && payOnline) {
      throw new HttpsError("invalid-argument", "The national booking " +
        "centre's jobs go to every TakeARoute driver, so customers pay " +
        "the driver. Online card payment is for a fleet's own drivers.");
    }
    const ref = db.collection("webBookers").doc(slug);
    await db.runTransaction(async (tx) => {
      const taken = await tx.get(ref);
      if (taken.exists && taken.data().fleetId !== fleetId) {
        throw new HttpsError("already-exists",
            "Another taxi firm already uses that page address. " +
            "Try another.");
      }
      if (old.slug && old.slug !== slug) {
        tx.delete(db.collection("webBookers").doc(old.slug));
      }
      tx.set(ref, {fleetId, at: Date.now()});
      tx.update(db.collection("fleets").doc(fleetId), {webBooking: {
        enabled: d.enabled !== undefined ? d.enabled === true : old.enabled,
        slug, payDriver, payOnline, types,
        updatedAt: Date.now(), updatedBy: uid}});
    });
    return {ok: true, slug, url: `${BASE}/b/${slug}`};
  }

  /* The owner switches the page on and chooses its address, how customers
     pay and which cars they can book. */
  out.saveFleetWebBooking = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, true);
    return saveWebBooking(me.fleetId, me.fleet, data || {}, me.uid);
  });

  /**
   * TakeARoute's own booking page is the national booking centre's: its
   * jobs go to every driver nearby. Admins run it from the admin dashboard.
   * @return {Promise<Object>} {fleetId, fleet}
   */
  async function nationalDesk() {
    const snap = await db.collection("fleets")
        .where("nationalDesk", "==", true).limit(1).get();
    if (snap.empty) {
      throw new HttpsError("failed-precondition", "No fleet is set as the " +
        "national booking centre. Set one on the Fleets page first.");
    }
    return {fleetId: snap.docs[0].id, fleet: snap.docs[0].data()};
  }

  /* The admin dashboard's view of TakeARoute's booking page. */
  out.adminDeskWebBooking = functions.https.onCall(async (data, context) => {
    await assertAdmin(context);
    const {fleetId, fleet} = await nationalDesk();
    const d = data || {};
    if (d.save !== true) {
      return {fleetId, name: fleet.name || "", base: `${BASE}/b/`,
        settings: settingsOf(fleet)};
    }
    return saveWebBooking(fleetId, fleet, Object.assign({}, d,
        {payOnline: false}), context.auth.uid);
  });

  /* ---------------------------- public page -------------------------- */

  /* What the booking page shows before sign-in. */
  out.webBookerInfo = functions.https.onCall(async (data) => {
    const {fleet, settings} = await fleetBySlug(data && data.slug);
    return {
      fleetName: publicName(fleet) || "",
      phone: fleet.officePhone || fleet.phone ||
        (fleet.phoneLine && fleet.phoneLine.number) || "",
      payDriver: settings.payDriver,
      payOnline: settings.payOnline,
      cardDaysAhead: CARD_DAYS_AHEAD,
      types: settings.types.map((t) => Object.assign({id: t}, TYPE_INFO[t])),
    };
  });

  /* Texts a sign-in code to a UK mobile. */
  out.webSendCode = functions.runWith({secrets: TWILIO_SECRETS}).https
      .onCall(async (data, context) => {
        const {fleetId, fleet} = await fleetBySlug(data && data.slug);
        const phone = toE164(data && data.phone);
        if (!isUkMobile(phone)) {
          throw new HttpsError("invalid-argument",
              "Enter a UK mobile number, for example 07700 900123.");
        }
        if (await isBlocked(fleetId, fleet, phone)) {
          throw new HttpsError("permission-denied", BLOCKED_TEXT);
        }
        const ip = limits.callerIp(context.rawRequest);
        const ipKey = `webcode_ip_${limits.hashOf(ip)}`;
        if (await limits.overLimit(db, ipKey, CODES_PER_IP_HOUR, "hour") ||
            await limits.overLimit(db, ipKey, CODES_PER_IP_DAY) ||
            await limits.overLimit(db,
                `webcode_phone_${limits.hashOf(phone)}`,
                CODES_PER_PHONE_DAY) ||
            await limits.overLimit(db, `webcode_fleet_${fleetId}`,
                CODES_PER_FLEET_HOUR, "hour")) {
          throw new HttpsError("resource-exhausted",
              "Too many codes requested. Please try again later or call us.");
        }
        const ref = db.collection("webCodes").doc(phone);
        const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          const sends = ((snap.exists && snap.data().sends) || [])
              .filter((t) => t > Date.now() - 3600 * 1000);
          if (sends.length >= CODES_PER_PHONE_HOUR) {
            throw new HttpsError("resource-exhausted",
                "We've sent a few codes already. Please wait a while and " +
                "try again.");
          }
          tx.set(ref, {codeHash: sha(`${phone}:${code}`), fleetId,
            expiresAt: Date.now() + CODE_MINUTES * 60 * 1000, tries: 0,
            sends: sends.concat(Date.now())});
        });
        const sent = await sendText(fleet, phone, `Your ${publicName(fleet)} ` +
          `booking code is ${code}. It works for ${CODE_MINUTES} minutes.`);
        if (!sent) {
          throw new HttpsError("unavailable",
              "We couldn't send a text just now. Please call us to book.");
        }
        return {ok: true};
      });

  /* Checks the code and starts a session. */
  out.webVerifyCode = functions.https.onCall(async (data) => {
    const {fleetId} = await fleetBySlug(data && data.slug);
    const phone = toE164(data && data.phone);
    const code = String((data && data.code) || "").replace(/\D/g, "");
    const ref = phone ? db.collection("webCodes").doc(phone) : null;
    if (!ref || code.length !== 6) {
      throw new HttpsError("invalid-argument", "Enter the 6-digit code.");
    }
    const ok = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const c = snap.exists ? snap.data() : null;
      if (!c || c.fleetId !== fleetId || Date.now() > c.expiresAt ||
          c.tries >= CODE_TRIES) {
        return null;
      }
      if (c.codeHash !== sha(`${phone}:${code}`)) {
        tx.update(ref, {tries: c.tries + 1});
        return false;
      }
      // Spent, but the send times stay for the hourly limit.
      tx.update(ref, {codeHash: null, tries: CODE_TRIES});
      return true;
    });
    if (ok === null) {
      throw new HttpsError("failed-precondition",
          "That code has expired. Ask for a new one.");
    }
    if (!ok) throw new HttpsError("invalid-argument", "That code is wrong.");
    const t = token(24);
    await db.collection("webSessions").doc(t).set({fleetId, phone,
      createdAt: Date.now(),
      expiresAt: Date.now() + SESSION_DAYS * 24 * 3600 * 1000});
    return {token: t};
  });

  /**
   * The customer's latest web bookings with this fleet.
   * @param {string} fleetId Fleet.
   * @param {string} phone E.164.
   * @return {Promise<Array>} Bookings, newest first.
   */
  async function myBookings(fleetId, phone) {
    const c = await db.collection("fleets").doc(fleetId).collection("customers")
        .doc(phone).get().catch(() => null);
    const ids = ((c && c.exists && c.data().webRides) || []).slice(-10)
        .reverse();
    const snaps = await Promise.all(ids.map((id) =>
      db.collection("rides").doc(id).get()));
    return snaps.filter((s) => s.exists).map((s) => {
      const r = s.data();
      return {id: s.id, status: r.status, trackToken: r.trackToken,
        pickup: r.pickupLocation && r.pickupLocation.address,
        dropoff: r.dropoffLocation && r.dropoffLocation.address,
        pickupAt: msOf(r.pickupAt), createdAt: msOf(r.timestamps &&
          r.timestamps.createdAt), fare: r.fare && r.fare.total,
        paidOnline: r.collectBy === "online"};
    });
  }

  /* The signed-in customer: name, saved addresses and bookings. */
  out.webSession = functions.https.onCall(async (data) => {
    const {session, fleetId} = await sessionFor(data && data.token);
    const card = await customerCard(fleetId, session.phone);
    return {phoneEnding: session.phone.slice(-3), name: card.name,
      saved: card.addresses.slice(0, 6),
      bookings: await myBookings(fleetId, session.phone)};
  });

  out.webPlaces = functions.https.onCall(async (data) => {
    await sessionFor(data && data.token, true);
    return {results: await booking.placeSearch(data)};
  });

  out.webPlace = functions.https.onCall(async (data) => {
    await sessionFor(data && data.token, true);
    return booking.placeDetails(data);
  });

  /* Fares for every car type the fleet offers. */
  out.webQuote = functions.https.onCall(async (data) => {
    const {settings, fleet} = await sessionFor(data && data.token, true);
    const pickup = booking.point(data && data.pickup);
    const dropoff = booking.point(data && data.dropoff);
    if (!pickup || !dropoff) {
      throw new HttpsError("invalid-argument",
          "Choose a pickup and a destination.");
    }
    // Priced at the pickup time (the fleet's night or holiday prices).
    const at = data.pickupAt ? Number(new Date(data.pickupAt)) : null;
    const q = await booking.quoteTypes(pickup, dropoff, [], settings.types,
        fleet, Number.isFinite(at) ? at : null);
    return {durationMinutes: q.durationMinutes, currency: q.currency,
      fares: settings.types.map((t) => Object.assign({id: t, fare: q.fares[t]},
          TYPE_INFO[t]))};
  });

  /* Books the taxi; for card payment, returns the Stripe page to pay on. */
  out.webBook = functions.runWith({secrets: SECRETS}).https
      .onCall(async (data) => {
        const d = data || {};
        const {session, fleetId, fleet, settings} =
          await sessionFor(d.token);
        refuseIfClosed(fleet);
        if (await isBlocked(fleetId, fleet, session.phone)) {
          throw new HttpsError("permission-denied", BLOCKED_TEXT);
        }
        const rideType = settings.types.includes(d.rideType) ? d.rideType :
          settings.types[0];
        const passengers = Math.round(Number(d.passengers) || 1);
        if (passengers < 1 || passengers > TYPE_INFO[rideType].seats) {
          throw new HttpsError("invalid-argument", `A ` +
            `${TYPE_INFO[rideType].label} car takes up to ` +
            `${TYPE_INFO[rideType].seats} passengers.`);
        }
        const online = d.pay === "card";
        if (online ? !settings.payOnline : !settings.payDriver) {
          throw new HttpsError("invalid-argument",
              "That way of paying is not available.");
        }
        const at = d.pickupAt ? Number(new Date(d.pickupAt)) : null;
        if (online && at && at > Date.now() + CARD_DAYS_AHEAD * 86400000) {
          throw new HttpsError("invalid-argument", "Card payment is for " +
            `trips in the next ${CARD_DAYS_AHEAD} days. Choose pay the ` +
            "driver, or book nearer the time.");
        }
        const open = (await myBookings(fleetId, session.phone))
            .filter((b) => LIVE.includes(b.status)).length;
        if (open >= OPEN_BOOKINGS) {
          throw new HttpsError("resource-exhausted", "You already have " +
            `${open} bookings open. Please call us for more.`);
        }
        if (await limits.overLimit(db,
            `webbook_${fleetId}_${limits.hashOf(session.phone)}`,
            BOOKINGS_PER_PHONE_DAY)) {
          throw new HttpsError("resource-exhausted", "That's a lot of " +
            "bookings today. Please call us to book.");
        }
        const trackToken = token(16);
        const result = await booking.bookPhoneJob({uid: null, fleetId, fleet,
          manager: {name: "Web booking"},
          bookedBy: {uid: null, name: "Web booking", via: "web"}}, {
          customer: {phone: session.phone, name: text(d.name, 80)},
          pickup: d.pickup,
          dropoff: d.dropoff,
          rideType,
          pickupAt: d.pickupAt || null,
          dispatchMode: (fleet.zones || []).length ? "queue" : "all",
          notes: [`${passengers} passenger${passengers === 1 ? "" : "s"}`,
            text(d.notes, 300)].filter(Boolean).join(". "),
        }, {paidOnline: online, extra: {channel: "web", trackToken,
          webPayment: online ? {status: "pending"} : null}});

        await db.collection("fleets").doc(fleetId).collection("customers")
            .doc(session.phone).set({webRides:
              FieldValue.arrayUnion(result.rideId)}, {merge: true});
        const rideRef = db.collection("rides").doc(result.rideId);

        if (!online) {
          const ride = (await rideRef.get()).data();
          await textCustomer(ride, bookedText(ride), result.rideId);
          return {rideId: result.rideId, trackToken, status: result.status};
        }

        // Card: a hold on TakeARoute's Stripe account, taken at the end of
        // the trip. The job waits for it (status payment_pending).
        const back = `${BASE}/b/${settings.slug}`;
        let checkout;
        try {
          checkout = await stripe.checkout.sessions.create({
            mode: "payment",
            line_items: [{quantity: 1, price_data: {
              currency: String(result.currency || "GBP").toLowerCase(),
              unit_amount: Math.round(result.fare * 100),
              product_data: {name:
                `Taxi with ${publicName(fleet) || "your taxi"}`,
              description: `${whenText(result.pickupAtMs)}. Your card ` +
                  "is charged when the trip ends."},
            }}],
            payment_intent_data: {capture_method: "manual",
              description:
                `Taxi booking ${result.rideId} (${publicName(fleet)})`,
              metadata: {type: "web_booking", webRideId: result.rideId,
                fleetId}},
            metadata: {type: "web_booking", webRideId: result.rideId, fleetId},
            client_reference_id: result.rideId,
            expires_at: Math.floor(Date.now() / 1000) + PAY_MINUTES * 60,
            success_url: `${back}?paid=${result.rideId}`,
            cancel_url: `${back}?unpaid=${result.rideId}`,
          });
        } catch (error) {
          console.error("Web booking checkout", error.message);
          await rideRef.update({"status": "cancelled", "cancelledBy": "system",
            "cancelReason": "payment_unavailable",
            "webPayment.status": "failed"});
          throw new HttpsError("unavailable", "Card payment isn't " +
            "working just now. Please choose pay the driver, or call us.");
        }
        await rideRef.update({"webPayment.sessionId": checkout.id});
        return {rideId: result.rideId, trackToken, checkoutUrl: checkout.url};
      });

  /**
   * Whether a ride is a real web booking: made by the server from a fleet's
   * booking page (webBook: a fleet job, booked via "web"). A passenger's own
   * app booking can never be one, whatever fields it carries, so nothing
   * here can release or capture an app trip's card hold (audit 13 Dec 2026,
   * H1).
   * @param {Object} ride Ride data.
   * @return {boolean}
   */
  function isWebBooking(ride) {
    return Boolean(ride) && ride.channel === "web" &&
      ride.source === "phone" && typeof ride.fleetId === "string" &&
      Boolean(ride.bookedBy) && ride.bookedBy.via === "web";
  }

  /**
   * Whether a Stripe PaymentIntent was made for this web booking: the
   * checkout that webBook opens tags it with the ride (webRideId).
   * @param {string} intentId PaymentIntent id.
   * @param {string} rideId Ride id.
   * @return {Promise<boolean>}
   */
  async function webIntentIsFor(intentId, rideId) {
    if (typeof intentId !== "string" || !intentId) return false;
    try {
      const pi = await stripe.paymentIntents.retrieve(intentId);
      return Boolean(pi && pi.metadata && pi.metadata.webRideId === rideId);
    } catch (error) {
      console.error("Web booking payment lookup", rideId, error.message);
      return false;
    }
  }

  /**
   * A booking was cancelled while the customer was still on Stripe's page.
   * Closes that page so they cannot pay, and if they already have, releases
   * the hold: nothing else ever would, as the job never reached
   * "authorised". Safe to call more than once.
   * @param {string} rideId Ride.
   * @param {Object} ride Ride data (cancelled).
   * @return {Promise<void>}
   */
  async function releaseLateHold(rideId, ride) {
    const wp = ride.webPayment || {};
    if (!isWebBooking(ride) || !wp.sessionId || wp.status !== "pending") {
      return;
    }
    await stripe.checkout.sessions.expire(wp.sessionId).catch(() => null);
    const cs = await stripe.checkout.sessions.retrieve(wp.sessionId,
        {expand: ["payment_intent"]});
    const pi = cs.payment_intent;
    const held = Boolean(pi && pi.status === "requires_capture");
    if (!held && cs.status === "open") return; // The sweep tries again.
    if (held) await stripe.paymentIntents.cancel(pi.id);
    await db.collection("rides").doc(rideId).update(Object.assign(
        {"webPayment.status": held ? "released" : "failed"},
        held ? {"webPayment.intentId": pi.id} : {}));
    if (held) {
      await textCustomer(ride, "your booking was cancelled before your " +
        "payment went through, so the hold on your card has been released.",
      rideId);
    }
  }

  /**
   * Once the card is held, sends the job out and texts the customer. Safe
   * to call more than once.
   * @param {string} rideId Ride.
   * @return {Promise<string>} The ride's status afterwards.
   */
  async function settlePayment(rideId) {
    const ref = db.collection("rides").doc(rideId);
    const ride = (await ref.get()).data();
    if (ride && !isWebBooking(ride)) return ride.status;
    if (!ride || ride.status !== "payment_pending") {
      if (ride && ride.status === "cancelled") {
        await releaseLateHold(rideId, ride).catch((error) =>
          console.error("Late hold release", rideId, error.message));
      }
      return ride ? ride.status : "missing";
    }
    const sessionId = ride.webPayment && ride.webPayment.sessionId;
    if (!sessionId) return ride.status;
    const cs = await stripe.checkout.sessions.retrieve(sessionId,
        {expand: ["payment_intent"]});
    const pi = cs.payment_intent;
    if (pi && pi.status === "requires_capture") {
      const nowMs = Date.now();
      const later = (msOf(ride.dispatchAt) || nowMs) > nowMs + 30 * 1000;
      const moved = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (snap.data().status !== "payment_pending") return false;
        tx.update(ref, Object.assign({
          "status": later ? "scheduled" : "dispatching",
          "webPayment.status": "authorised",
          "webPayment.intentId": pi.id,
          "webPayment.amount": pi.amount / 100,
          "payment.status": "authorised",
        }, later ? {} : {
          "dispatch.offeredAt": FieldValue.serverTimestamp(),
          "dispatch.rounds": 1,
        }));
        return true;
      });
      if (moved) await textCustomer(ride, bookedText(ride), rideId);
      return later ? "scheduled" : "dispatching";
    }
    const expired = cs.status === "expired" ||
      Date.now() > msOf(ride.timestamps && ride.timestamps.createdAt) +
        (PAY_MINUTES + 5) * 60 * 1000;
    if (expired) {
      await ref.update({"status": "cancelled", "cancelledBy": "system",
        "cancelReason": "not_paid", "cancelledAt": FieldValue.serverTimestamp(),
        "webPayment.status": "failed"});
      return "cancelled";
    }
    return ride.status;
  }

  /* The page calls this when Stripe sends the customer back. */
  out.webConfirmPayment = functions.runWith({secrets: SECRETS}).https
      .onCall(async (data) => {
        const {session} = await sessionFor(data && data.token);
        const rideId = idOf(data && data.rideId, "booking");
        const snap = await db.collection("rides").doc(rideId).get();
        const ride = snap.exists ? snap.data() : null;
        if (!ride || !isWebBooking(ride) || !ride.customer ||
            await contactsLib.customerPhone(rideId, ride) !== session.phone) {
          throw new HttpsError("not-found", "Booking not found.");
        }
        const status = await settlePayment(rideId);
        return {status, trackToken: ride.trackToken};
      });

  /* Every 5 minutes: card bookings whose customer closed the page before
     coming back are sent out once the hold shows up; unpaid ones lapse. */
  out.webBookingSweep = functions.runWith({secrets: SECRETS}).pubsub
      .schedule("every 5 minutes").onRun(async () => {
        const pending = await db.collection("rides")
            .where("status", "==", "payment_pending").limit(100).get();
        for (const doc of pending.docs) {
          await settlePayment(doc.id).catch((error) =>
            console.error("Web booking sweep", doc.id, error.message));
        }
        // Cancelled while the customer was paying, if the update trigger
        // could not release it.
        const unsettled = await db.collection("rides")
            .where("webPayment.status", "==", "pending").limit(100).get();
        for (const doc of unsettled.docs) {
          if (doc.data().status !== "cancelled") continue;
          await releaseLateHold(doc.id, doc.data()).catch((error) =>
            console.error("Late hold release", doc.id, error.message));
        }
        // A hold lasts about 7 days: tell the office before it lapses.
        const held = await db.collection("rides")
            .where("webPayment.status", "==", "authorised").limit(300).get();
        for (const doc of held.docs) {
          const r = doc.data();
          const created = msOf(r.timestamps && r.timestamps.createdAt);
          if (r.webPayment.holdExpiring === true || !created ||
              Date.now() - created < HOLD_WARN_MS) {
            continue;
          }
          await doc.ref.update({"webPayment.holdExpiring": true})
              .catch(() => null);
        }
        return null;
      });

  /**
   * Deletes everything a query finds, in batches.
   * @param {Object} query Firestore query.
   * @return {Promise<number>} How many were deleted.
   */
  async function purge(query) {
    let deleted = 0;
    for (;;) {
      const snap = await query.limit(400).get();
      if (snap.empty) return deleted;
      const batch = db.batch();
      snap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      deleted += snap.size;
      if (snap.size < 400) return deleted;
    }
  }

  /* Daily: sign-in sessions, codes, limits and booking links that have
     expired. Codes are kept an hour past expiry for the hourly send limit;
     counters two days, as the longest counts per day. */
  out.webCleanup = functions.pubsub.schedule("every day 03:30")
      .timeZone("Europe/London").onRun(async () => {
        const now = Date.now();
        const counts = await Promise.all([
          purge(db.collection("webSessions").where("expiresAt", "<", now)),
          purge(db.collection("webCodes")
              .where("expiresAt", "<", now - 3600 * 1000)),
          purge(db.collection("webLimits")
              .where("at", "<", now - 2 * 86400000)),
          // Every counted limit (limits.js), past its three days.
          purge(db.collection("rateLimits")
              .where("expireAt", "<", new Date(now))),
          purge(db.collection("bookingLinks").where("expiresAt", "<", now)),
          // Card payment links (cardSwitch.js), a week after they ran out.
          purge(db.collection("cardLinks")
              .where("expiresAt", "<", now - 7 * 86400000)),
          // Shared trip links (shareTripLink), a week after they ran out.
          purge(db.collection("tripShares")
              .where("expiresAt", "<", now - 7 * 86400000)),
        ]);
        console.log("Web clean-up:", counts.join(", "));
        return null;
      });

  /* The customer cancels before a driver has accepted. */
  out.webCancel = functions.https.onCall(async (data) => {
    const t = text(data && data.trackToken, 64);
    const found = t ? await db.collection("rides")
        .where("trackToken", "==", t).limit(1).get() : null;
    const doc = found && !found.empty ? found.docs[0] : null;
    if (!doc) throw new HttpsError("not-found", "Booking not found.");
    await db.runTransaction(async (tx) => {
      const r = (await tx.get(doc.ref)).data();
      if (!["payment_pending", "scheduled", "dispatching"].includes(r.status) ||
          r.driverId) {
        throw new HttpsError("failed-precondition", "A driver is already " +
          "on the way, so please call us to cancel.");
      }
      tx.update(doc.ref, {status: "cancelled", cancelledBy: "customer",
        cancelReason: "customer_web", cancelledAt:
          FieldValue.serverTimestamp()});
    });
    return {ok: true};
  });

  /* ------------------------------ tracking --------------------------- */

  // Links shared from the passenger's app ("Share my trip", below).
  const SHARE_TOKEN = /^s[A-Za-z0-9_-]{22}$/;
  const SHARE_STATUSES = ["accepted", "arrived", "ongoing"];
  const SHARE_HOURS = 24;

  /**
   * The driver as the tracking page shows them: first name, car, plate,
   * photo and, while they are on the way or on the trip, where they are.
   * No phone number or anything else from their record.
   * @param {Object} r Ride data.
   * @return {Promise<?Object>} Driver, or null before a driver accepts or
   *   once the trip is over.
   */
  async function driverView(r) {
    if (!r.driverId || !["accepted", "arrived", "ongoing"].includes(r.status)) {
      return null;
    }
    // On a job the driver's phone writes drivers/{id}.location. Not while
    // they are still finishing someone else's trip (a follow-on job,
    // followOn.js): that is the other passenger's journey.
    const dSnap = await db.collection("drivers").doc(r.driverId).get();
    const dv = dSnap.exists ? dSnap.data() : {};
    const loc = dv.location || {};
    const finishing = r.status === "accepted" && r.followOn &&
      !r.followOn.startedAt;
    const pos = !finishing && Number.isFinite(Number(loc.latitude)) &&
      Number.isFinite(Number(loc.longitude)) ?
      {latitude: Number(loc.latitude), longitude: Number(loc.longitude)} :
      null;
    return {
      name: passengerName(dv, "Your driver"),
      car: [dv.vehicleColor, dv.makeModel].filter(Boolean).join(" "),
      registration: dv.registrationNumber ?
        String(dv.registrationNumber).toUpperCase() : "",
      photo: dv.profileImage || null,
      position: pos,
    };
  }

  /**
   * Straight-line km between two points.
   * @param {Object} a Point.
   * @param {Object} b Point.
   * @return {number} Km (Infinity without both points).
   */
  function kmBetween(a, b) {
    if (!a || !b || !Number.isFinite(Number(a.latitude)) ||
        !Number.isFinite(Number(b.latitude))) {
      return Infinity;
    }
    const rad = (d) => Number(d) * Math.PI / 180;
    const dLat = rad(b.latitude - a.latitude);
    const dLon = rad(b.longitude - a.longitude);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) *
      Math.cos(rad(b.latitude)) * Math.sin(dLon / 2) ** 2;
    return 2 * 6371 * Math.asin(Math.sqrt(h));
  }

  /**
   * A rough time to the pickup (driver on the way) or to the drop-off
   * through the stops left (on the trip), from the car's position: the
   * same town-driving guess as follow-on jobs (followOn.js), not a road
   * route, so the page says "about". No Google call per poll.
   * @param {Object} r Ride data.
   * @param {?Object} driver From driverView.
   * @return {?number} Minutes, or null.
   */
  function etaMinutesOf(r, driver) {
    const pos = driver && driver.position;
    if (!pos) return null;
    let points;
    if (r.status === "accepted") {
      points = [r.pickupLocation];
    } else if (r.status === "ongoing") {
      const stops = Array.isArray(r.stops) ? r.stops : [];
      points = stops.slice(Math.max(0, Number(r.stopsCompleted) || 0))
          .concat([r.dropoffLocation]);
    } else {
      return null;
    }
    let km = 0;
    let from = pos;
    for (const p of points) {
      const leg = kmBetween(from, p);
      if (!Number.isFinite(leg)) return null;
      km += leg;
      from = p;
    }
    return Math.max(1, Math.round(km * 1.4 / 30 * 60));
  }

  /* What the tracking page shows. Polled every few seconds; the link in
     the customer's text is the key. A link the passenger shared from the
     app ("Share my trip", shareTripLink) starts with "s" and shows less. */
  out.webTrack = functions.https.onCall(async (data) => {
    const t = text(data && data.trackToken, 64);
    if (SHARE_TOKEN.test(t)) return sharedTrack(t);
    const found = /^[A-Za-z0-9_-]{22}$/.test(t) ? await db.collection("rides")
        .where("trackToken", "==", t).limit(1).get() : null;
    const doc = found && !found.empty ? found.docs[0] : null;
    if (!doc) throw new HttpsError("not-found", "Booking not found.");
    const r = doc.data();
    // An app ride booked for someone else (passengerFor) has no fleet: the
    // person riding gets the same page, without a fleet name or phone, and
    // without the price (the booker pays, unless it is a cash ride).
    const appRide = !r.fleetId;
    const fleetSnap = appRide ? null :
      await db.collection("fleets").doc(r.fleetId).get();
    const fleet = fleetSnap && fleetSnap.exists ? fleetSnap.data() : {};
    // Two days after the trip ended the link shows only that it ended, not
    // where from and to (audit 13 Dec 2026): the text it came in lasts.
    const endedMs = msOf(r.completedAt) || msOf(r.cancelledAt);
    if (["completed", "cancelled", "canceled"].includes(r.status) &&
        endedMs && Date.now() - endedMs > TRACK_DAYS_AFTER * 86400000) {
      return {status: r.status, expired: true,
        fleetName: appRide ? "TakeARoute" :
          publicName(fleet) || r.fleetName || "",
        phone: appRide ? "" : fleet.officePhone || fleet.phone || "",
        pickup: null, dropoff: null, driver: null, canCancel: false};
    }
    const result = {
      status: appRide && r.status === "searching" ? "dispatching" : r.status,
      fleetName: appRide ? "TakeARoute" :
        publicName(fleet) || r.fleetName || "",
      phone: appRide ? "" : fleet.officePhone || fleet.phone || "",
      bookedBy: appRide ? (r.bookedByName || "") : "",
      cash: appRide ? r.paymentMethod === "cash" : null,
      pickup: booking.point(r.pickupLocation),
      dropoff: booking.point(r.dropoffLocation),
      pickupAt: msOf(r.pickupAt),
      fare: appRide && r.paymentMethod !== "cash" ? null :
        r.fare && (r.fare.finalTotal || r.fare.total),
      paidOnline: r.collectBy === "online",
      paymentStatus: r.webPayment ? r.webPayment.status : null,
      canCancel: !appRide && ["payment_pending", "scheduled", "dispatching"]
          .includes(r.status) && !r.driverId,
      driver: await driverView(r),
    };
    result.etaMinutes = etaMinutesOf(r, result.driver);
    return result;
  });

  /* ---------------------------- share my trip ------------------------ */

  /* "Share my trip" in the passenger's app: a link to the tracking page
     for a friend or family member, sent from the phone's own share sheet.
     tripShares/{rideId} (server only) holds the token, so asking again
     gives the same link. The page it opens shows the driver's first name,
     car, plate and photo, where the car is while the driver is on the way
     and on the trip, the pickup and drop-off and a rough arrival time;
     never a phone number, the fare or how it is paid, and no cancel
     button. Once the trip is over or cancelled it says so and shows
     nothing else, and a day after the last share the link stops working
     (unless the trip is somehow still going). 16 random bytes, as the web
     booker's links: nobody guesses one. The token is not on the ride,
     which approved drivers can read while it is looking for a driver. */
  out.shareTripLink = functions.https.onCall(async (data, context) => {
    const uid = context.auth && context.auth.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Please sign in again.");
    }
    const rideId = text(data && data.rideId, 128);
    if (!rideId || rideId.includes("/")) {
      throw new HttpsError("invalid-argument", "Which trip?");
    }
    const rideRef = db.collection("rides").doc(rideId);
    const shareRef = db.collection("tripShares").doc(rideId);
    const share = await db.runTransaction(async (tx) => {
      const [rideSnap, shareSnap] = await Promise.all([tx.get(rideRef),
        tx.get(shareRef)]);
      const r = rideSnap.exists ? rideSnap.data() : null;
      // Only the passenger who booked it, and only an app ride: a phone or
      // web booking has its own tracking link, texted by the office.
      if (!r || r.riderId !== uid || r.fleetId) {
        throw new HttpsError("permission-denied",
            "You can only share your own trip.");
      }
      if (!SHARE_STATUSES.includes(r.status) || !r.driverId) {
        throw new HttpsError("failed-precondition", "You can share your " +
          "trip once a driver is on the way.");
      }
      const expiresAt = Date.now() + SHARE_HOURS * 3600 * 1000;
      const old = shareSnap.exists ? shareSnap.data() : null;
      if (old && old.riderId === uid && SHARE_TOKEN.test(old.token || "")) {
        tx.update(shareRef, {expiresAt, shares: FieldValue.increment(1)});
        return old.token;
      }
      const fresh = `s${token(16)}`;
      tx.set(shareRef, {token: fresh, rideId, riderId: uid, expiresAt,
        shares: 1, createdAt: FieldValue.serverTimestamp()});
      return fresh;
    });
    return {url: `${BASE}/t/${share}`, token: share};
  });

  /**
   * What a shared trip link shows (see shareTripLink).
   * @param {string} t Share token.
   * @return {Promise<Object>} The tracking page's data, shared: true.
   */
  async function sharedTrack(t) {
    const found = await db.collection("tripShares").where("token", "==", t)
        .limit(1).get();
    const s = found.empty ? null : found.docs[0].data();
    const rideSnap = s ? await db.collection("rides").doc(s.rideId).get() :
      null;
    const r = rideSnap && rideSnap.exists ? rideSnap.data() : null;
    const live = Boolean(r && SHARE_STATUSES.includes(r.status));
    if (!r || r.riderId !== s.riderId ||
        (!live && Number(s.expiresAt || 0) < Date.now())) {
      throw new HttpsError("not-found", "This trip link has expired.");
    }
    const riderSnap = await db.collection("riders").doc(r.riderId).get()
        .catch(() => null);
    const rider = riderSnap && riderSnap.exists ? riderSnap.data() : {};
    const first = String(rider.firstName || rider.fullName ||
      r.bookedByName || "").trim().split(/\s+/)[0].slice(0, 40);
    const ended = ["completed", "cancelled", "canceled"].includes(r.status);
    const result = {
      shared: true,
      sharedBy: first,
      status: r.status === "canceled" ? "cancelled" :
        live || ended ? r.status : "dispatching",
      fleetName: "TakeARoute",
      phone: "",
      bookedBy: "",
      cash: null,
      // Where they are going, while the trip is on; nothing once it ends.
      pickup: live ? booking.point(r.pickupLocation) : null,
      dropoff: live ? booking.point(r.dropoffLocation) : null,
      pickupAt: null,
      fare: null,
      paidOnline: false,
      paymentStatus: null,
      canCancel: false,
      driver: live ? await driverView(r) : null,
    };
    result.etaMinutes = etaMinutesOf(r, result.driver);
    return result;
  }

  /* An app ride booked for someone else (passengerFor, their mobile in
     rides/{id}/contact/passenger): text them when a driver is on the way,
     with a tracking link, and when the driver is outside. */
  out.someoneElseUpdates = functions.runWith({secrets: TWILIO_SECRETS})
      .firestore.document("rides/{rideId}")
      .onUpdate(async (change, context) => {
        const before = change.before.data();
        const after = change.after.data();
        const pf = after.passengerFor;
        if (!pf || pf.hasPhone !== true || after.fleetId ||
            before.status === after.status ||
            !["accepted", "arrived"].includes(after.status) ||
            !after.driverId) {
          return null;
        }
        const c = await change.after.ref.collection("contact")
            .doc("passenger").get().catch(() => null);
        const phone = c && c.exists ? toE164(c.data().phone) : null;
        if (!isUkMobile(phone)) return null;

        let trackToken = after.trackToken;
        if (!trackToken) {
          trackToken = token(16);
          await change.after.ref.update({trackToken}).catch(() => null);
        }
        const link = `${BASE}/t/${trackToken}`;
        const app = {name: "TakeARoute"};
        const by = after.bookedByName ?
          ` (booked by ${after.bookedByName})` : "";
        let body;
        if (after.status === "accepted") {
          const dSnap = await db.collection("drivers").doc(after.driverId)
              .get();
          const dv = dSnap.exists ? dSnap.data() : {};
          const who = passengerName(dv, "Your driver");
          const car = [dv.vehicleColor, dv.makeModel,
            dv.registrationNumber ?
              String(dv.registrationNumber).toUpperCase() : null]
              .filter(Boolean).join(" ");
          body = `TakeARoute: hi ${pf.name}, ${who} is on the way to pick ` +
            `you up${car ? ` in a ${car}` : ""}${by}. Track: ${link}`;
        } else {
          body = `TakeARoute: ${pf.name}, your driver is outside ` +
            `${short(after.pickupLocation)}. Track: ${link}`;
        }
        const sent = await sendText(app, phone, body).catch(() => false);
        console.log("Someone-else text", context.params.rideId, after.status,
            sent ? "sent" : "not sent");
        return null;
      });

  /* Texts the customer as the job moves on, takes the card payment when it
     ends and releases the hold if it is cancelled. */
  out.webBookingUpdates = functions.runWith({secrets: SECRETS}).firestore
      .document("rides/{rideId}")
      .onUpdate(async (change, context) => {
        const before = change.before.data();
        const after = change.after.data();
        if (!isWebBooking(after) || before.status === after.status) {
          return null;
        }
        const rideId = context.params.rideId;
        const wp = after.webPayment || {};

        if (after.status === "accepted" && after.driverId) {
          const dSnap = await db.collection("drivers").doc(after.driverId)
              .get();
          const dv = dSnap.exists ? dSnap.data() : {};
          const who = passengerName(dv, "Your driver");
          const car = [dv.vehicleColor, dv.makeModel,
            dv.registrationNumber ?
              String(dv.registrationNumber).toUpperCase() : null]
              .filter(Boolean).join(" ");
          await textCustomer(after, `${who} is on the way` +
            `${car ? ` in a ${car}` : ""}. Track: ${trackUrl(after)}`,
          rideId);
        } else if (after.status === "arrived") {
          await textCustomer(after, "your driver is outside. " +
            `Track: ${trackUrl(after)}`, rideId);
        } else if (after.status === "completed" && wp.status === "authorised" &&
            wp.intentId) {
          await takePayment(rideId, after);
        } else if (["cancelled", "canceled"].includes(after.status)) {
          if (wp.status === "authorised" && wp.intentId &&
              await webIntentIsFor(wp.intentId, rideId)) {
            try {
              await stripe.paymentIntents.cancel(wp.intentId);
              await change.after.ref.update({"webPayment.status": "released"});
            } catch (error) {
              console.error("Web hold release", rideId, error.message);
            }
          }
          if (before.status !== "payment_pending" &&
              after.cancelledBy !== "customer") {
            await textCustomer(after, "sorry, your booking was cancelled." +
              `${wp.status === "authorised" ? " The hold on your card " +
                "has been released." : ""} Please call us if you still ` +
              "need a taxi.", rideId);
          } else if (after.cancelledBy === "customer") {
            await textCustomer(after, "your booking is cancelled." +
              `${wp.status === "authorised" ? " The hold on your card " +
                "has been released." : ""}`, rideId);
          }
          if (before.status === "payment_pending") {
            await releaseLateHold(rideId, after).catch((error) =>
              console.error("Late hold release", rideId, error.message));
          }
        }
        return null;
      });

  /**
   * Takes the fare from the card hold and credits the fleet's wallet, once.
   * @param {string} rideId Ride.
   * @param {Object} ride Ride data (completed).
   * @return {Promise<void>}
   */
  async function takePayment(rideId, ride) {
    const wp = ride.webPayment;
    if (!(await webIntentIsFor(wp.intentId, rideId))) {
      console.error("Web booking capture: not this booking's payment", rideId,
          wp.intentId);
      await db.collection("rides").doc(rideId).update({
        "webPayment.status": "failed",
        "webPayment.error": "payment_not_for_booking"});
      await alerts.raise("web_capture_failed", rideId, {
        title: "Online booking: payment is not this booking's",
        detail: "The card payment on this booking was not made for it, so " +
          "nothing was charged.",
        amount: Number((ride.fare && ride.fare.total) || 0),
        currency: String(ride.currency || "GBP").toUpperCase(),
        rideId, driverId: ride.driverId || null, fleetId: ride.fleetId,
        paymentIntentId: wp.intentId,
      });
      return;
    }
    // A trip the driver ended early is charged the fare so far. The update
    // that sets it may not have run yet, so make sure of it here.
    let rideFare = ride.fare;
    if (deps.settleEndedEarly && ride.completedAwayFromDropoff &&
        !ride.endedEarlyBy && rideFare && rideFare.fullTotal === undefined) {
      try {
        rideFare = await deps.settleEndedEarly(rideId, ride);
      } catch (error) {
        console.error("Web fare so far, full fare:", rideId, error.message);
      }
    }
    const fare = Number((rideFare && (rideFare.finalTotal ||
      rideFare.total)) || 0);
    const held = Math.round(Number(wp.amount || 0) * 100);
    const pence = Math.min(Math.round(fare * 100), held);
    let pi;
    try {
      pi = await stripe.paymentIntents.capture(wp.intentId,
          {amount_to_capture: pence,
            expand: ["latest_charge.balance_transaction"]},
          {idempotencyKey: `web_${rideId}`});
    } catch (error) {
      console.error("Web booking capture", rideId, error.message);
      await db.collection("rides").doc(rideId).update({
        "webPayment.status": "failed",
        "webPayment.error": String(error.message).slice(0, 200)});
      await alerts.raise("web_capture_failed", rideId, {
        title: "Online booking: card could not be charged",
        detail: String(error.message).slice(0, 300),
        amount: fare, currency: String(ride.currency || "GBP").toUpperCase(),
        rideId, driverId: ride.driverId || null, fleetId: ride.fleetId,
        paymentIntentId: wp.intentId,
      });
      return;
    }
    const amount = (pi.amount_received || pence) / 100;
    // The firm pays Stripe's fee: Stripe's own figure for this charge, or
    // the standard UK card rate (1.5% + 20p) if Stripe didn't send it.
    const bt = pi.latest_charge && pi.latest_charge.balance_transaction;
    const feePence = bt && Number.isFinite(Number(bt.fee)) ? Number(bt.fee) :
      Math.round(amount * 100 * 0.015 + 20);
    const fee = Math.round(feePence) / 100;
    const feeRef = db.collection("fleetWallets").doc(ride.fleetId)
        .collection("transactions").doc(`webfee_${rideId}`);
    const walletRef = db.collection("fleetWallets").doc(ride.fleetId);
    const txRef = walletRef.collection("transactions").doc(`web_${rideId}`);
    await db.runTransaction(async (tx) => {
      if ((await tx.get(txRef)).exists) return;
      tx.set(walletRef, {
        availableBalance: FieldValue.increment(Math.round((amount - fee) *
          100) / 100),
        totalWebCardFares: FieldValue.increment(amount),
        totalCardFees: FieldValue.increment(fee),
        updatedAt: FieldValue.serverTimestamp()}, {merge: true});
      tx.set(txRef, {type: "web_card_fare", amount, rideId,
        driverId: ride.driverId || null, paymentIntentId: wp.intentId,
        description: "Online booking paid by card",
        createdAt: FieldValue.serverTimestamp()});
      tx.set(feeRef, {type: "card_fee", amount: -fee, rideId,
        paymentIntentId: wp.intentId, estimated: !bt,
        description: "Card payment fee (Stripe) for that online booking",
        createdAt: FieldValue.serverTimestamp()});
      tx.update(db.collection("rides").doc(rideId), {
        "webPayment.status": "captured",
        "webPayment.capturedAmount": amount,
        "webPayment.cardFee": fee,
        "webPayment.capturedAt": Timestamp.now(),
        "payment.status": "captured"});
    });
  }

  return out;
};
