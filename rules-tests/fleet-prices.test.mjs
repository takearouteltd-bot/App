// A fleet's own prices (functions/fleetTariffs.js, fleet.js saveFleetPrices,
// quoteFleetBooking, createFleetBooking, editFleetBooking): Day, Night and
// Holiday prices by pickup time, the fleet's waiting charge and fixed prices
// (INSTAXI, 23 Dec 2026). The rules alone, then the real functions on a small
// in-memory Firestore with a fake Google Routes (the "unit" suite).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const need = createRequire(new URL('../functions/fleet.js', import.meta.url));
const T = need('./fleetTariffs.js');

const BEDWORTH = { latitude: 52.4791, longitude: -1.4690, address: 'Bedworth Station, Bedworth' };
const NUNEATON = { latitude: 52.5236, longitude: -1.4683, address: 'Nuneaton Station, Nuneaton' };
const AIRPORT = { latitude: 52.4539, longitude: -1.7480, address: 'Birmingham Airport, Birmingham' };
const near = (a, b, d = 0.006) => assert.ok(Math.abs(a - b) <= d, `${a} is not ${b}`);

/** The moment a UK clock shows date and time. */
const ukAt = (date, hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  let ms = Date.parse(`${date}T${hhmm}:00Z`);
  for (let i = 0; i < 3; i++) {
    const p = T.ukParts(ms);
    const want = h * 60 + m;
    if (p.date === date && p.minutes === want) return ms;
    ms -= ((p.minutes - want + 1440) % 1440 > 720 ? (p.minutes - want) - 1440 : (p.minutes - want)) * 60000;
  }
  return ms;
};
/** "YYYY-MM-DD" n days from today, UK. */
const ukDay = (n) => T.ukParts(Date.now() + n * 86400000).date;

/* ------------------------------------------------------ the rules alone */
const CLASSES = ['normal', 'priority', 'urgent', 'xl', 'executive', 'wheelchair'];
const list = (first, per, min) => Object.assign({ minimumFare: min }, ...CLASSES.map((c) => ({ [`${c}FirstMile`]: first, [`${c}PerMile`]: per })));
// INSTAXI's 12:44 prices: the first half mile and half a mile more make mile 1.
const DAY = list(4.83, 2.15, 5);
const NIGHT = list(6.13, 2.75, 6);
const HOLIDAY = list(7.83, 3.25, 8);
const SETTINGS = {
  ownFares: true, fares: DAY, nightFares: NIGHT, holidayFares: HOLIDAY,
  tariffs: { night: { on: true, start: '00:00', end: '06:00' }, holiday: { on: true, christmas: true, bankHolidays: 'night', dates: ['2026-12-31'] } },
  waiting: { on: true, freeMinutes: 5, ratePerMinute: 0.3, maxCharge: 10 },
  fixedRoutes: [{ id: 'bhx', name: 'Bedworth to Birmingham Airport', from: BEDWORTH, fromMiles: 4, to: AIRPORT, toMiles: 1, bothWays: true, prices: { normal: 49 } }],
};

test('UK time, summer and winter', () => {
  assert.deepEqual(T.ukParts(Date.parse('2026-12-23T00:30:00Z')), { date: '2026-12-23', minutes: 30 });
  assert.deepEqual(T.ukParts(Date.parse('2026-06-30T23:30:00Z')), { date: '2026-07-01', minutes: 30 });
  assert.equal(T.inWindow(23 * 60, '22:00', '06:00'), true);
  assert.equal(T.inWindow(7 * 60, '22:00', '06:00'), false);
  assert.equal(T.inWindow(6 * 60, '00:00', '06:00'), false, 'ends at 06:00');
  assert.equal(T.inWindow(0, '00:00', '00:00'), false);
});

