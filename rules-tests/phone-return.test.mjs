// Return trips booked on the phone (functions/fleet.js quoteFleetBooking,
// createFleetBooking, editFleetBooking): the office gives where they are
// going as the drop-off, the ride ends back at the pickup. Runs the real
// functions on a small in-memory Firestore with a fake Google Routes, so it
// needs no emulator (the "unit" suite). national-desk.mjs does one end to end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const need = createRequire(new URL('../functions/fleet.js', import.meta.url));
const { asPhone, endAddress, returnWaiting } = need('./returnTrip.js');
const { FIELDS } = need('./privacy.js');

const HOME = { latitude: 52.30, longitude: -1.94, address: 'Unicorn Hill, Redditch' };
const VIA = { latitude: 52.38, longitude: -1.84, address: 'Hockley Heath, Solihull' };
const AIRPORT = { latitude: 52.4539, longitude: -1.7480, address: 'Birmingham Airport, Birmingham' };
const key = (p) => `${p.latitude},${p.longitude}`;
const near = (a, b, d = 0.011) => assert.ok(Math.abs(a - b) <= d, `${a} is not ${b}`);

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
  set: async (d, o) => put(path, d, o && o.merge), update: async (d) => put(path, d, 'update'), collection: (c) => colRef(`${path}/${c}`) });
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
// Every road is 17.7 miles, M&S's Redditch to the airport; a stop adds 1 km.
const asked = [];
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  const at = (w) => w.location.latLng;
  asked.push({ from: key(at(body.origin)), to: key(at(body.destination)), via: (body.intermediates || []).length });
  return { ok: true, json: async () => ({ routes: [{ distanceMeters: 17.7 / 0.000621371 + 1000 * (body.intermediates || []).length, duration: '1800s' }] }) };
};
const fns = need('./fleet.js')({ functions: builder, admin: { auth: () => ({ getUserByPhoneNumber: async () => { throw new Error('none'); } }) }, db,
  sendPush: async () => {}, loadAppConfig: async () => ({ waiting: { freeMinutes: 5 }, cancellation: { noShowWaitMinutes: 5 }, dispatch: {} }),
  distanceKm: km, canServe: () => true, wantsJobType: () => true, hasExpiredDocument: () => false,
  toE164: (p) => (p ? `+44${String(p).replace(/\D/g, '').replace(/^(44|0)/, '')}` : null),
  toMillis: (t) => (t && t.toMillis ? t.toMillis() : t ? Number(new Date(t)) : null), addOneMonth: (d) => d,
  TWILIO_SECRETS: [], STRIPE_SECRETS: [], shared: {}, privacy: {}, fleetBilling: {}, phoneOwners: {}, followOn: {}, bidJobs: {},
  membershipSuspended: () => false, positionStale: () => false, stripe: builder, twilioConfig: () => ({}), phoneFor: () => null, bridgeCall: async () => {} });

const FARES = { normalFirstMile: 5, normalPerMile: 1.65, normalPerStop: 2, minimumFare: 0, ratePerMinute: 0, vatPercent: 0,
  normalMile2: 1, normalMile3: 1, normalMile4: 1, normalMile5: 1.5, normalMile6: 1.5, normalMile7: 1.4, normalMile8: 1.4, normalMile9: 1.4, normalMile10: 1.4 };
const config = (enabled) => store.set('config/app', { currency: 'GBP', fares: FARES, returnTrips: { enabled } });
store.set('fleetManagers/op', { isActive: true, fleetId: 'f1', role: 'owner', name: 'Op' });
store.set('fleets/f1', { name: 'City Cars', status: 'active' });
const as = { auth: { uid: 'op' } };
const quote = (d) => fns.quoteFleetBooking({ pickup: HOME, dropoff: AIRPORT, ...d }, as);
const book = (d) => fns.createFleetBooking({ customer: { phone: '07700900123', name: 'Ann' }, pickup: HOME, dropoff: AIRPORT, rideType: 'RouteMini', dispatchMode: 'office', ...d }, as);
const edit = (rideId, d) => fns.editFleetBooking({ rideId, ...d }, as);
const ride = (id) => store.get(`rides/${id}`);

/* --------------------------------------------------------------- tests */
test('the ride ends at the pickup, and lists say where it turns round', () => {
  assert.deepEqual(asPhone(false, HOME, [VIA], AIRPORT), { returnTrip: false, stops: [VIA], dropoff: AIRPORT });
  assert.deepEqual(asPhone(true, HOME, [VIA], AIRPORT), { returnTrip: true, stops: [VIA, AIRPORT], dropoff: HOME });
  assert.equal(endAddress({ returnTrip: true, stops: [VIA, AIRPORT], dropoffLocation: HOME }), 'Birmingham Airport, Birmingham, then back');
  assert.equal(endAddress({ stops: [VIA], dropoffLocation: AIRPORT }), AIRPORT.address);
  assert.equal(endAddress(null), '');
});

test('drivers are told the offer is a return trip', () => {
  assert.ok(FIELDS.OFFER_FIELDS.includes('returnTrip'));
});

