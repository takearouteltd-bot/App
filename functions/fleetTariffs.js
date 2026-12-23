/* A FLEET'S PRICE LISTS BY TIME, ITS WAITING CHARGE AND ITS FIXED PRICES
   (INSTAXI and M&S, 23 Dec 2026: "I need the system to calculate the fare
   automatically based on mileage, time of day, vehicle type and approved
   holiday tariffs"; "fleet prices for phone bookings should move on their
   dashboard settings").

   Stored on fleets/{id}, saved only through saveFleetPrices (fleet.js),
   which checks every value with cleanPrices below and keeps a record of
   each change in fleets/{id}/priceChanges:
     ownFares      true: the fleet's own prices price its phone bookings
     fares         Day prices (as before): the price fields of config/app
                   fares, per class, plus minimumFare
     nightFares    the same fields, used at night (tariffs.night)
     holidayFares  the same fields, used on holidays (tariffs.holiday)
     tariffs       {night: {on, start "HH:MM", end "HH:MM"},
                    holiday: {on, christmas, bankHolidays, dates}}
                   christmas: Christmas Day and Boxing Day every year.
                   bankHolidays: which list England and Wales bank holidays
                   use: "holiday", "night" or "day" (gov.uk list).
                   dates: more holiday days, "YYYY-MM-DD", UK dates.
     waiting       {on, freeMinutes, ratePerMinute, maxCharge}: the
                   fleet's waiting charge on its phone jobs, saved on each
                   ride as waitingPolicy (the app and the server charge
                   from that, so no app update is needed)
     fixedRoutes   [{id, name, from, fromMiles, to, toMiles, bothWays,
                   prices: {normal: 49, xl: 70}}]: a fixed price between
                   two areas (an airport run), per class; a class with no
                   price is priced by the mile

   Night and holiday prices need the fleet's own prices (ownFares). A
   fixed price and the waiting charge work either way. Times are UK time.
   Plain functions with no Firebase, so they can be tested alone
   (rules-tests/fleet-tariffs.test.mjs). */

const CLASSES = ["normal", "priority", "urgent", "xl", "executive",
  "wheelchair"];
const PRICE_FIELD = new RegExp("^(" + CLASSES.join("|") + ")" +
  "(FirstMile|PerMile|PerStop|Mile([2-9]|10))$|^minimumFare$");
const LISTS = {day: "fares", night: "nightFares", holiday: "holidayFares"};
const MAX_ROUTES = 30;
const MAX_DATES = 60;

/* Highest price each field may have: a typing mistake (£500 a mile)
   cannot go live. */
const LIMITS = {FirstMile: 100, PerMile: 20, Mile: 20, PerStop: 50,
  minimumFare: 200};

/* England and Wales bank holidays to 2027, for when gov.uk cannot be
   reached and nothing was kept from before. */
const BANK_HOLIDAYS_FALLBACK = [
  "2026-12-25", "2026-12-28",
  "2027-01-01", "2027-03-26", "2027-03-29", "2027-05-03", "2027-05-31",
  "2027-08-30", "2027-12-27", "2027-12-28",
];

/**
 * The UK date and minute of the day of a moment.
 * @param {number} ms Milliseconds.
 * @return {{date: string, minutes: number}} "YYYY-MM-DD" and 0-1439.
 */
function ukParts(ms) {
  const parts = {};
  new Intl.DateTimeFormat("en-GB", {timeZone: "Europe/London",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit",
    minute: "2-digit", hourCycle: "h23"}).formatToParts(new Date(ms))
      .forEach((p) => {
        parts[p.type] = p.value;
      });
  return {date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute)};
}

/**
 * Minutes from midnight of "HH:MM", or null.
 * @param {*} v Text.
 * @return {?number} Minutes.
 */
