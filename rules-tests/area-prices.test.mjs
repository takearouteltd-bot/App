// Prices by area and by time of day (M&S, 24 Dec 2026): a fleet's prices for
// app bookings picked up in its area, TakeARoute's own night and holiday
// prices, and an admin's controls (functions/fleet.js "PRICES BY AREA",
// functions/fleetTariffs.js). The app (utils/areaPrices.js) must come to the
// same price as the server, so both are run here on the same trips. In-memory
// Firestore and a fake Google Routes, as fleet-prices.test.mjs (the "unit"
// suite).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const need = createRequire(new URL('../functions/fleet.js', import.meta.url));
const T = need('./fleetTariffs.js');
// The app's modules are plain JavaScript with bundler-style imports: joined
// here into one, in order.
const appSource = ['fareSoFar', 'bookLater', 'fares', 'areaPrices']
    .map((f) => readFileSync(new URL(`../utils/${f}.js`, import.meta.url), 'utf8').replace(/^import .*$/gm, ''));
const scoped = (src, names, given = '') => `const {${names}} = (() => {${given}${src.replace(/^export /gm, '')}\nreturn {${names}};})();`;
const APP = await import(`data:text/javascript,${encodeURIComponent([
  scoped(appSource[0], 'km'), scoped(appSource[1], 'ukParts'), scoped(appSource[2], 'priceTrip'),
  scoped(appSource[3], 'pricesFor'), 'export {priceTrip, pricesFor};'].join('\n'))}`);

const BEDWORTH = { latitude: 52.4791, longitude: -1.4690, address: 'Bedworth Station, Bedworth' };
const NUNEATON = { latitude: 52.5236, longitude: -1.4683, address: 'Nuneaton Station, Nuneaton' };
const LONDON = { latitude: 51.5072, longitude: -0.1276, address: 'London' };
const near = (a, b, d = 0.011) => assert.ok(Math.abs(a - b) <= d, `${a} is not ${b}`);
const CLASSES = ['normal', 'priority', 'urgent', 'xl', 'executive', 'wheelchair'];
const list = (first, per) => Object.assign({}, ...CLASSES.map((c) => ({ [`${c}FirstMile`]: first, [`${c}PerMile`]: per })));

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
        .filter((s) => wheres.every(([f, op, v]) => { const x = f.split('.').reduce((o, p) => o && o[p], s.data()); return op === 'in' ? v.includes(x) : op === '>' ? x > v : x === v; }));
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
const shared = {};
const fns = need('./fleet.js')({ functions: builder, admin: { auth: () => ({ getUserByPhoneNumber: async () => { throw new Error('none'); } }) }, db,
  sendPush: async () => {}, loadAppConfig: async () => ({ waiting: { freeMinutes: 5 }, cancellation: { noShowWaitMinutes: 5 }, dispatch: {} }),
  distanceKm: km, canServe: () => true, wantsJobType: () => true, hasExpiredDocument: () => false,
  toE164: (p) => (p ? `+44${String(p).replace(/\D/g, '').replace(/^(44|0)/, '')}` : null),
  toMillis: (t) => (t && t.toMillis ? t.toMillis() : t ? Number(new Date(t)) : null), addOneMonth: (d) => d,
  TWILIO_SECRETS: [], STRIPE_SECRETS: [], shared, privacy: {}, fleetBilling: {}, phoneOwners: {}, followOn: {}, bidJobs: {},
  membershipSuspended: () => false, positionStale: () => false, stripe: builder, twilioConfig: () => ({}), phoneFor: () => null, bridgeCall: async () => {} });

/* TakeARoute: 5.00 then mile 2 at 1.00, others 1.65. INSTAXI: 4.83 then 4.40;
   nights 6.13 then 5.00. */
const NATIONAL = { ...list(5, 1.65), normalMile2: 1, vatPercent: 0 };
const INSTAXI = { ownFares: true, fares: list(4.83, 4.4), nightFares: list(6.13, 5), holidayFares: {},
  tariffs: { night: { on: true, start: '00:00', end: '06:00' }, holiday: { on: false, bankHolidays: 'day' } } };