test("the quote: one way as before, and there and back at M&S's prices", async () => {
  config(1);
  const one = await quote({});
  assert.equal(one.backs, undefined);
  const both = await quote({ returnTrip: true });
  // The way there with its stop charge, and half the one way price back.
  near(both.fares.RouteMini, one.fares.RouteMini * 1.5 + 2, 0.02);
  near(both.backs.RouteMini, one.fares.RouteMini / 2, 0.02);
  near(both.distanceKm, one.distanceKm * 2, 0.02);
  assert.equal(both.durationMinutes, 60);
  assert.deepEqual(asked.slice(-2).map((a) => `${a.from}>${a.to}`).sort(), [`${key(HOME)}>${key(AIRPORT)}`, `${key(AIRPORT)}>${key(HOME)}`].sort());
});

test('booked: stored as the app stores one, with the waiting terms, at the quoted price', async () => {
  config(1);
  const q = await quote({ stops: [VIA], returnTrip: true });
  const b = await book({ stops: [VIA], returnTrip: true });
  const r = ride(b.rideId);
  assert.equal(b.fare, q.fares.RouteMini);
  assert.equal(r.returnTrip, true); assert.equal(r.source, 'phone');
  assert.deepEqual(r.stops, [VIA, AIRPORT]); assert.deepEqual(r.dropoffLocation, HOME);
  assert.equal(r.fare.stopCharge, 4, 'the stop on the way and the turn');
  // The way back's part: half of a plain way home over the whole price.
  const home = (await quote({})).fares.RouteMini / 2;
  near(r.fare.returnFare, home); near(r.fare.returnShare, home / b.fare, 0.0005);
  console.log('   ', b.fare, r.fare.returnFare, r.fare.returnShare);
  assert.equal(r.returnWaitingPolicy.freeMinutes, 5); assert.equal(r.returnWaitingPolicy.maxCharge, 10);
  // 20 minutes at the airport, as for an app trip.
  near(returnWaiting({ ...r, returnArrivedAt: 0 + 1, returnLeftAt: 20 * 60000 + 1 }), 3.75);
  // The customer's card remembers going to the airport, not home to home, and
  // keeps no A to B price from it.
  const card = store.get('fleets/f1/customers/+447700900123');
  assert.equal(card.journeys[0].to.address, AIRPORT.address); assert.equal(card.journeys[0].prices, undefined);
  assert.equal(card.addresses.length, 3);
});

test('an agreed price covers there and back; ended early it is still split between the two', async () => {
  config(1);
  const b = await book({ returnTrip: true, agreedPrice: 45 });
  const r = ride(b.rideId);
  assert.equal(r.fare.total, 45); assert.equal(r.fare.agreedPrice, true); assert.ok(r.fare.returnShare > 0.3);
});

test('refused while switched off, or when both ends are the same place', async () => {
  config(0);
  await assert.rejects(book({ returnTrip: true }), /switched off/);
  assert.ok((await book({})).rideId, 'one way still books');
  config(1);
  await assert.rejects(book({ dropoff: HOME, returnTrip: true }), /the place they are going to/);
});

test('one way is exactly as before: no return fields on the ride', async () => {
  config(1);
  const b = await book({ stops: [VIA] });
  const r = ride(b.rideId);
  assert.equal('returnTrip' in r, false); assert.equal('returnWaitingPolicy' in r, false);
  assert.deepEqual(r.stops, [VIA]); assert.deepEqual(r.dropoffLocation, AIRPORT); assert.equal(r.fare.returnFare, undefined);
});

test('changed: to a return trip, a different place, and back to one way', async () => {
  config(1);
  const b = await book({ pickupAt: new Date(Date.now() + 5 * 3600e3).toISOString() });
  const oneWay = ride(b.rideId).fare.total;
  const form = { pickup: HOME, dropoff: AIRPORT, stops: [] };
  await edit(b.rideId, { ...form, returnTrip: true });
  let r = ride(b.rideId);
  assert.equal(r.returnTrip, true); assert.deepEqual(r.stops, [AIRPORT]); assert.deepEqual(r.dropoffLocation, HOME);
  near(r.fare.total, oneWay * 1.5 + 2, 0.02); assert.ok(r.returnWaitingPolicy);
  // Switched off since: one already booked can still be changed.
  config(0);
  await edit(b.rideId, { notes: 'Two bags' });
  r = ride(b.rideId);
  assert.equal(r.returnTrip, true); assert.equal(r.notes, 'Two bags'); near(r.fare.total, oneWay * 1.5 + 2, 0.02);
  await edit(b.rideId, { ...form, dropoff: VIA, returnTrip: true });
  r = ride(b.rideId);
  assert.deepEqual(r.stops, [VIA]); assert.deepEqual(r.dropoffLocation, HOME);
  await edit(b.rideId, { ...form, returnTrip: false });
  r = ride(b.rideId);
  assert.equal('returnTrip' in r, false); assert.equal('returnWaitingPolicy' in r, false);
  assert.deepEqual(r.stops, []); assert.deepEqual(r.dropoffLocation, AIRPORT); near(r.fare.total, oneWay);
  await assert.rejects(edit(b.rideId, { ...form, returnTrip: true }), /switched off/);
});