function minutesOf(v) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(v || ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/**
 * Whether a minute of the day is in a window; one that ends before it
 * starts runs past midnight (22:00 to 06:00).
 * @param {number} m Minute of the day.
 * @param {string} start "HH:MM".
 * @param {string} end "HH:MM".
 * @return {boolean} Inside.
 */
function inWindow(m, start, end) {
  const s = minutesOf(start);
  const e = minutesOf(end);
  if (s === null || e === null || s === e) return false;
  return s < e ? m >= s && m < e : m >= s || m < e;
}

/**
 * Which price list applies at a moment: "day", "night" or "holiday".
 * @param {Object} fleet Fleet data.
 * @param {number} ms When the pickup is (now for a job sent now).
 * @param {?Set<string>} bankHolidays UK bank holiday dates.
 * @return {string} The list.
 */
function tariffAt(fleet, ms, bankHolidays) {
  if (!fleet || fleet.ownFares !== true) return "day";
  const t = fleet.tariffs || {};
  const night = t.night || {};
  const hol = t.holiday || {};
  const {date, minutes} = ukParts(Number.isFinite(ms) ? ms : Date.now());
  const nightNow = night.on === true &&
    inWindow(minutes, night.start, night.end);
  if (hol.on === true) {
    const md = date.slice(5);
    if (hol.christmas !== false && (md === "12-25" || md === "12-26")) {
      return "holiday";
    }
    if (Array.isArray(hol.dates) && hol.dates.includes(date)) {
      return "holiday";
    }
    if (bankHolidays && bankHolidays.has(date)) {
      if (hol.bankHolidays === "holiday") return "holiday";
      if (hol.bankHolidays === "night" && night.on === true) return "night";
    }
  }
  return nightNow ? "night" : "day";
}

/**
 * Whether a fleet's settings need the bank holiday list.
 * @param {Object} fleet Fleet data.
 * @return {boolean} Needed.
 */
function needsBankHolidays(fleet) {
  const hol = fleet && fleet.tariffs && fleet.tariffs.holiday;
  return Boolean(fleet && fleet.ownFares === true && hol && hol.on === true &&
    (hol.bankHolidays === "holiday" || hol.bankHolidays === "night"));
}

/**
 * The fleet's prices for a list: night and holiday prices fall back, field
 * by field, to the Day prices.
 * @param {Object} fleet Fleet data.
 * @param {string} list "day", "night" or "holiday".
 * @return {Object} Price fields.
 */
function listPrices(fleet, list) {
  const day = (fleet && fleet.fares) || {};
  if (list === "day") return day;
  const own = (fleet && fleet[LISTS[list]]) || {};
  return Object.assign({}, day, own);
}

/**
 * The waiting charge for a fleet's phone job.
 * @param {Object} fleet Fleet data.
 * @param {Object} base TakeARoute's (config waiting).
 * @return {Object} {freeMinutes, ratePerMinute, maxCharge}
 */
function waitingFor(fleet, base) {
  const w = fleet && fleet.waiting;
  if (!w || w.on !== true) return Object.assign({}, base);
  return {freeMinutes: Number(w.freeMinutes) || 0,
    ratePerMinute: Number(w.ratePerMinute) || 0,
    maxCharge: Number(w.maxCharge) || 0};
}

/**
 * Straight-line distance in miles.
 * @param {Object} a {latitude, longitude}.
 * @param {Object} b {latitude, longitude}.
 * @return {number} Miles, or Infinity.
 */
function milesBetween(a, b) {
  if (!a || !b) return Infinity;
  const r = (d) => d * Math.PI / 180;
  const dLat = r(b.latitude - a.latitude);
  const dLng = r(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.latitude)) *
    Math.cos(r(b.latitude)) * Math.sin(dLng / 2) ** 2;
  const km = 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
  return Number.isFinite(km) ? km / 1.609344 : Infinity;
}

/**
 * The fixed price for a trip, if one of the fleet's covers it: the pickup
 * in its "from" area and the drop-off in its "to" area (or the other way
 * round when it works both ways), for a class it has a price for. The
 * first match in the list wins.
 * @param {Object} fleet Fleet data.
 * @param {Object} pickup {latitude, longitude}.
 * @param {Object} dropoff {latitude, longitude}.
 * @param {string} cls Class key ("normal").
 * @return {?Object} {price, name, id}
 */
function fixedRouteFor(fleet, pickup, dropoff, cls) {
  const routes = Array.isArray(fleet && fleet.fixedRoutes) ?
    fleet.fixedRoutes : [];
  const near = (p, area, miles) => milesBetween(p, area) <= Number(miles);
  for (const r of routes) {
    const price = Number(r && r.prices && r.prices[cls]);
    if (!(price > 0) || !r.from || !r.to) continue;
    const there = near(pickup, r.from, r.fromMiles) &&
      near(dropoff, r.to, r.toMiles);
    const back = r.bothWays === true && near(pickup, r.to, r.toMiles) &&
      near(dropoff, r.from, r.fromMiles);
    if (there || back) return {price, name: r.name || "Fixed price", id: r.id};
  }
  return null;
}