test('which prices: night hours, Christmas, the fleet\'s own days, bank holidays', () => {
  const f = SETTINGS;
  const bank = new Set(['2026-12-28']);
  assert.equal(T.tariffAt(f, ukAt('2026-12-23', '12:00'), bank), 'day');
  assert.equal(T.tariffAt(f, ukAt('2026-12-24', '01:00'), bank), 'night');
  assert.equal(T.tariffAt(f, ukAt('2026-12-24', '06:00'), bank), 'day');
  assert.equal(T.tariffAt(f, ukAt('2026-12-25', '12:00'), bank), 'holiday');
  assert.equal(T.tariffAt(f, ukAt('2026-12-26', '03:00'), bank), 'holiday', 'a holiday beats night');
  assert.equal(T.tariffAt(f, ukAt('2026-12-28', '12:00'), bank), 'night', 'bank holidays at night prices');
  assert.equal(T.tariffAt(f, ukAt('2026-12-31', '20:00'), bank), 'holiday', 'a day the fleet added');
  assert.equal(T.tariffAt({ ...f, ownFares: false }, ukAt('2026-12-25', '12:00'), bank), 'day', 'only with its own prices');
  const noXmas = { ...f, tariffs: { ...f.tariffs, holiday: { ...f.tariffs.holiday, christmas: false } } };
  assert.equal(T.tariffAt(noXmas, ukAt('2026-12-25', '12:00'), bank), 'day');
  assert.equal(T.needsBankHolidays(f), true);
  assert.equal(T.needsBankHolidays({ ...f, tariffs: { holiday: { on: true, bankHolidays: 'day' } } }), false);
});

test('night and holiday prices fall back to Day, field by field', () => {
  const f = { fares: { normalFirstMile: 4, normalPerMile: 2 }, nightFares: { normalPerMile: 3 } };
  assert.deepEqual(T.listPrices(f, 'night'), { normalFirstMile: 4, normalPerMile: 3 });
  assert.deepEqual(T.listPrices(f, 'day'), f.fares);
});

test('fixed prices: in the areas, either way when set, only for a car type with a price', () => {
  const f = SETTINGS;
  assert.deepEqual(T.fixedRouteFor(f, BEDWORTH, AIRPORT, 'normal'), { price: 49, name: 'Bedworth to Birmingham Airport', id: 'bhx' });
  assert.equal(T.fixedRouteFor(f, AIRPORT, NUNEATON, 'normal').price, 49, 'back the other way, Nuneaton in the 4 miles');
  assert.equal(T.fixedRouteFor(f, BEDWORTH, AIRPORT, 'xl'), null, 'no XL price: by the mile');
  assert.equal(T.fixedRouteFor(f, BEDWORTH, NUNEATON, 'normal'), null);
  const oneWay = { fixedRoutes: [{ ...f.fixedRoutes[0], bothWays: false }] };
  assert.equal(T.fixedRouteFor(oneWay, AIRPORT, BEDWORTH, 'normal'), null);
});

test('the waiting charge: the fleet\'s when on, else TakeARoute\'s', () => {
  assert.deepEqual(T.waitingFor(SETTINGS, { freeMinutes: 5, ratePerMinute: 0.25, maxCharge: 10 }), { freeMinutes: 5, ratePerMinute: 0.3, maxCharge: 10 });
  assert.deepEqual(T.waitingFor({ waiting: { on: false } }, { freeMinutes: 5, ratePerMinute: 0.25, maxCharge: 10 }), { freeMinutes: 5, ratePerMinute: 0.25, maxCharge: 10 });
});

test('saving: every value checked, and a message that says what to fix', () => {
  const ok = T.cleanPrices(SETTINGS);
  assert.equal(ok.fares.normalFirstMile, 4.83); assert.equal(ok.tariffs.night.start, '00:00');
  assert.equal(ok.fixedRoutes[0].prices.normal, 49);
  assert.throws(() => T.cleanPrices({ ...SETTINGS, fares: { ...DAY, normalPerMile: 500 } }), /Day, Normal, each mile after 10: enter an amount from 0 to 20/);
  assert.throws(() => T.cleanPrices({ ...SETTINGS, fares: { normalFirstMile: 4 } }), /Day, Normal, each mile after 10: enter a price/);
  assert.throws(() => T.cleanPrices({ ...SETTINGS, tariffs: { night: { on: true, start: '25:00', end: '06:00' } } }), /when night starts and ends/);
  assert.throws(() => T.cleanPrices({ ...SETTINGS, tariffs: { night: { on: false }, holiday: { on: true, bankHolidays: 'night' } } }), /only when night prices are on/);
  assert.throws(() => T.cleanPrices({ ...SETTINGS, waiting: { on: true, freeMinutes: 5, ratePerMinute: 30, maxCharge: 10 } }), /price a minute/);
  assert.throws(() => T.cleanPrices({ ...SETTINGS, fixedRoutes: [{ ...SETTINGS.fixedRoutes[0], prices: {} }] }), /at least one car type/);
  assert.throws(() => T.cleanPrices({ ...SETTINGS, fixedRoutes: [{ ...SETTINGS.fixedRoutes[0], to: {} }] }), /to: choose a place/);
  assert.throws(() => T.cleanPrices({ ...SETTINGS, fixedRoutes: [{ ...SETTINGS.fixedRoutes[0], from: null }] }), /from: choose a place/);
  const off = T.cleanPrices({ ownFares: false, fares: {} });
  assert.equal(off.ownFares, false); assert.equal(off.tariffs.night.on, false); assert.deepEqual(off.fixedRoutes, []);
});