const AREA = { center: BEDWORTH, radiusKm: 8 };
store.set('config/app', { currency: 'GBP', fares: NATIONAL });
store.set('admins/adm', { isActive: true, role: 'super_admin', name: 'Admin' });
store.set('fleetManagers/owner', { isActive: true, fleetId: 'f1', role: 'owner', name: 'Irina' });
store.set('fleetManagers/desk', { isActive: true, fleetId: 'desk', role: 'owner', name: 'Desk' });
store.set('fleets/f1', { name: 'INSTAXI LTD', status: 'active' });
store.set('fleets/f2', { name: 'Coventry Cars', status: 'active' });
store.set('fleets/desk', { name: 'National', status: 'active', nationalDesk: true });
const admin = { auth: { uid: 'adm', token: { email: 'a@x.dev' } } };
const owner = { auth: { uid: 'owner' } };
const setPricing = (d) => fns.adminSetFleetPricing({ fleetId: 'f1', ...d }, admin);
const pricing = () => store.get('config/pricing');
const at = (iso) => ({ toMillis: () => Date.parse(iso) });
const NOON = '2027-01-12T12:00:00Z';
const NIGHT = '2027-01-12T02:00:00Z';
const TRIP_MILES = 3;
const national = (miles) => 5 + 1 + (miles - 2) * 1.65;

/** The price the app shows, and the ride fields it writes. */
const appBooking = (pickup, iso) => {
  const p = APP.pricesFor(store.get('config/app'), pricing() || null, pickup, Date.parse(iso));
  const t = APP.priceTrip(p.fares, 'RouteMini', TRIP_MILES / 0.621371, 10, 1, 0);
  return { total: t.beforeVat, ride: { rideType: 'RouteMini', pickupLocation: pickup, dropoffLocation: NUNEATON, stops: [],
    pickupAt: at(iso), fare: { tariff: p.tariff, priceArea: p.priceArea, total: t.beforeVat } } };
};
const agree = async (pickup, iso, expected, tariff, area) => {
  const app = appBooking(pickup, iso);
  const server = await shared.priceAppRide(app.ride);
  near(app.total, expected); near(server.fare.total, expected);
  assert.equal(app.ride.fare.tariff, tariff); assert.equal(server.raw.tariff, tariff);
  assert.equal(app.ride.fare.priceArea, area); assert.equal(server.raw.priceArea, area);
  return server;
};

test('no areas: every app booking is at TakeARoute\'s prices, night too', async () => {
  await agree(BEDWORTH, NOON, national(3), 'day', null);
  await agree(BEDWORTH, NIGHT, national(3), 'day', null);
});

test('only an admin sets an area or switches prices off', async () => {
  await assert.rejects(fns.adminSetFleetPricing({ fleetId: 'f1', area: AREA }, owner), /Admins only/);
  await assert.rejects(fns.adminSaveNationalPrices({}, owner), /Admins only/);
  await assert.rejects(setPricing({ area: { center: BEDWORTH, radiusKm: 500 } }), /radius/);
  await assert.rejects(setPricing({ area: { center: null, radiusKm: 5 } }), /centre/);
});

test('an area without own prices changes nothing; with them, app bookings picked up in it cost the fleet\'s prices', async () => {
  await setPricing({ area: AREA });
  assert.deepEqual(pricing().areas, []);
  await agree(BEDWORTH, NOON, national(3), 'day', null);
  await fns.saveFleetPrices(INSTAXI, owner);
  assert.equal(pricing().areas.length, 1);
  await agree(BEDWORTH, NOON, 4.83 + 2 * 4.4, 'day', 'f1');
  await agree(BEDWORTH, NIGHT, 6.13 + 2 * 5, 'night', 'f1');
  await agree(LONDON, NOON, national(3), 'day', null);
  assert.equal(pricing().areas[0].name, undefined, 'prices only: every signed-in user can read it');
});

test('an app from before this shows TakeARoute\'s Day prices, and is checked against them until the switch', async () => {
  const { ride } = appBooking(BEDWORTH, NIGHT);
  const old = { ...ride, fare: { total: national(3) } };
  near((await shared.priceAppRide(old)).fare.total, national(3));
  const cfg = store.get('config/app');
  // The existing switch for older mile prices is already 0 in live settings.
  store.set('config/app', { ...cfg, pricing: { oldAppPrices: 0 } });
  near((await shared.priceAppRide(old)).fare.total, national(3));
  store.set('config/app', { ...cfg, pricing: { oldAreaApps: 0 } });
  near((await shared.priceAppRide(old)).fare.total, 6.13 + 2 * 5);
  store.set('config/app', cfg);
});

