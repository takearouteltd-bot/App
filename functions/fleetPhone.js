/* ======================================
   FLEET OFFICE PHONE
   Customers ring the fleet's usual taxi number. The fleet forwards it,
   once, to a TakeARoute (Twilio) number; calls then ring on every
   available operator's screen in the fleet dashboard (Twilio Voice in the
   browser) and the first to answer gets the call, with the booking form
   filled in from the caller's contact card.

   Setting up, all from the dashboards (no Twilio console):
   - A TakeARoute admin gives the fleet a line: buys a UK number
     (adminFleetPhoneSearch, adminFleetPhoneBuy) or, for one fleet, lends
     it the app's own calling number (adminFleetPhoneUseAppNumber). The
     server points the number at fleetVoice. adminFleetPhoneRelease ends it.
   - The fleet owner enters their own taxi number and line type
     (saveFleetPhoneSettings), dials the forwarding code the dashboard
     shows, and presses Test (testFleetForwarding): we ring their number
     from ours, and when it comes back to us forwarded the fleet is marked
     connected (phoneLine.forwarding), noting whether the caller's number
     came through (some networks hide it, which stops the pop-up).
   - The voice keys the browser phone needs (an API key and a TwiML app)
     are created on first use and kept in serverOnly/twilioVoice, which no
     client can read (no rule matches it).

   fleets/{id}.phoneLine
     number, numberSid      the TakeARoute number calls arrive on
     shared                 true when it is the app's own calling number
     ownNumber, lineType    the fleet's taxi number and kind of line
     forwarding             {status: "connected", at, callerIdShown}
   fleetManagers/{uid}.phoneAvailable   rings for this operator
   fleets/{id}/phoneCalls/{callSid}     call log (in and out)

   Calls into the app's own number from someone on a live trip are put
   through to their driver or passenger, as app calls are; everyone else
   reaches the fleet that number is lent to.
   ====================================== */

const crypto = require("crypto");
const limits = require("./limits");

// Calls one operator may make from the dashboard in a day, and forwarding
// tests one fleet may run (audit 13 Dec 2026, M2).
const CALLS_PER_OPERATOR_DAY = 150;
const FORWARD_TESTS_PER_DAY = 10;