test('the record of a change lists what changed', () => {
  const diff = T.priceChanges({ fares: { normalPerMile: 2 }, ownFares: false }, { fares: { normalPerMile: 2.15 }, ownFares: false });
  assert.deepEqual(diff, [{ field: 'fares.normalPerMile', from: 2, to: 2.15 }]);
});

/* ------------------------------------------------ in-memory Firestore */
const store = new Map();
const isDelete = (v) => v && v.constructor && v.constructor.name === 'DeleteTransform';
const put = (path, patch, merge) => {
  const cur = merge ? structuredCloneish(store.get(path) || {}) : {};
  for (const [k, v] of Object.entries(patch)) {
    const parts = merge === 'update' ? k.split('.') : [k];
    let o = cur;
    while (parts.length > 1) { const p = parts.shift(); o = o[p] = o[p] || {}; }
    if (isDelete(v)) delete o[parts[0]]; else o[parts[0]] = v;
  }
  store.set(path, cur);
};
const structuredCloneish = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v && v.constructor === Object ? structuredCloneish(v) : v]));
let ids = 0;
const snapOf = (path) => ({ id: path.split('/').pop(), exists: store.has(path), data: () => store.get(path), ref: docRef(path) });
const docRef = (path) => ({ path, id: path.split('/').pop(), get: async () => snapOf(path),
  set: async (d, o) => put(path, d, o && o.merge), update: async (d) => put(path, d, 'update'), create: async (d) => put(path, d), collection: (c) => colRef(`${path}/${c}`) });
const colRef = (path) => ({ doc: (id) => docRef(`${path}/${id || `auto${++ids}`}`), ...query(path, []) });
const query = (path, wheres) => ({ where: (f, op, v) => query(path, [...wheres, [f, op, v]]), orderBy: () => query(path, wheres), limit: () => query(path, wheres),
  get: async () => {
    const docs = [...store.keys()].filter((k) => k.startsWith(`${path}/`) && !k.slice(path.length + 1).includes('/')).map(snapOf)
        .filter((s) => wheres.every(([f, op, v]) => { const x = f.split('.').reduce((o, p) => o && o[p], s.data()); return op === 'in' ? v.includes(x) : x === v; }));
    return { docs, empty: !docs.length, size: docs.length };
  } });
const writer = { set: (r, d, o) => r.set(d, o), update: (r, d) => r.update(d), get: (r) => r.get() };
const db = { collection: colRef, batch: () => ({ ...writer, commit: async () => {} }), runTransaction: (fn) => fn(writer), getAll: async (...r) => r.map((x) => snapOf(x.path)) };