test('an app that claims TakeARoute\'s prices inside the area is checked against the fleet\'s', async () => {
  const { ride } = appBooking(BEDWORTH, NOON);
  near((await shared.priceAppRide({ ...ride, fare: { ...ride.fare, priceArea: null, tariff: 'day' } })).fare.total, 4.83 + 2 * 4.4);
  near((await shared.priceAppRide({ ...ride, pickupAt: at(NIGHT), fare: { tariff: 'day' } })).fare.total, 6.13 + 2 * 5);
});

test('booked now, just after night prices start: the Day price seen a moment ago is accepted', async () => {
  const real = Date.now;
  try {
    const { ride } = appBooking(BEDWORTH, '2027-01-11T23:58:00Z');
    const now = { ...ride, pickupAt: undefined };
    assert.equal(ride.fare.tariff, 'day');
    Date.now = () => Date.parse('2027-01-12T00:03:00Z');
    near((await shared.priceAppRide(now)).fare.total, 4.83 + 2 * 4.4);
    Date.now = () => Date.parse('2027-01-12T00:30:00Z');
    near((await shared.priceAppRide(now)).fare.total, 6.13 + 2 * 5);
  } finally { Date.now = real; }
});

test('the national desk uses the area\'s prices; another fleet keeps TakeARoute\'s', async () => {
  const q = (uid) => fns.quoteFleetBooking({ pickup: BEDWORTH, dropoff: NUNEATON, pickupAt: NOON }, { auth: { uid } });
  near((await q('desk')).fares.RouteMini, 4.83 + 2 * 4.4);
  near((await q('owner')).fares.RouteMini, 4.83 + 2 * 4.4);
  store.set('fleetManagers/op2', { isActive: true, fleetId: 'f2', role: 'owner' });
  near((await q('op2')).fares.RouteMini, national(3));
});

test('a later change to the trip is priced from the list it was booked at', async () => {
  const raw = await shared.bookedPricing({ priceCheck: { tariff: 'night', priceArea: 'f1' } });
  near(shared.fareFor(raw, { distanceKm: 3 / 0.621371, durationMinutes: 0, stops: 0 }, 'RouteMini').total, 6.13 + 2 * 5);
  const before = await shared.bookedPricing({ priceCheck: { distanceKm: 4 } });
  near(shared.fareFor(before, { distanceKm: 3 / 0.621371, durationMinutes: 0, stops: 0 }, 'RouteMini').total, national(3));
});

test('no two areas overlap', async () => {
  await assert.rejects(fns.adminSetFleetPricing({ fleetId: 'f2', area: { center: NUNEATON, radiusKm: 5 } }, admin), /overlaps INSTAXI LTD/);
  await fns.adminSetFleetPricing({ fleetId: 'f2', area: { center: LONDON, radiusKm: 5 } }, admin);
  await setPricing({ area: { ...AREA, radiusKm: 9 } });
  assert.equal(store.get('fleets/f1').priceArea.radiusKm, 9, 'its own area can be redrawn');
});

test('an owner raising prices well above TakeARoute\'s is flagged to the admins, once per raise', async () => {
  const alerts = () => [...store.keys()].filter((k) => k.startsWith('paymentAlerts/fleet_prices_high'));
  assert.equal(alerts().length, 1);
  assert.match(store.get(alerts()[0]).title, /INSTAXI LTD/);
  assert.match(store.get(alerts()[0]).detail, /Night prices, normal, 20 miles: GBP 101\.13 against GBP 35\.70/);
  await fns.saveFleetPrices({ ...INSTAXI, fares: list(4.5, 4.4) }, owner);
  assert.equal(alerts().length, 1, 'not again when they go down');
  await fns.saveFleetPrices({ ...INSTAXI, nightFares: list(6.13, 7) }, owner);
  assert.equal(alerts().length, 2);
  await fns.saveFleetPrices(INSTAXI, owner);
});

test('switched off: TakeARoute\'s prices for phone and app, the fleet\'s kept; the owner cannot undo it', async () => {
  await fns.saveFleetPrices({ ...INSTAXI, waiting: { on: true, freeMinutes: 1, ratePerMinute: 1, maxCharge: 50 } }, owner);
  await setPricing({ pricesOff: true });
  await agree(BEDWORTH, NOON, national(3), 'day', null);
  const phone = await fns.quoteFleetBooking({ pickup: BEDWORTH, dropoff: NUNEATON, pickupAt: NOON }, owner);
  near(phone.fares.RouteMini, national(3));
  assert.equal(T.waitingFor(T.inUse(store.get('fleets/f1')), { freeMinutes: 5 }).freeMinutes, 5);
  assert.equal(store.get('fleets/f1').fares.normalPerMile, 4.4);
  await fns.saveFleetPrices({ ...INSTAXI, pricesOff: false }, owner);
  assert.equal(store.get('fleets/f1').pricesOff, true);
  await agree(BEDWORTH, NOON, national(3), 'day', null);
  await setPricing({ pricesOff: false });
  await agree(BEDWORTH, NOON, 4.83 + 2 * 4.4, 'day', 'f1');
});