module.exports = (deps) => {
  const {functions, db, toE164, TWILIO_SECRETS, twilioConfig,
    assertFleetManager, assertAdmin, findRiderByPhone, findDriversByPhone,
    phoneFor, text, FieldValue, lineTools} = deps;
  const {HttpsError} = functions.https;
  const out = {};

  const PROJECT = process.env.GCLOUD_PROJECT ||
    process.env.GCP_PROJECT || "takearoute-719df";
  const EMULATED = process.env.FUNCTIONS_EMULATOR === "true";
  // Where Twilio calls us back. Tests point TWILIO_API_BASE at a fake.
  const VOICE_URL = EMULATED ?
    `http://127.0.0.1:5001/${PROJECT}/us-central1/fleetVoice` :
    `https://us-central1-${PROJECT}.cloudfunctions.net/fleetVoice`;
  const API = process.env.TWILIO_API_BASE || "https://api.twilio.com";
  const NUMBERS_API = process.env.TWILIO_NUMBERS_BASE ||
    "https://numbers.twilio.com";
  const HOLD_MUSIC =
    "http://com.twilio.sounds.music.s3.amazonaws.com/MARKOVICHAMP-Borghestral.mp3";
  const RING_SECONDS = 25;
  const MAX_ROUNDS = 4; // ring rounds before a call counts as missed
  // Twilio rings at most 10 browsers for one call.
  const MAX_OPERATORS = 10;
  // An operator marked on a call longer than this is treated as free (a
  // flag left behind by a closed browser).
  const ON_CALL_STALE_MS = 2 * 3600 * 1000;
  // Background tabs may only tick once a minute, so allow for a few misses.
  const PHONE_SEEN_STALE_MS = 3 * 60 * 1000;
  const LIVE_TRIP = ["accepted", "arrived", "ongoing"];

  /* ------------------------------ helpers ---------------------------- */

  const xml = (v) => String(v == null ? "" : v).replace(/[<>&"']/g, (c) =>
    ({"<": "&lt;", ">": "&gt;", "&": "&amp;", "\"": "&quot;",
      "'": "&apos;"})[c]);
  const say = (line) =>
    `<Say voice="alice" language="en-GB">${xml(line)}</Say>`;
  const twiml = (inner) =>
    `<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`;
  const voiceUrl = (params) => VOICE_URL + "?" +
    new URLSearchParams(params).toString();
  const operatorId = (uid) => `fm_${uid}`;

  /**
   * Calls the Twilio REST API with the account's own key.
   * @param {Object} tw twilioConfig().
   * @param {string} method GET, POST or DELETE.
   * @param {string} path After /2010-04-01/Accounts/{sid}, or a full URL.
   * @param {Object=} params Form fields (POST) or query (GET).
   * @return {Promise<Object>} Parsed JSON ({} for DELETE).
   */
  async function twilioApi(tw, method, path, params) {
    const base = path.startsWith("http") ? path :
      `${API}/2010-04-01/Accounts/${tw.sid}${path}`;
    const qs = params ? new URLSearchParams(params).toString() : "";
    const url = method === "GET" && qs ? `${base}?${qs}` : base;
    const response = await fetch(url, {
      method,
      headers: {
        "Authorization": "Basic " +
          Buffer.from(`${tw.sid}:${tw.token}`).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: method === "POST" ? qs : undefined,
    });
    if (method === "DELETE" && response.ok) return {};
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error("Twilio", method, path, response.status,
          result && result.message);
      throw new HttpsError("internal", (result && result.message) ||
        "The phone service did not accept that. Please try again.");
    }
    return result;
  }

  /**
   * Twilio signs every webhook with the account's auth token; anything
   * unsigned or signed wrongly is refused.
   * @param {Object} req Express request.
   * @param {string} token Auth token.
   * @return {boolean} Whether the signature matches.
   */
  function signedByTwilio(req, token) {
    const given = req.get("X-Twilio-Signature") || "";
    const original = req.originalUrl || req.url || "";
    const query = original.includes("?") ?
      original.slice(original.indexOf("?")) : "";
    const params = req.body && typeof req.body === "object" ? req.body : {};
    const data = Object.keys(params).sort()
        .reduce((acc, k) => acc + k + params[k], VOICE_URL + query);
    const expected = crypto.createHmac("sha1", token)
        .update(Buffer.from(data, "utf-8")).digest("base64");
    return given.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
  }

  /**
   * The API key and TwiML app the browser phone needs, made on first use.
   * @param {Object} tw twilioConfig().
   * @return {Promise<Object>} {keySid, keySecret, appSid}
   */
  async function voiceKeys(tw) {
    const ref = db.collection("serverOnly").doc("twilioVoice");
    const snap = await ref.get();
    const have = snap.exists ? snap.data() : {};
    if (have.keySid && have.keySecret && have.appSid &&
        have.accountSid === tw.sid && have.voiceUrl === VOICE_URL) {
      return have;
    }
    const keys = have.keySid && have.keySecret && have.accountSid === tw.sid ?
      {sid: have.keySid, secret: have.keySecret} :
      await twilioApi(tw, "POST", "/Keys.json",
          {FriendlyName: "TakeARoute fleet dashboard phone"});
    const app = have.appSid && have.accountSid === tw.sid ?
      await twilioApi(tw, "POST", `/Applications/${have.appSid}.json`, {
        VoiceUrl: voiceUrl({step: "outgoing"}), VoiceMethod: "POST",
      }) :
      await twilioApi(tw, "POST", "/Applications.json", {
        FriendlyName: "TakeARoute fleet dashboard phone",
        VoiceUrl: voiceUrl({step: "outgoing"}), VoiceMethod: "POST",
      });
    const saved = {keySid: keys.sid, keySecret: keys.secret,
      appSid: app.sid, accountSid: tw.sid, voiceUrl: VOICE_URL,
      updatedAt: new Date().toISOString()};
    await ref.set(saved);
    return saved;
  }

  /**
   * A Twilio access token for the browser phone (a signed JWT).
   * @param {Object} tw twilioConfig().
   * @param {Object} keys voiceKeys().
   * @param {string} identity Operator identity.
   * @param {number} ttl Seconds.
   * @return {string} Token.
   */
  function accessToken(tw, keys, identity, ttl) {
    const now = Math.floor(Date.now() / 1000);
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const head = b64({typ: "JWT", alg: "HS256", cty: "twilio-fpa;v=1"});
    const body = b64({
      jti: `${keys.keySid}-${now}`, iss: keys.keySid, sub: tw.sid,
      iat: now, nbf: now, exp: now + ttl,
      grants: {identity, voice: {
        incoming: {allow: true},
        outgoing: {application_sid: keys.appSid},
      }},
    });
    const sig = crypto.createHmac("sha256", keys.keySecret)
        .update(`${head}.${body}`).digest("base64url");
    return `${head}.${body}.${sig}`;
  }

  /**
   * The fleet a TakeARoute number is set up for.
   * @param {string} number E.164.
   * @return {Promise<?Object>} {id, data}
   */
  async function fleetForNumber(number) {
    const snap = await db.collection("fleets")
        .where("phoneLine.number", "==", number).limit(1).get();
    return snap.empty ? null : {id: snap.docs[0].id,
      data: snap.docs[0].data()};
  }

  /**
   * The other side of a live app trip for someone ringing the app number.
   * @param {string} from Caller, E.164.
   * @return {Promise<?string>} Number to put them through to.
   */
  async function tripPartnerFor(from) {
    const rider = await findRiderByPhone(from).catch(() => null);
    if (rider && rider.currentRideId) {
      const ride = await db.collection("rides").doc(rider.currentRideId).get();
      const r = ride.exists ? ride.data() : null;
      if (r && LIVE_TRIP.includes(r.status) && r.driverId) {
        return phoneFor("drivers", r.driverId);
      }
    }
    const drivers = await findDriversByPhone(from).catch(() => []);
    for (const d of drivers) {
      const rideId = d.data().currentRideId;
      if (!rideId) continue;
      const ride = await db.collection("rides").doc(rideId).get();
      const r = ride.exists ? ride.data() : null;
      if (r && LIVE_TRIP.includes(r.status) && r.riderId) {
        return phoneFor("riders", r.riderId);
      }
    }
    return null;
  }

  /**
   * Points a TakeARoute number at fleetVoice.
   * @param {Object} tw twilioConfig().
   * @param {string} numberSid Twilio number SID.
   * @return {Promise<void>}
   */
  async function routeNumber(tw, numberSid) {
    await twilioApi(tw, "POST", `/IncomingPhoneNumbers/${numberSid}.json`, {
      VoiceUrl: voiceUrl({step: "incoming"}), VoiceMethod: "POST",
      StatusCallback: voiceUrl({step: "status"}), StatusCallbackMethod: "POST",
    });
  }

  /**
   * Whether the operator's browser is still there. A closed tab says
   * nothing, so a dashboard that sends fleetPhoneHeartbeat is counted gone
   * once it stops; an operator with no heartbeat yet is left as they are.
   * @param {Object} m fleetManagers data.
   * @return {boolean} Still there.
   */
  function browserAlive(m) {
    const seen = Date.parse(m.phoneSeenAt || "");
    return !Number.isFinite(seen) || Date.now() - seen < PHONE_SEEN_STALE_MS;
  }

  /**
   * Whether an operator is free to ring: not on a call (or the flag is
   * stale).
   * @param {Object} m fleetManagers data.
   * @return {boolean} Free.
   */
  function freeToRing(m) {
    const on = m.phoneOnCall;
    return !on || !on.since || Date.now() - Date.parse(on.since) >
      ON_CALL_STALE_MS;
  }

  /**
   * Marks an operator on a call, or free again (only if it is that call).
   * @param {string} uid Operator.
   * @param {?string} callSid The call, or null to clear.
   * @param {string=} clearing The call being cleared.
   * @return {Promise<void>}
   */
  async function markOnCall(uid, callSid, clearing) {
    if (!uid) return;
    const ref = db.collection("fleetManagers").doc(uid);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const on = snap.data().phoneOnCall;
      if (callSid) {
        tx.update(ref, {phoneOnCall: {callSid,
          since: new Date().toISOString()}});
      } else if (on && (!clearing || on.callSid === clearing)) {
        tx.update(ref, {phoneOnCall: FieldValue.delete()});
      }
    }).catch((e) => console.error("markOnCall", uid, e.message));
  }

  /**
   * Adds a finished call to the fleet's monthly phone totals
   * (fleets/{id}.phoneUsage["2026-11"]), in UK months. Minutes are per
   * call rounded up, as Twilio bills them; an incoming call counts from
   * the moment it reached us, so waiting on hold is included.
   * @param {string} fleetId Fleet.
   * @param {Object} add {direction, seconds, missed}
   * @return {Promise<void>}
   */
  async function addUsage(fleetId, add) {
    if (!fleetId) return;
    const month = new Intl.DateTimeFormat("en-CA", {timeZone: "Europe/London",
      year: "numeric", month: "2-digit"}).format(new Date()).slice(0, 7);
    const seconds = Math.max(0, Number(add.seconds) || 0);
    const minutes = seconds ? Math.ceil(seconds / 60) : 0;
    const key = `phoneUsage.${month}`;
    const inbound = add.direction !== "out";
    const botSeconds = Math.max(0, Number(add.botSeconds) || 0);
    await db.collection("fleets").doc(fleetId).update({
      [`${key}.calls`]: FieldValue.increment(1),
      [`${key}.${inbound ? "inMinutes" : "outMinutes"}`]:
        FieldValue.increment(minutes),
      [`${key}.missed`]: FieldValue.increment(add.missed ? 1 : 0),
      // The booking bot's share of incoming calls (it costs more a minute).
      [`${key}.botCalls`]: FieldValue.increment(add.bot ? 1 : 0),
      [`${key}.botMinutes`]: FieldValue.increment(botSeconds ?
        Math.ceil(botSeconds / 60) : 0),
    }).catch((e) => console.error("addUsage", fleetId, e.message));
  }

  const callRef = (fleetId, callSid) => db.collection("fleets").doc(fleetId)
      .collection("phoneCalls").doc(callSid);

  /* ---------------------------- blocked numbers ---------------------- */

  /* fleets/{id}/blockedNumbers/{+44...}: callers the fleet won't take
     bookings from. Staff read them (rules); only these functions write. */
  const blockedRef = (fleetId, phone) => db.collection("fleets").doc(fleetId)
      .collection("blockedNumbers").doc(phone);
  // Twilio shows a hidden caller as one of these (or nothing at all).
  const WITHHELD = ["+266696687", "+86282452253", "+7378742833",
    "+2562533", "+8656696"];

  /**
   * Whether the caller hid their number.
   * @param {string} from Caller, as Twilio sent it.
   * @return {boolean} Withheld.
   */
  function isWithheld(from) {
    const f = String(from || "").trim();
    return !f || !/^\+\d{8,15}$/.test(f) || WITHHELD.includes(f) ||
      /anonymous|restricted|unknown|private|unavailable/i.test(f);
  }

  /**
   * Whether the fleet has blocked this number (or withheld numbers).
   * @param {string} fleetId Fleet.
   * @param {Object} fleet Fleet data.
   * @param {string} phone Caller (E.164) or a withheld marker.
   * @return {Promise<?string>} "number", "withheld" or null.
   */
  async function blockedFor(fleetId, fleet, phone) {
    if (isWithheld(phone)) {
      return fleet && fleet.blockWithheld === true ? "withheld" : null;
    }
    const snap = await blockedRef(fleetId, phone).get().catch(() => null);
    return snap && snap.exists ? "number" : null;
  }

  /**
   * The fleet's operators who can be rung now: available, active and not
   * on a call. Longest-waiting first, up to 10.
   * @param {string} fleetId Fleet.
   * @return {Promise<Array>} fleetManagers snapshots.
   */
  async function freeOperators(fleetId) {
    const ops = await db.collection("fleetManagers")
        .where("fleetId", "==", fleetId)
        .where("phoneAvailable", "==", true).get();
    return ops.docs.filter((d) => d.data().isActive === true &&
      freeToRing(d.data()) && browserAlive(d.data()))
        .sort((a, b) => String(a.data().phoneLastCallAt || "")
            .localeCompare(String(b.data().phoneLastCallAt || "")))
        .slice(0, MAX_OPERATORS);
  }

  // The booking bot, for calls nobody in the office can take (fleetBot.js).
  const bot = require("./fleetBot")({functions, db, FieldValue, text,
    booking: deps.booking, twilioApi, twilioConfig, TWILIO_SECRETS, voiceUrl,
    xml, callRef, addUsage, assertFleetManager,
    freeOperatorCount: async (fleetId) => (await freeOperators(fleetId))
        .length});
  Object.assign(out, bot.out);
  // The same texting for card payment links (cardSwitch.js).
  if (deps.shared) deps.shared.sendText = bot.sendText;

  // The web booker (one booking page per fleet) and its tracking page.
  Object.assign(out, require("./fleetWeb")({functions, db, FieldValue, text,
    toE164, booking: deps.booking, sendText: bot.sendText,
    customerCard: bot.customerCard, assertFleetManager, TWILIO_SECRETS,
    stripe: deps.stripe, STRIPE_SECRETS: deps.STRIPE_SECRETS,
    settleEndedEarly: deps.settleEndedEarly,
    isBlocked: async (fleetId, fleet, phone) =>
      (await blockedFor(fleetId, fleet, phone)) === "number"}));

  /* ------------------------------ webhooks --------------------------- */

  /* Every Twilio callback for the office phone, by ?step=. Answers TwiML. */
  out.fleetVoice = functions.runWith({secrets: bot.allSecrets})
      .https.onRequest(async (req, res) => {
        let tw;
        try {
          tw = twilioConfig();
        } catch (e) {
          res.status(503).send("Calling is not switched on.");
          return;
        }
        if (req.method !== "POST" || !signedByTwilio(req, tw.token)) {
          res.status(403).send("Forbidden");
          return;
        }
        const step = String(req.query.step || "");
        const p = req.body || {};
        const send = (inner) => res.type("text/xml").send(twiml(inner));
        try {
          if (step === "incoming") return send(await incoming(tw, p, req));
          if (step === "after") return send(await afterDial(p, req));
          if (step === "bot") return send(await bot.turn(p, req));
          if (step === "answered") {
            await answered(p, req);
            return res.status(204).send("");
          }
          if (step === "status") {
            await callEnded(p);
            return res.status(204).send("");
          }
          if (step === "outgoing") return send(await outgoing(tw, p));
          if (step === "outDone") {
            const fleetId = String(req.query.fleet || "");
            await markOnCall(String(req.query.uid || ""), null, p.CallSid);
            const outRef = callRef(fleetId, p.CallSid);
            const before = (await outRef.get()).data() || {};
            await outRef.set({seconds: Number(p.DialCallDuration) || 0,
              endedAt: new Date().toISOString(), counted: true},
            {merge: true});
            if (!before.counted) {
              await addUsage(fleetId, {direction: "out",
                seconds: Number(p.DialCallDuration) || 0});
            }
            return send("<Hangup/>");
          }
          if (step === "pickup") return send(await pickup(p, req));
          if (step === "test") return send("<Pause length=\"20\"/>");
          return res.status(404).send("Unknown step");
        } catch (error) {
          console.error("fleetVoice", step, error);
          return send(say("Sorry, something went wrong. Please call " +
            "again.") + "<Hangup/>");
        }
      });

  /**
   * A call to a TakeARoute number.
   * @param {Object} tw twilioConfig().
   * @param {Object} p Twilio params.
   * @param {Object} req Request (query: fleet, round).
   * @return {Promise<string>} TwiML.
   */
  async function incoming(tw, p, req) {
    const from = toE164(p.From) || String(p.From || "");
    const to = toE164(p.To) || String(p.To || "");
    const round = Math.max(1, Number(req.query.round) || 1);
    const found = req.query.fleet ?
      {id: String(req.query.fleet), data: (await db.collection("fleets")
          .doc(String(req.query.fleet)).get()).data() || {}} :
      await fleetForNumber(to);
    const line = found && found.data.phoneLine;

    // Someone on a live app trip ringing the app's number back.
    if (round === 1 && to === toE164(tw.from) && from) {
      const partner = await tripPartnerFor(from);
      if (partner) {
        return say("Connecting you to your trip.") +
          `<Dial callerId="${xml(tw.from)}" timeout="30">` +
          `${xml(partner)}</Dial>`;
      }
    }
    if (!found || !line || !line.number) {
      return say("Sorry, this number is not in use.") + "<Hangup/>";
    }
    const fleetId = found.id;

    // Our forwarding test coming back to us.
    if (round === 1 && line.forwardingTest && line.forwardingTest.callSid &&
        Date.now() - Date.parse(line.forwardingTest.at || 0) < 120000 &&
        (from === line.number || from === line.ownNumber)) {
      await db.collection("fleets").doc(fleetId).update({
        "phoneLine.forwarding": {status: "connected",
          at: new Date().toISOString(),
          callerIdShown: from === line.number},
        "phoneLine.forwardingTest": FieldValue.delete(),
      });
      return say("Your taxi number is connected to TakeARoute.") + "<Hangup/>";
    }

    const fleetName = found.data.name || "the taxi office";
    if (found.data.status === "suspended") {
      return say(`Sorry, ${fleetName} cannot take bookings at the ` +
        "moment.") + "<Hangup/>";
    }

    const ref = callRef(fleetId, p.CallSid);
    // Blocked callers hear a short message and the call ends: no ringing,
    // no booking bot.
    const blocked = round === 1 ?
      await blockedFor(fleetId, found.data, from) : null;
    if (blocked) {
      const now = new Date().toISOString();
      await ref.set({direction: "in", from, name: "", status: "blocked",
        blocked, startedAt: now, endedAt: now, rounds: 1}, {merge: true});
      return say(blocked === "withheld" ?
        `Sorry, ${fleetName} does not take calls from withheld numbers. ` +
        "Please call again with your number shown." :
        `Sorry, ${fleetName} can't take bookings from this number.`) +
        "<Hangup/>";
    }
    if (round === 1) {
      const card = from.startsWith("+") ? await db.collection("fleets")
          .doc(fleetId).collection("customers").doc(from).get() : null;
      const name = card && card.exists ? (card.data().name || "") : "";
      await ref.set({direction: "in", from, name, known: Boolean(name),
        status: "ringing", startedAt: new Date().toISOString(),
        rounds: 1}, {merge: true});
    } else {
      await ref.set({rounds: round}, {merge: true});
    }
    const snap = await ref.get();
    const call = snap.data() || {};

    // Only free operators ring: anyone already on a call is skipped, so the
    // next call goes to whoever is free.
    const operators = await freeOperators(fleetId);
    const greeting = round === 1 ? say(`Thank you for calling ${fleetName}.`) :
      "";
    if (!operators.length) {
      // Nobody can take it: the booking bot answers, if the fleet has it.
      if (botCanTake(found.data, call, req, from)) {
        return bot.start({fleetId, fleet: found.data, ref, from,
          reason: "busy"});
      }
      if (round >= MAX_ROUNDS) return missed(ref, fleetName);
      return greeting + say("All our operators are busy. Please hold.") +
        `<Play>${HOLD_MUSIC}</Play>` +
        `<Redirect method="POST">${xml(voiceUrl({step: "incoming",
          fleet: fleetId, round: round + 1}))}</Redirect>`;
    }
    const clients = operators.map((d) =>
      `<Client statusCallbackEvent="answered" statusCallbackMethod="POST" ` +
      `statusCallback="${xml(voiceUrl({step: "answered", fleet: fleetId,
        call: p.CallSid}))}">` +
      `<Identity>${xml(operatorId(d.id))}</Identity>` +
      `<Parameter name="callSid" value="${xml(p.CallSid)}"/>` +
      `<Parameter name="from" value="${xml(from)}"/>` +
      `<Parameter name="name" value="${xml(call.name || "")}"/>` +
      `<Parameter name="fleetId" value="${xml(fleetId)}"/>` +
      "</Client>").join("");
    return greeting + (round > 1 ? say("Putting you through.") : "") +
      `<Dial timeout="${RING_SECONDS}" answerOnBridge="true" ` +
      `action="${xml(voiceUrl({step: "after", fleet: fleetId,
        round}))}" method="POST">${clients}</Dial>`;
  }

  /**
   * An operator picked this caller from the call queue: ring only them.
   * If they don't pick up, the call carries on as before (afterDial).
   * @param {Object} p Twilio params.
   * @param {Object} req Request (query: fleet, uid).
   * @return {Promise<string>} TwiML.
   */
  async function pickup(p, req) {
    const fleetId = String(req.query.fleet || "");
    const uid = String(req.query.uid || "");
    const c = (await callRef(fleetId, p.CallSid).get()).data() || {};
    const round = Math.max(1, Number(c.rounds) || 1);
    return say("Putting you through.") +
      `<Dial timeout="${RING_SECONDS}" answerOnBridge="true" ` +
      `action="${xml(voiceUrl({step: "after", fleet: fleetId, round,
        nobot: "1"}))}" method="POST">` +
      `<Client statusCallbackEvent="answered" statusCallbackMethod="POST" ` +
      `statusCallback="${xml(voiceUrl({step: "answered", fleet: fleetId,
        call: p.CallSid}))}">` +
      `<Identity>${xml(operatorId(uid))}</Identity>` +
      `<Parameter name="callSid" value="${xml(p.CallSid)}"/>` +
      `<Parameter name="from" value="${xml(c.from || "")}"/>` +
      `<Parameter name="name" value="${xml(c.name || "")}"/>` +
      `<Parameter name="fleetId" value="${xml(fleetId)}"/>` +
      "<Parameter name=\"pickup\" value=\"1\"/>" +
      "</Client></Dial>";
  }

  /**
   * Whether the booking bot should take this call: switched on, not had a
   * go already, not sent back to the office by the bot, and the caller's
   * number known (bookings need it).
   * @param {Object} fleet Fleet data.
   * @param {Object} call phoneCalls data.
   * @param {Object} req Request (query.nobot).
   * @param {string} from Caller.
   * @return {boolean} Take it.
   */
  function botCanTake(fleet, call, req, from) {
    return bot.enabled(fleet) && !req.query.nobot && !call.bot &&
      !isWithheld(from);
  }

  /**
   * Logs a missed call and says goodbye.
   * @param {Object} ref phoneCalls doc.
   * @param {string} fleetName For the message.
   * @return {Promise<string>} TwiML.
   */
  async function missed(ref, fleetName) {
    await ref.set({status: "missed", endedAt: new Date().toISOString()},
        {merge: true});
    return say(`Sorry, nobody at ${fleetName} could take your call. ` +
      "We will call you back.") + "<Hangup/>";
  }

  /**
   * After ringing the operators: answered and done, or ring again.
   * @param {Object} p Twilio params.
   * @param {Object} req Request (query: fleet, round).
   * @return {Promise<string>} TwiML.
   */
  async function afterDial(p, req) {
    const fleetId = String(req.query.fleet || "");
    const round = Math.max(1, Number(req.query.round) || 1);
    const ref = callRef(fleetId, p.CallSid);
    if (p.DialCallStatus === "completed" || p.DialCallStatus === "answered") {
      await ref.set({status: "completed", endedAt: new Date().toISOString(),
        seconds: Number(p.DialCallDuration) || 0}, {merge: true});
      const c = (await ref.get()).data() || {};
      await markOnCall(c.answeredBy, null, p.CallSid);
      return "<Hangup/>";
    }
    const fleet = (await db.collection("fleets").doc(fleetId).get()).data() ||
      {};
    // Rung and nobody picked up: the booking bot takes it, if switched on.
    const call = (await ref.get()).data() || {};
    if (botCanTake(fleet, call, req, call.from)) {
      return bot.start({fleetId, fleet, ref, from: call.from,
        reason: "no_answer"});
    }
    if (round >= MAX_ROUNDS) return missed(ref, fleet.name || "the office");
    return say("Sorry to keep you waiting. Please hold.") +
      `<Play>${HOLD_MUSIC}</Play>` +
      `<Redirect method="POST">${xml(voiceUrl({step: "incoming",
        fleet: fleetId, round: round + 1}))}</Redirect>`;
  }

  /**
   * An operator picked up: note who.
   * @param {Object} p Twilio params (To = client:fm_uid).
   * @param {Object} req Request (query: fleet, call).
   * @return {Promise<void>}
   */
  async function answered(p, req) {
    const fleetId = String(req.query.fleet || "");
    const callSid = String(req.query.call || "");
    const who = String(p.To || p.Called || "").replace(/^client:/, "")
        .replace(/^fm_/, "");
    if (!fleetId || !callSid) return;
    const manager = who ? (await db.collection("fleetManagers").doc(who)
        .get()).data() : null;
    await callRef(fleetId, callSid).set({status: "answered",
      answeredBy: who || null,
      answeredByName: manager ? (manager.name || manager.email || "") : "",
      answeredAt: new Date().toISOString()}, {merge: true});
    if (manager) {
      await markOnCall(who, callSid);
      await db.collection("fleetManagers").doc(who).update({
        phoneLastCallAt: new Date().toISOString()}).catch(() => null);
    }
  }

  /**
   * The caller's call ended. Ringing that never got answered is missed.
   * @param {Object} p Twilio params.
   * @return {Promise<void>}
   */
  async function callEnded(p) {
    if (p.CallStatus !== "completed" && p.CallStatus !== "no-answer" &&
        p.CallStatus !== "busy" && p.CallStatus !== "failed" &&
        p.CallStatus !== "canceled") {
      return;
    }
    const to = toE164(p.To) || String(p.To || "");
    const found = await fleetForNumber(to);
    if (!found) return;
    const ref = callRef(found.id, p.CallSid);
    const snap = await ref.get();
    if (!snap.exists) return;
    const c = snap.data();
    const botEnd = bot.onCallEnded(c);
    if (botEnd.patch && c.status === "bot") await ref.update(botEnd.patch);
    if (!c.counted) {
      // seconds is what the call log shows; a call nobody took has none.
      const talked = !["ringing", "missed", "blocked"].includes(c.status);
      await ref.update(Object.assign({counted: true,
        callSeconds: Number(p.CallDuration) || 0},
      talked && !c.seconds ? {seconds: Number(p.CallDuration) || 0} : {}));
      await addUsage(found.id, {direction: "in",
        seconds: Number(p.CallDuration) || 0,
        missed: c.status === "ringing" || c.status === "missed" ||
          (c.status === "bot" && botEnd.missed),
        bot: Boolean(c.bot), botSeconds: botEnd.seconds});
    }
    if (c.status === "ringing") {
      await ref.update({status: "missed", endedAt: new Date().toISOString(),
        hungUpWaiting: true});
    } else if (c.status === "answered") {
      await ref.update({status: "completed",
        endedAt: new Date().toISOString(),
        seconds: Number(p.CallDuration) || 0});
    }
    if (c.answeredBy) await markOnCall(c.answeredBy, null, p.CallSid);
  }

  /**
   * An operator rings out from the dashboard: only the fleet's own
   * customers (a contact card) and drivers, shown as the fleet's number.
   * @param {Object} tw twilioConfig().
   * @param {Object} p Twilio params (From = client:fm_uid, To).
   * @return {Promise<string>} TwiML.
   */
  async function outgoing(tw, p) {
    const uid = String(p.From || p.Caller || "").replace(/^client:/, "")
        .replace(/^fm_/, "");
    const manager = uid ? (await db.collection("fleetManagers").doc(uid)
        .get()).data() : null;
    if (!manager || manager.isActive !== true || !manager.fleetId) {
      return say("Sorry, you can't call from here.") + "<Hangup/>";
    }
    const fleetSnap = await db.collection("fleets").doc(manager.fleetId).get();
    const fleet = fleetSnap.data() || {};
    const line = fleet.phoneLine || {};
    const to = toE164(p.To);
    if (!line.number || !to || !limits.ukCallable(to)) {
      return say("Sorry, only UK landlines and mobiles can be called " +
        "from here.") + "<Hangup/>";
    }
    if (await limits.overLimit(db, `call_out_${uid}`,
        CALLS_PER_OPERATOR_DAY)) {
      return say("Sorry, that's the most calls for today. Please call " +
        "from your own phone.") + "<Hangup/>";
    }
    const card = await fleetSnap.ref.collection("customers").doc(to).get();
    let allowed = card.exists;
    if (!allowed) {
      const drivers = await findDriversByPhone(to).catch(() => []);
      allowed = drivers.some((d) => d.data().fleetId === manager.fleetId);
    }
    // A new caller has no contact card yet, but can be rung back.
    if (!allowed && !isWithheld(to)) {
      const called = await fleetSnap.ref.collection("phoneCalls")
          .where("from", "==", to).limit(1).get();
      allowed = !called.empty;
    }
    if (!allowed) {
      return say("Only your own customers and drivers can be called from " +
        "here.") + "<Hangup/>";
    }
    await callRef(manager.fleetId, p.CallSid).set({direction: "out", to,
      name: card.exists ? (card.data().name || "") : "",
      by: uid, byName: manager.name || manager.email || "",
      status: "completed", startedAt: new Date().toISOString()});
    await markOnCall(uid, p.CallSid);
    return `<Dial callerId="${xml(line.number)}" timeout="30" ` +
      `action="${xml(voiceUrl({step: "outDone", fleet: manager.fleetId,
        uid}))}" method="POST">${xml(to)}</Dial>`;
  }

  /* ----------------------------- operators --------------------------- */

  /* A token for the browser phone. Rings only when the fleet has a line. */
  out.fleetPhoneToken = functions.runWith({secrets: TWILIO_SECRETS})
      .https.onCall(async (data, context) => {
        const me = await assertFleetManager(context, false);
        if (!me.fleet.phoneLine || !me.fleet.phoneLine.number) {
          throw new HttpsError("failed-precondition",
              "Phone bookings are not set up for your fleet yet.");
        }
        const tw = twilioConfig();
        const keys = await voiceKeys(tw);
        return {token: accessToken(tw, keys, operatorId(me.uid), 3600),
          identity: operatorId(me.uid), ttl: 3600};
      });

  /* The call queue: an operator takes a particular waiting caller. The
     caller's call is moved (Twilio REST) to ring only this operator, whose
     dashboard answers it at once. */
  out.takeFleetCall = functions.runWith({secrets: TWILIO_SECRETS})
      .https.onCall(async (data, context) => {
        const me = await assertFleetManager(context, false);
        const callSid = text(data && data.callSid, 64);
        const snap = callSid ? await callRef(me.fleetId, callSid).get() : null;
        const c = snap && snap.exists ? snap.data() : null;
        if (!c || c.direction !== "in") {
          throw new HttpsError("not-found", "That call has gone.");
        }
        if (c.status !== "ringing") {
          throw new HttpsError("failed-precondition", c.status === "answered" ?
            `${c.answeredByName || "Someone"} has already answered it.` :
            "That caller is no longer waiting.");
        }
        const mine = (await db.collection("fleetManagers").doc(me.uid).get())
            .data() || {};
        if (mine.phoneOnCall && !freeToRing(mine)) {
          throw new HttpsError("failed-precondition",
              "Finish your current call first.");
        }
        const tw = twilioConfig();
        try {
          await twilioApi(tw, "POST", `/Calls/${callSid}.json`, {
            Url: voiceUrl({step: "pickup", fleet: me.fleetId, uid: me.uid}),
            Method: "POST",
          });
        } catch (error) {
          throw new HttpsError("failed-precondition",
              "That caller has just hung up.");
        }
        await snap.ref.set({pickedBy: me.uid,
          pickedAt: new Date().toISOString()}, {merge: true});
        return {ok: true};
      });

  /* An operator says whether calls should ring for them. */
  out.setFleetPhoneAvailable = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const available = Boolean(data && data.available);
    await db.collection("fleetManagers").doc(me.uid).update({
      phoneAvailable: available,
      phoneAvailableAt: new Date().toISOString(),
      // Switching on or off starts clean (a closed browser can leave it).
      phoneOnCall: FieldValue.delete(),
    });
    return {ok: true, available};
  });

  /* The dashboard calls this every minute while the phone panel is open, so
     a closed browser stops being rung. */
  out.fleetPhoneHeartbeat = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    await db.collection("fleetManagers").doc(me.uid)
        .update({phoneSeenAt: new Date().toISOString()});
    return {ok: true};
  });

  /* The office's recent calls, newest first. */
  out.listFleetPhoneCalls = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const snap = await db.collection("fleets").doc(me.fleetId)
        .collection("phoneCalls").orderBy("startedAt", "desc").limit(100)
        .get();
    return {calls: snap.docs.map((d) => Object.assign({id: d.id}, d.data()))};
  });

  /* The owner saves their own taxi number and kind of line. */
  out.saveFleetPhoneSettings = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, true);
    const ownNumber = toE164(data && data.ownNumber);
    if (!ownNumber || !limits.ukCallable(ownNumber)) {
      throw new HttpsError("invalid-argument",
          "Enter your taxi number, for example 01527 123456.");
    }
    const lineType = ["mobile", "landline", "office"]
        .includes(data && data.lineType) ? data.lineType : "landline";
    const line = me.fleet.phoneLine || {};
    if (line.number && ownNumber === line.number) {
      throw new HttpsError("invalid-argument",
          "That is the TakeARoute number. Enter the number your customers " +
          "ring.");
    }
    const changed = line.ownNumber !== ownNumber;
    await db.collection("fleets").doc(me.fleetId).update(Object.assign({
      "phoneLine.ownNumber": ownNumber,
      "phoneLine.lineType": lineType,
    }, changed ? {"phoneLine.forwarding": FieldValue.delete()} : {}));
    return {ok: true, ownNumber, lineType};
  });

  /* We ring the fleet's own number from ours; if it is forwarded it comes
     straight back to us (fleetVoice step=incoming) and is marked
     connected. */
  out.testFleetForwarding = functions.runWith({secrets: TWILIO_SECRETS})
      .https.onCall(async (data, context) => {
        const me = await assertFleetManager(context, true);
        const line = me.fleet.phoneLine || {};
        if (!line.number) {
          throw new HttpsError("failed-precondition",
              "TakeARoute has not set up your phone line yet.");
        }
        if (!line.ownNumber) {
          throw new HttpsError("failed-precondition",
              "Save your taxi number first.");
        }
        if (!limits.ukCallable(line.ownNumber)) {
          throw new HttpsError("failed-precondition",
              "Your taxi number must be a UK landline or mobile.");
        }
        if (await limits.overLimit(db, `fwd_test_${me.fleetId}`,
            FORWARD_TESTS_PER_DAY)) {
          throw new HttpsError("resource-exhausted",
              "That's a lot of tests today. Try again tomorrow.");
        }
        const tw = twilioConfig();
        const call = await twilioApi(tw, "POST", "/Calls.json", {
          To: line.ownNumber, From: line.number,
          Url: voiceUrl({step: "test"}), Method: "POST", Timeout: "30",
          TimeLimit: "40",
        });
        await db.collection("fleets").doc(me.fleetId).update({
          "phoneLine.forwardingTest": {callSid: call.sid,
            at: new Date().toISOString()},
          "phoneLine.forwarding": FieldValue.delete(),
        });
        return {ok: true};
      });

  /* Staff block a caller: calls to the office get a short message and
     end, and the number can't book on the fleet's booking page. */
  out.blockFleetNumber = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const phone = toE164(data && data.phone);
    if (!phone || !/^\+\d{8,15}$/.test(phone)) {
      throw new HttpsError("invalid-argument",
          "Enter the number to block, for example 07700 900123.");
    }
    const line = me.fleet.phoneLine || {};
    if (phone === line.number || phone === line.ownNumber) {
      throw new HttpsError("invalid-argument",
          "That is your own taxi number.");
    }
    await blockedRef(me.fleetId, phone).set({phone,
      reason: text(data && data.reason, 120) || "",
      by: me.uid, byName: (me.manager && (me.manager.name ||
        me.manager.email)) || "",
      at: new Date().toISOString()});
    return {ok: true, phone};
  });

  out.unblockFleetNumber = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, false);
    const phone = toE164(data && data.phone);
    if (!phone) throw new HttpsError("invalid-argument", "Which number?");
    await blockedRef(me.fleetId, phone).delete();
    return {ok: true, phone};
  });

  /* The owner chooses whether calls from withheld numbers are refused. */
  out.setFleetBlockWithheld = functions.https.onCall(async (data, context) => {
    const me = await assertFleetManager(context, true);
    const on = Boolean(data && data.on);
    await db.collection("fleets").doc(me.fleetId).update({blockWithheld: on});
    return {ok: true, on};
  });

  /* ------------------------------- admins ---------------------------- */

  /* UK local numbers free to buy, by area code (e.g. 01527). */
  out.adminFleetPhoneSearch = functions.runWith({secrets: TWILIO_SECRETS})
      .https.onCall(async (data, context) => {
        await assertAdmin(context);
        const tw = twilioConfig();
        const area = String((data && data.areaCode) || "").replace(/\D/g, "")
            .replace(/^0/, "").slice(0, 6);
        const params = {PageSize: "20", VoiceEnabled: "true"};
        if (area) params.Contains = `+44${area}*`;
        const found = await twilioApi(tw, "GET",
            "/AvailablePhoneNumbers/GB/Local.json", params);
        return {numbers: (found.available_phone_numbers || []).map((n) => ({
          number: n.phone_number, friendly: n.friendly_name,
          locality: n.locality || n.region || "",
        }))};
      });

  /**
   * TakeARoute's approved UK local-business registration and the address
   * it was approved with. Twilio refuses a number bought with any other
   * address, and the account holds several (old ones included), so the
   * address comes from the registration's own business-address document,
   * never from the address list.
   * @param {Object} tw Twilio settings.
   * @return {Promise<{bundle: Object, address: Object}>} Bundle and address.
   */
  async function ukRegistration(tw) {
    const regs = `${NUMBERS_API}/v2/RegulatoryCompliance`;
    const bundles = await twilioApi(tw, "GET", `${regs}/Bundles`,
        {Status: "twilio-approved", IsoCountry: "GB", NumberType: "local",
          EndUserType: "business", PageSize: "5"});
    const bundle = (bundles.results || [])[0];
    const missing = () => new HttpsError("failed-precondition",
        "TakeARoute's UK number registration was not found in Twilio.");
    if (!bundle) throw missing();
    const items = await twilioApi(tw, "GET",
        `${regs}/Bundles/${bundle.sid}/ItemAssignments`, {PageSize: "20"});
    const docs = (items.results || []).map((i) => i.object_sid)
        .filter((sid) => /^RD/.test(sid || ""));
    for (const sid of docs) {
      const doc = await twilioApi(tw, "GET",
          `${regs}/SupportingDocuments/${sid}`);
      const ids = (doc.attributes && doc.attributes.address_sids) || [];
      if (ids[0]) return {bundle, address: {sid: ids[0]}};
    }
    throw missing();
  }

  /* Buys a number for a fleet with TakeARoute's approved UK registration
     and points it at the office phone. */
  out.adminFleetPhoneBuy = functions.runWith({secrets: TWILIO_SECRETS})
      .https.onCall(async (data, context) => {
        await assertAdmin(context);
        const fleetId = text(data && data.fleetId, 128);
        const number = toE164(data && data.number);
        const fleetRef = db.collection("fleets").doc(fleetId);
        const fleet = (await fleetRef.get()).data();
        if (!fleet) throw new HttpsError("not-found", "No such fleet.");
        if (!number) throw new HttpsError("invalid-argument", "Pick a number.");
        if (fleet.phoneLine && fleet.phoneLine.number) {
          throw new HttpsError("already-exists",
              "This fleet already has a line. Release it first.");
        }
        const tw = twilioConfig();
        const {bundle, address} = await ukRegistration(tw);
        const bought = await twilioApi(tw, "POST",
            "/IncomingPhoneNumbers.json", {
              PhoneNumber: number, BundleSid: bundle.sid,
              AddressSid: address.sid,
              FriendlyName: `${fleet.name || fleetId} (fleet office)`,
              VoiceUrl: voiceUrl({step: "incoming"}), VoiceMethod: "POST",
              StatusCallback: voiceUrl({step: "status"}),
              StatusCallbackMethod: "POST",
            });
        await fleetRef.update({phoneLine: {number: bought.phone_number,
          numberSid: bought.sid, shared: false,
          setUpAt: new Date().toISOString(),
          setUpBy: context.auth.token.email || "an admin"}});
        return {ok: true, number: bought.phone_number};
      });

  /* Lends the app's own calling number to one fleet. Callers on a live app
     trip still reach their trip. */
  out.adminFleetPhoneUseAppNumber = functions.runWith({secrets: TWILIO_SECRETS})
      .https.onCall(async (data, context) => {
        await assertAdmin(context);
        const fleetId = text(data && data.fleetId, 128);
        const fleetRef = db.collection("fleets").doc(fleetId);
        const fleet = (await fleetRef.get()).data();
        if (!fleet) throw new HttpsError("not-found", "No such fleet.");
        const tw = twilioConfig();
        const appNumber = toE164(tw.from);
        const other = await fleetForNumber(appNumber);
        if (other && other.id !== fleetId) {
          throw new HttpsError("already-exists",
              `${other.data.name || "Another fleet"} already uses the app's ` +
              "number.");
        }
        const list = await twilioApi(tw, "GET", "/IncomingPhoneNumbers.json",
            {PhoneNumber: appNumber});
        const record = (list.incoming_phone_numbers || [])[0];
        if (!record) {
          throw new HttpsError("not-found",
              "The app's number was not found in Twilio.");
        }
        await routeNumber(tw, record.sid);
        const line = fleet.phoneLine || {};
        await fleetRef.update({phoneLine: Object.assign({}, line, {
          number: appNumber, numberSid: record.sid, shared: true,
          setUpAt: new Date().toISOString(),
          setUpBy: context.auth.token.email || "an admin"})});
        return {ok: true, number: appNumber};
      });

  /**
   * Ends a fleet's line.
   * @param {Object} fleetRef The fleet.
   * @param {Object} line fleets/{id}.phoneLine.
   * @return {Promise<void>} Done.
   */
  async function releaseLine(fleetRef, line) {
    if (!line.shared && line.numberSid) {
      await twilioApi(twilioConfig(), "DELETE",
          `/IncomingPhoneNumbers/${line.numberSid}.json`);
    }
    await fleetRef.update({phoneLine: FieldValue.delete()});
  }

  /* Ends a fleet's line: a bought number goes back to Twilio (its monthly
     charge stops); the app's own number just stops ringing the fleet. */
  out.adminFleetPhoneRelease = functions.runWith({secrets: TWILIO_SECRETS})
      .https.onCall(async (data, context) => {
        await assertAdmin(context);
        const fleetId = text(data && data.fleetId, 128);
        const fleetRef = db.collection("fleets").doc(fleetId);
        const fleet = (await fleetRef.get()).data();
        const line = fleet && fleet.phoneLine;
        if (!line || !line.number) {
          throw new HttpsError("not-found", "This fleet has no line.");
        }
        await releaseLine(fleetRef, line);
        return {ok: true};
      });

  lineTools.release = releaseLine;

  return out;
};
