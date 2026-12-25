// utils/areaPrices.js
// Which prices a booking is at: those of the fleet whose area the pickup is
// in, else TakeARoute's; and its Day, Night or Holiday list, by the pickup
// time in the UK (M&S, 24 Dec 2026).
//
// TakeARoute's prices are in config/app (fares, nightFares, holidayFares,
// tariffs). The areas, with their prices, and the bank holidays are in
// config/pricing, which only the server writes. The server works the same
// thing out for every booking (functions/fleet.js appPricing, functions/
// fleetTariffs.js tariffAt, listPrices, areaFor): change them together.
// rules-tests/area-prices.test.mjs holds the two to the same answers.
import { km } from './fareSoFar';
import { ukParts } from './bookLater';

const FIELD = /^(normal|priority|urgent|xl|executive|wheelchair)(FirstMile|PerMile|PerStop|Mile([2-9]|10))$|^minimumFare$/;
const LIST = { night: 'nightFares', holiday: 'holidayFares' };

const pad = (n) => String(n).padStart(2, '0');

function minutesOf(text) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(text || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

// A window that ends before it starts runs past midnight.
function inWindow(minute, start, end) {
  const s = minutesOf(start);
  const e = minutesOf(end);
  if (s === null || e === null || s === e) return false;
  return s < e ? minute >= s && minute < e : minute >= s || minute < e;
}

/** "day", "night" or "holiday" for a pickup at this moment. */
export function tariffAt(tariffs, atMs, bankHolidays) {
  const night = tariffs?.night || {};
  const hol = tariffs?.holiday || {};
  const p = ukParts(atMs);
  const date = `${p.year}-${pad(p.month + 1)}-${pad(p.day)}`;
  if (hol.on === true) {
    const monthDay = date.slice(5);
    if (hol.christmas !== false && (monthDay === '12-25' || monthDay === '12-26')) return 'holiday';
    if (Array.isArray(hol.dates) && hol.dates.includes(date)) return 'holiday';
    if (Array.isArray(bankHolidays) && bankHolidays.includes(date)) {
      if (hol.bankHolidays === 'holiday') return 'holiday';
      if (hol.bankHolidays === 'night' && night.on === true) return 'night';
    }
  }
  return night.on === true && inWindow(p.hour * 60 + p.minute, night.start, night.end) ? 'night' : 'day';
}

/** The area a pickup is in, or null. */
export function areaFor(areas, pickup) {
  return (Array.isArray(areas) ? areas : [])
    .find((a) => a?.center && km(pickup, a.center) <= Number(a.radiusKm)) || null;
}

function priceFields(list) {
  const out = {};
  Object.keys(list || {}).forEach((k) => {
    const v = list[k];
    if (FIELD.test(k) && v !== null && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0) out[k] = Number(v);
  });
  return out;
}

/**
 * The prices for a booking.
 * @param {Object} config appConfig (TakeARoute's prices)
 * @param {Object|null} pricing config/pricing: { areas, bankHolidays }
 * @param {Object} pickup { latitude, longitude }
 * @param {number} atMs pickup time
 * @return {{fares: Object, tariff: string, priceArea: string|null}} fares for
 *   priceTrip; tariff and priceArea go on the ride's fare, always, which
 *   tells the server this build knows about them.
 */
export function pricesFor(config, pricing, pickup, atMs) {
  const area = areaFor(pricing?.areas, pickup);
  const tariff = tariffAt((area || config).tariffs, atMs, pricing?.bankHolidays);
  const fares = { ...config.fares };
  if (area) {
    // A blank mile costs the area's own per-mile price, never TakeARoute's
    // price for that mile.
    Object.keys(fares).forEach((k) => {
      if (/Mile([2-9]|10)$/.test(k)) fares[k] = null;
    });
    Object.assign(fares, priceFields(area.fares));
  }
  // Night and holiday prices left blank are the Day prices.
  if (tariff !== 'day') Object.assign(fares, priceFields((area || config)[LIST[tariff]]));
  return { fares, tariff, priceArea: area ? area.id : null };
}