/* -------------------------------------------------------- checking */

/**
 * A money amount from the form, or throws.
 * @param {*} v Value.
 * @param {number} max Highest allowed.
 * @param {string} what For the message.
 * @return {number} Rounded to the penny.
 */
function money(v, max, what) {
  const n = typeof v === "string" ? Number(v.trim()) : Number(v);
  if (v === "" || v === null || v === undefined || !Number.isFinite(n) ||
      n < 0 || n > max) {
    throw new Error(`${what}: enter an amount from 0 to ${max}.`);
  }
  return Math.round(n * 100) / 100;
}

/**
 * The limit for a price field.
 * @param {string} key Field.
 * @return {number} Highest allowed.
 */
function limitOf(key) {
  if (key === "minimumFare") return LIMITS.minimumFare;
  const m = /(FirstMile|PerMile|PerStop|Mile)\d*$/.exec(key);
  return LIMITS[m ? m[1] : "PerMile"];
}

const LABEL = {normal: "Normal", priority: "Priority", urgent: "Urgent",
  xl: "XL", executive: "Executive", wheelchair: "Wheelchair"};

/**
 * A field's name for a message: "Night, Normal, mile 3".
 * @param {string} list "Day", "Night" or "Holiday".
 * @param {string} key Field.
 * @return {string} Words.
 */
function fieldName(list, key) {
  if (key === "minimumFare") return `${list}, least a trip costs`;
  const m = /^([a-z]+)(FirstMile|PerMile|PerStop|Mile(\d+))$/.exec(key);
  if (!m) return `${list}, ${key}`;
  const what = m[2] === "FirstMile" ? "mile 1" : m[2] === "PerMile" ?
    "each mile after 10" : m[2] === "PerStop" ? "each stop" : `mile ${m[3]}`;
  return `${list}, ${LABEL[m[1]] || m[1]}, ${what}`;
}

/**
 * One price list, checked.
 * @param {*} raw Fields from the form.
 * @param {string} list For messages.
 * @param {boolean} full Every class's mile 1 and per-mile price needed.
 * @return {Object} Clean fields.
 */
function cleanList(raw, list, full) {
  const out = {};
  const src = raw && typeof raw === "object" ? raw : {};
  Object.keys(src).forEach((k) => {
    if (!PRICE_FIELD.test(k)) return;
    if (src[k] === "" || src[k] === null || src[k] === undefined) return;
    out[k] = money(src[k], limitOf(k), fieldName(list, k));
  });
  if (full) {
    CLASSES.forEach((c) => ["FirstMile", "PerMile"].forEach((s) => {
      if (!(`${c}${s}` in out)) {
        throw new Error(`${fieldName(list, c + s)}: enter a price.`);
      }
    }));
  }
  return out;
}

/**
 * A place from the form: {latitude, longitude, address}.
 * @param {*} p Raw.
 * @param {string} what For the message.
 * @return {Object} Clean place.
 */
function cleanPlace(p, what) {
  const lat = Number(p && p.latitude);
  const lng = Number(p && p.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 ||
      Math.abs(lng) > 180) {
    throw new Error(`${what}: choose a place from the suggestions.`);
  }
  return {latitude: lat, longitude: lng,
    address: String((p && p.address) || "").trim().slice(0, 300)};
}

/**
 * Everything the fleet's prices screen saves, checked. Throws an Error
 * whose message says what to fix.
 * @param {Object} d From the form.
 * @return {Object} The fields to store on the fleet.
 */