/* ------------------------------------------------------- the functions */
class HttpsError extends Error { constructor(code, message) { super(message); this.code = code; } }
// Callables are the plain handler; triggers and schedules are not run.
const builder = new Proxy(() => {}, { get: (_, k) => (k === 'onCall' ? (f) => f : k === 'HttpsError' ? HttpsError : builder), apply: () => builder });
const km = (a, b) => {
  const rad = (d) => d * Math.PI / 180;
  const h = Math.sin(rad(b.latitude - a.latitude) / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(rad(b.longitude - a.longitude) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
};
// Every road is 3 miles; gov.uk lists 28 Dec 2026 as a bank holiday.
let govAsked = 0;
globalThis.fetch = async (url, init) => {
  if (String(url).includes('gov.uk')) {
    govAsked++;
    return { ok: true, json: async () => ({ 'england-and-wales': { events: [{ date: '2026-12-25' }, { date: '2026-12-28' }] } }) };
  }
  const body = JSON.parse(init.body);
  return { ok: true, json: async () => ({ routes: [{ distanceMeters: 3 / 0.000621371 + 1000 * (body.intermediates || []).length, duration: '600s' }] }) };
};
const fns = need('./fleet.js')({ functions: builder, admin: { auth: () => ({ getUserByPhoneNumber: async () => { throw new Error('none'); } }) }, db,
  sendPush: async () => {}, loadAppConfig: async () => ({ waiting: { freeMinutes: 5 }, cancellation: { noShowWaitMinutes: 5 }, dispatch: {} }),
  distanceKm: km, canServe: () => true, wantsJobType: () => true, hasExpiredDocument: () => false,
  toE164: (p) => (p ? `+44${String(p).replace(/\D/g, '').replace(/^(44|0)/, '')}` : null),
  toMillis: (t) => (t && t.toMillis ? t.toMillis() : t ? Number(new Date(t)) : null), addOneMonth: (d) => d,
  TWILIO_SECRETS: [], STRIPE_SECRETS: [], shared: {}, privacy: {}, fleetBilling: {}, phoneOwners: {}, followOn: {}, bidJobs: {},
  membershipSuspended: () => false, positionStale: () => false, stripe: builder, twilioConfig: () => ({}), phoneFor: () => null, bridgeCall: async () => {} });


store.set('config/app', { currency: 'GBP', vatPercent: 0, fares: { normalFirstMile: 5, normalPerMile: 1.65, vatPercent: 0 } });
store.set('fleetManagers/owner', { isActive: true, fleetId: 'f1', role: 'owner', name: 'Irina' });
store.set('fleetManagers/op', { isActive: true, fleetId: 'f1', role: 'operator', name: 'Op' });
store.set('fleets/f1', { name: 'INSTAXI LTD', status: 'active' });
const owner = { auth: { uid: 'owner' } };
const op = { auth: { uid: 'op' } };
const quote = (d) => fns.quoteFleetBooking({ pickup: BEDWORTH, dropoff: NUNEATON, ...d }, op);
const book = (d) => fns.createFleetBooking({ customer: { phone: '07700900123', name: 'Ann' }, pickup: BEDWORTH, dropoff: NUNEATON, rideType: 'RouteMini', dispatchMode: 'office', ...d }, op);
const ride = (id) => store.get(`rides/${id}`);
// 3 miles: mile 1, then two more.
const DAY3 = 4.83 + 2 * 2.15;
const NIGHT3 = 6.13 + 2 * 2.75;
const HOLIDAY3 = 7.83 + 2 * 3.25;

test('only the owner saves prices; each save is recorded', async () => {
  await assert.rejects(fns.saveFleetPrices(SETTINGS, op), /owner/i);
  await assert.rejects(fns.saveFleetPrices({ ...SETTINGS, fleetId: 'f1' }, owner), /Admins only|admin/i, 'a fleet owner cannot save as an admin');
  await assert.rejects(fns.saveFleetPrices({ ...SETTINGS, fares: { ...DAY, normalFirstMile: 900 } }, owner), /enter an amount from 0 to 100/);
  const r = await fns.saveFleetPrices(SETTINGS, owner);
  assert.equal(r.saved, true);
  const f = store.get('fleets/f1');
  assert.equal(f.ownFares, true); assert.equal(f.fares.normalPerMile, 2.15); assert.equal(f.nightFares.normalPerMile, 2.75);
  const records = [...store.keys()].filter((k) => k.startsWith('fleets/f1/priceChanges/'));
  assert.equal(records.length, 1);
  const rec = store.get(records[0]);
  assert.equal(rec.by.role, 'owner'); assert.equal(rec.by.name, 'Irina');
  assert.ok(rec.changes.some((c) => c.field === 'fares.normalPerMile' && c.to === 2.15));
  assert.equal((await fns.saveFleetPrices(SETTINGS, owner)).saved, false, 'nothing changed: no record');
});

test('the quote uses the prices for the pickup time', async () => {
  near((await quote({ pickupAt: new Date(ukAt('2026-12-23', '12:00')).toISOString() })).fares.RouteMini, DAY3);
  const night = await quote({ pickupAt: new Date(ukAt('2026-12-24', '01:00')).toISOString() });
  near(night.fares.RouteMini, NIGHT3); assert.equal(night.tariff, 'night');
  const xmas = await quote({ pickupAt: new Date(ukAt('2026-12-25', '12:00')).toISOString() });
  near(xmas.fares.RouteMini, HOLIDAY3); assert.equal(xmas.tariff, 'holiday');
  const bank = await quote({ pickupAt: new Date(ukAt('2026-12-28', '12:00')).toISOString() });
  near(bank.fares.RouteMini, NIGHT3, 0.006); assert.equal(bank.tariff, 'night', 'gov.uk: 28 Dec is a bank holiday');
  assert.ok(govAsked >= 1);
  assert.equal(store.get('config/bankHolidays').dates.length, 2, 'kept for next time');
});

test('the least a trip costs, per list', async () => {
  // One mile at night: 6.13, below the night minimum of 6? No: above it. A
  // night list with a higher minimum shows it.
  store.set('fleets/f1', { ...store.get('fleets/f1'), nightFares: { ...NIGHT, minimumFare: 20 } });
  near((await quote({ pickupAt: new Date(ukAt('2026-12-24', '01:00')).toISOString() })).fares.RouteMini, 20);
  store.set('fleets/f1', { ...store.get('fleets/f1'), nightFares: NIGHT });
});

test('a fixed price for the airport, by the mile for an XL, and with a stop', async () => {
  const q = await quote({ dropoff: AIRPORT, pickupAt: new Date(ukAt('2026-12-23', '12:00')).toISOString() });
  assert.equal(q.fares.RouteMini, 49); assert.equal(q.fixed.RouteMini, 'Bedworth to Birmingham Airport');
  assert.equal(q.fixed.RouteXL, undefined); near(q.fares.RouteXL, DAY3);
  const via = await quote({ dropoff: AIRPORT, stops: [NUNEATON] });
  assert.notEqual(via.fares.RouteMini, 49, 'a stop: by the mile');
});

test('booked: the fleet\'s waiting charge and the price list are on the ride', async () => {
  // An ordinary day soon: not a holiday or bank holiday (gov.uk above).
  const bank = new Set(['2026-12-25', '2026-12-28']);
  let day = ukDay(2);
  for (let n = 2; T.tariffAt(SETTINGS, ukAt(day, '12:00'), bank) !== 'day' || T.tariffAt(SETTINGS, ukAt(day, '01:30'), bank) !== 'night'; n++) day = ukDay(n + 1);
  const b = await book({ pickupAt: new Date(ukAt(day, '01:30')).toISOString() });
  const r = ride(b.rideId);
  near(r.fare.total, NIGHT3); assert.equal(r.fare.tariff, 'night');
  assert.deepEqual(r.waitingPolicy, { freeMinutes: 5, ratePerMinute: 0.3, maxCharge: 10 });
  // Moved to midday: Day prices.
  await fns.editFleetBooking({ rideId: b.rideId, pickupAt: new Date(ukAt(day, '12:00')).toISOString() }, op);
  near(ride(b.rideId).fare.total, DAY3); assert.equal(ride(b.rideId).fare.tariff, 'day');
  // An agreed price stays when the time moves.
  const a = await book({ pickupAt: new Date(ukAt(day, '12:00')).toISOString(), agreedPrice: 30 });
  await fns.editFleetBooking({ rideId: a.rideId, pickupAt: new Date(ukAt(day, '02:00')).toISOString() }, op);
  assert.equal(ride(a.rideId).fare.total, 30);
  // The airport, booked: at its fixed price.
  const air = await book({ dropoff: AIRPORT, pickupAt: new Date(ukAt(day, '12:00')).toISOString() });
  assert.equal(ride(air.rideId).fare.total, 49); assert.equal(ride(air.rideId).fare.fixedRoute, 'Bedworth to Birmingham Airport');
});

test('fleets without their own prices are priced as before', async () => {
  store.set('fleets/f2', { name: 'Other', status: 'active' });
  store.set('fleetManagers/op2', { isActive: true, fleetId: 'f2', role: 'owner' });
  const q = await fns.quoteFleetBooking({ pickup: BEDWORTH, dropoff: AIRPORT, pickupAt: new Date(ukAt('2026-12-25', '12:00')).toISOString() }, { auth: { uid: 'op2' } });
  near(q.fares.RouteMini, 5 + 2 * 1.65); assert.equal(q.tariff, 'day'); assert.deepEqual(q.fixed, {});
});