test('TakeARoute\'s own night and holiday prices: app and phone, not where a fleet\'s apply', async () => {
  await assert.rejects(fns.adminSaveNationalPrices({ nightFares: { normalPerMile: 500 }, tariffs: { night: { on: true, start: '22:00', end: '06:00' } } }, admin), /Night, Normal/);
  await fns.adminSaveNationalPrices({ nightFares: { normalFirstMile: 7 }, holidayFares: { normalFirstMile: 9 },
    tariffs: { night: { on: true, start: '22:00', end: '06:00' }, holiday: { on: true, christmas: true, bankHolidays: 'holiday', dates: [] } } }, admin);
  assert.deepEqual(store.get('config/app').fares, NATIONAL, 'Day prices untouched');
  await agree(LONDON, NOON, national(3), 'day', null);
  await agree(LONDON, NIGHT, national(3) + 2, 'night', null);
  await agree(LONDON, '2026-12-25T12:00:00Z', national(3) + 4, 'holiday', null);
  await agree(LONDON, '2026-12-28T12:00:00Z', national(3) + 4, 'holiday', null);
  await agree(LONDON, '2027-07-01T21:30:00Z', national(3) + 2, 'night', null); // 22:30 in summer time
  await agree(BEDWORTH, '2026-12-25T12:00:00Z', 4.83 + 2 * 4.4, 'day', 'f1');
  const q = await fns.quoteFleetBooking({ pickup: BEDWORTH, dropoff: NUNEATON, pickupAt: NIGHT }, { auth: { uid: 'op2' } });
  near(q.fares.RouteMini, national(3) + 2); assert.equal(q.tariff, 'night');
});

test('app and server pick the same list and price all year round', async () => {
  await fns.saveFleetPrices({ ...INSTAXI, holidayFares: { normalFirstMile: 12 }, tariffs: { night: { on: true, start: '21:30', end: '05:15' }, holiday: { on: true, christmas: false, bankHolidays: 'night', dates: ['2027-06-10'] } } }, owner);
  const seen = new Set();
  for (let ms = Date.parse('2026-12-20T00:07:00Z'); ms < Date.parse('2027-12-31T00:00:00Z'); ms += 11.3 * 3600e3) {
    for (const p of [BEDWORTH, LONDON]) {
      const { ride, total } = appBooking(p, new Date(ms).toISOString());
      const s = await shared.priceAppRide({ ...ride, fare: { tariff: 'x' } });
      assert.equal(ride.fare.tariff, s.raw.tariff, new Date(ms).toISOString()); near(total, s.fare.total);
      seen.add(`${ride.fare.priceArea}:${ride.fare.tariff}`);
    }
  }
  assert.equal(seen.size, 6, [...seen].join());
});

test('reset: the fleet\'s prices are cleared, the record keeps them, the area stays', async () => {
  await setPricing({ reset: true });
  const f = store.get('fleets/f1');
  assert.equal(f.ownFares, false); assert.deepEqual(f.fares, {}); assert.equal(f.waiting.on, false);
  assert.equal(f.priceArea.radiusKm, 9);
  assert.deepEqual(pricing().areas, []);
  const kept = [...store.entries()].filter(([k]) => k.startsWith('fleets/f1/priceChanges/')).map(([, v]) => v)
      .find((r) => r.changes.some((c) => c.field === 'fares.normalPerMile' && c.from === 4.4 && c.to === null));
  assert.equal(kept.by.role, 'admin');
});

test('a paused or closed fleet\'s area is at TakeARoute\'s prices', () => {
  const f = { ...INSTAXI, priceArea: AREA, status: 'active' };
  assert.ok(T.publicArea('x', f));
  assert.equal(T.publicArea('x', { ...f, status: 'suspended' }), null);
  assert.equal(T.publicArea('x', { ...f, closedAt: 1 }), null);
  assert.equal(T.publicArea('x', null), null);
});