function cleanPrices(d) {
  const ownFares = d.ownFares === true;
  const t = d.tariffs || {};
  const night = t.night || {};
  const hol = t.holiday || {};
  const nightOn = ownFares && night.on === true;
  const holOn = ownFares && hol.on === true;
  if (nightOn) {
    if (minutesOf(night.start) === null || minutesOf(night.end) === null) {
      throw new Error("Night prices: choose when night starts and ends.");
    }
    if (night.start === night.end) {
      throw new Error("Night prices: the start and end must differ.");
    }
  }
  const dates = Array.isArray(hol.dates) ? hol.dates : [];
  if (dates.length > MAX_DATES) {
    throw new Error(`Holiday prices: up to ${MAX_DATES} extra days.`);
  }
  dates.forEach((x) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(x)) ||
        Number.isNaN(Date.parse(`${x}T00:00:00Z`))) {
      throw new Error(`Holiday prices: ${x} is not a date.`);
    }
  });
  const bank = ["holiday", "night", "day"].includes(hol.bankHolidays) ?
    hol.bankHolidays : "day";
  if (holOn && bank === "night" && !nightOn) {
    throw new Error("Bank holidays can use night prices only when night " +
      "prices are on.");
  }

  const w = d.waiting || {};
  const waiting = w.on === true ? {on: true,
    freeMinutes: Math.round(money(w.freeMinutes, 60,
        "Waiting, free minutes")),
    ratePerMinute: money(w.ratePerMinute, 5, "Waiting, price a minute"),
    maxCharge: money(w.maxCharge, 100, "Waiting, most it can cost")} :
    {on: false};

  const routes = Array.isArray(d.fixedRoutes) ? d.fixedRoutes : [];
  if (routes.length > MAX_ROUTES) {
    throw new Error(`Up to ${MAX_ROUTES} fixed prices.`);
  }
  const fixedRoutes = routes.map((r, i) => {
    const name = String((r && r.name) || "").trim().slice(0, 60);
    const label = name || `Fixed price ${i + 1}`;
    if (!name) throw new Error(`${label}: give it a name.`);
    const radius = (v, what) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0.1 || n > 20) {
        throw new Error(`${label}, ${what}: 0.1 to 20 miles.`);
      }
      return Math.round(n * 10) / 10;
    };
    const prices = {};
    CLASSES.forEach((c) => {
      const v = r.prices && r.prices[c];
      if (v === "" || v === null || v === undefined) return;
      const n = money(v, 2000, `${label}, ${LABEL[c]}`);
      if (n > 0) prices[c] = n;
    });
    if (!Object.keys(prices).length) {
      throw new Error(`${label}: enter a price for at least one car type.`);
    }
    return {
      id: String((r && r.id) || `r${i + 1}`).replace(/[^\w-]/g, "")
          .slice(0, 40) || `r${i + 1}`,
      name,
      from: cleanPlace(r.from, `${label}, from`),
      fromMiles: radius(r.fromMiles, "from area"),
      to: cleanPlace(r.to, `${label}, to`),
      toMiles: radius(r.toMiles, "to area"),
      bothWays: r.bothWays === true,
      prices,
    };
  });

  return {
    ownFares,
    fares: ownFares ? cleanList(d.fares, "Day", true) :
      cleanList(d.fares, "Day", false),
    nightFares: cleanList(d.nightFares, "Night", false),
    holidayFares: cleanList(d.holidayFares, "Holiday", false),
    tariffs: {
      night: {on: nightOn, start: minutesOf(night.start) === null ? "00:00" :
        night.start, end: minutesOf(night.end) === null ? "06:00" :
        night.end},
      holiday: {on: holOn, christmas: hol.christmas !== false,
        bankHolidays: bank, dates: [...new Set(dates.map(String))].sort()},
    },
    waiting,
    fixedRoutes,
  };
}

/**
 * What changed, for the record: one line per field that differs.
 * @param {Object} before Stored values.
 * @param {Object} after New values.
 * @return {Array<Object>} [{field, from, to}], at most 200.
 */
function priceChanges(before, after) {
  const flat = (o, pre, acc) => {
    if (o === null || o === undefined || typeof o !== "object" ||
        Array.isArray(o)) {
      acc[pre] = Array.isArray(o) ? JSON.stringify(o) : o === undefined ?
        null : o;
      return acc;
    }
    Object.keys(o).forEach((k) => flat(o[k], pre ? `${pre}.${k}` : k, acc));
    return acc;
  };
  const short = (v) => typeof v === "string" && v.length > 500 ?
    `${v.slice(0, 497)}...` : v;
  const a = flat(before || {}, "", {});
  const b = flat(after || {}, "", {});
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const same = (k) => JSON.stringify(a[k] === undefined ? null : a[k]) ===
    JSON.stringify(b[k] === undefined ? null : b[k]);
  return keys.filter((k) => !same(k))
      .slice(0, 200).map((k) => ({field: k,
        from: a[k] === undefined ? null : short(a[k]),
        to: b[k] === undefined ? null : short(b[k])}));
}

module.exports = {CLASSES, PRICE_FIELD, LISTS, BANK_HOLIDAYS_FALLBACK,
  ukParts, inWindow, tariffAt, needsBankHolidays, listPrices, waitingFor,
  milesBetween, fixedRouteFor, cleanPrices, priceChanges};
