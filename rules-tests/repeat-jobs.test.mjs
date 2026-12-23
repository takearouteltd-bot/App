// Repeat bookings (functions/repeatJobs.js, fleet.js saveFleetRepeat,
// deleteFleetRepeat, saveFleetClosedDates, makeRepeatJobs): school runs on
// set days at a set time and price, skipping closed dates and bank holidays,
// each job booked once (INSTAXI, 23 Dec 2026). The rules alone, then the
// real functions on a small in-memory Firestore (the "unit" suite).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const need = createRequire(new URL('../functions/fleet.js', import.meta.url));
const R = need('./repeatJobs.js');

const HOME = { latitude: 52.4791, longitude: -1.4690, address: 'Bedworth' };
const SCHOOL = { latitude: 52.5236, longitude: -1.4683, address: 'Nuneaton School' };
const SCHOOL_RUN = { weekdays: [1, 2, 3, 4, 5], time: '08:15', startDate: '2027-01-04', endDate: '2027-07-23', active: true };

/* ------------------------------------------------------ the rules alone */
test('UK times, summer and winter; Monday is 1', () => {
  assert.equal(R.ukMs('2027-01-04', '08:15'), Date.parse('2027-01-04T08:15:00Z'));
  assert.equal(R.ukMs('2027-07-01', '08:15'), Date.parse('2027-07-01T07:15:00Z'));
  assert.equal(R.ukMs('2027-03-28', '03:00'), Date.parse('2027-03-28T02:00:00Z'), 'the morning the clocks go forward');
  assert.equal(R.weekday('2027-01-04'), 1);
  assert.equal(R.weekday('2027-01-10'), 7);
  assert.equal(R.addDays('2027-02-28'), '2027-03-01');
});

test('which days it runs: weekdays, first and last day, closed dates, bank holidays, paused', () => {
  const closed = [{ name: 'Half term', from: '2027-02-15', to: '2027-02-19' }];
  const bank = new Set(['2027-05-03']);
  assert.equal(R.runsOn(SCHOOL_RUN, '2027-01-04', closed, bank).runs, true);
  assert.equal(R.runsOn(SCHOOL_RUN, '2027-01-09', closed, bank).why, 'not that day');
  assert.equal(R.runsOn(SCHOOL_RUN, '2027-01-01', closed, bank).why, 'not started');
  assert.equal(R.runsOn(SCHOOL_RUN, '2027-07-26', closed, bank).why, 'ended');
  assert.equal(R.runsOn(SCHOOL_RUN, '2027-02-17', closed, bank).why, 'Half term');
  assert.equal(R.runsOn({ ...SCHOOL_RUN, skipClosed: false }, '2027-02-17', closed, bank).runs, true);
  assert.equal(R.runsOn(SCHOOL_RUN, '2027-05-03', closed, bank).why, 'bank holiday');
  assert.equal(R.runsOn({ ...SCHOOL_RUN, skipBankHolidays: false }, '2027-05-03', closed, bank).runs, true);
  assert.equal(R.runsOn({ ...SCHOOL_RUN, active: false }, '2027-01-04', closed, bank).why, 'paused');
});

test('the week ahead: each day once, never one about to start', () => {
  const closed = [{ name: 'Inset day', from: '2027-01-06', to: '2027-01-06' }];
  const at6 = R.ukMs('2027-01-04', '06:00');
  assert.deepEqual(R.jobsDue(SCHOOL_RUN, closed, null, at6).map((j) => j.date), ['2027-01-04', '2027-01-05', '2027-01-07', '2027-01-08', '2027-01-11']);
  assert.equal(R.jobsDue(SCHOOL_RUN, closed, null, at6)[0].pickupAtMs, R.ukMs('2027-01-04', '08:15'));
  const at805 = R.ukMs('2027-01-04', '08:05');
  assert.equal(R.jobsDue(SCHOOL_RUN, closed, null, at805)[0].date, '2027-01-05', 'ten minutes to go: too late to book');
  assert.deepEqual(R.nextDates(SCHOOL_RUN, closed, null, at6, 3), ['2027-01-04', '2027-01-05', '2027-01-07']);
});

test('the form, checked', () => {
  const ok = R.cleanRepeat({ ...SCHOOL_RUN, weekdays: [5, 1, 1, 9], notes: ' Child seat ' });
  assert.deepEqual(ok.weekdays, [1, 5]); assert.equal(ok.notes, 'Child seat'); assert.equal(ok.collectBy, 'cash');
  assert.equal(ok.skipBankHolidays, true); assert.equal(ok.skipClosed, true);
  assert.throws(() => R.cleanRepeat({ ...SCHOOL_RUN, time: '8am' }), /pickup time/);
  assert.throws(() => R.cleanRepeat({ ...SCHOOL_RUN, weekdays: [] }), /at least one day/);
  assert.throws(() => R.cleanRepeat({ ...SCHOOL_RUN, startDate: '2027-02-30' }), /first day/);
  assert.throws(() => R.cleanRepeat({ ...SCHOOL_RUN, endDate: '2026-12-01' }), /before the first/);
  assert.deepEqual(R.cleanClosed([{ name: 'Easter', from: '2027-03-29', to: '2027-04-09' }, { from: '2027-02-15', to: '2027-02-19' }]).map((c) => c.from), ['2027-02-15', '2027-03-29']);
  assert.throws(() => R.cleanClosed([{ name: 'Easter', from: '2027-04-09', to: '2027-03-29' }]), /Easter: the last day is before the first/);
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
  set: async (d, o) => put(path, d, o && o.merge), update: async (d) => put(path, d, 'update'),
  create: async (d) => { if (store.has(path)) { const e = new Error('exists'); e.code = 6; throw e; } put(path, d, false); },
  delete: async () => { store.delete(path); }, collection: (c) => colRef(`${path}/${c}`) });
const colRef = (path) => ({ doc: (id) => docRef(`${path}/${id || `auto${++ids}`}`), ...query(path, []) });
const query = (path, wheres) => ({ where: (f, op, v) => query(path, [...wheres, [f, op, v]]), orderBy: () => query(path, wheres), limit: () => query(path, wheres),
  get: async () => {
    const docs = [...store.keys()].filter((k) => k.startsWith(`${path}/`) && !k.slice(path.length + 1).includes('/')).map(snapOf)
        .filter((s) => wheres.every(([f, op, v]) => { const x = f.split('.').reduce((o, p) => o && o[p], s.data()); return op === 'in' ? v.includes(x) : x === v; }));
    return { docs, empty: !docs.length, size: docs.length };
  } });
const writer = { set: (r, d, o) => r.set(d, o), update: (r, d) => r.update(d), get: (r) => r.get(), delete: (r) => r.delete() };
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
store.set('fleetManagers/op', { isActive: true, fleetId: 'f1', role: 'operator', name: 'Op' });
store.set('fleets/f1', { name: 'INSTAXI LTD', status: 'active' });
store.set('drivers/other', { fleetId: 'f2' });
const op = { auth: { uid: 'op' } };
const T = need('./fleetTariffs.js');
const tomorrow = T.ukParts(Date.now() + 86400000).date;
const run = (d) => fns.saveFleetRepeat({ customer: { phone: '07700900123', name: 'Ann (school)' }, pickup: HOME, dropoff: SCHOOL, rideType: 'RouteMini',
  weekdays: [1, 2, 3, 4, 5, 6, 7], time: '12:00', startDate: tomorrow, ...d }, op);
const repeatRides = (id) => [...store.entries()].filter(([k, v]) => k.startsWith('rides/') && v.repeat && v.repeat.id === id).map(([, v]) => v);

test('saved: priced once, and the coming week booked straight away, once', async () => {
  const bank = new Set(['2026-12-25', '2026-12-28']);
  const expect = R.jobsDue({ ...SCHOOL_RUN, weekdays: [1, 2, 3, 4, 5, 6, 7], time: '12:00', startDate: tomorrow, endDate: null }, [], bank, Date.now());
  const r = await run({});
  // 3 miles at TakeARoute's prices: mile 1, then two more.
  assert.equal(r.price, 5 + 2 * 1.65);
  assert.equal(r.made, expect.length, `booked ${r.made}, expected ${expect.length}`);
  assert.deepEqual(r.problems, []);
  const rides = repeatRides(r.repeatId);
  assert.equal(rides.length, expect.length);
  rides.forEach((x) => {
    assert.equal(x.fare.total, r.price); assert.equal(x.fare.agreedPrice, true);
    assert.equal(x.status, 'scheduled'); assert.equal(x.bookedBy.via, 'repeat');
    assert.ok(x.notes.startsWith('Repeat booking'));
  });
  assert.deepEqual(rides.map((x) => x.repeat.date).sort(), expect.map((j) => j.date));
  // Saved again (a new note): no job twice; the price stays.
  const again = await run({ repeatId: r.repeatId, notes: 'Booster seat' });
  assert.equal(again.made, 0); assert.equal(again.price, r.price);
  assert.equal(repeatRides(r.repeatId).length, expect.length);
  assert.equal(store.get(`fleets/f1/repeats/${r.repeatId}`).notes, 'Booster seat');
});

test('a price typed in is kept; no automatic rises', async () => {
  const r = await run({ price: 12.5, weekdays: [3] });
  assert.equal(r.price, 12.5);
  repeatRides(r.repeatId).forEach((x) => assert.equal(x.fare.total, 12.5));
  // TakeARoute's prices go up: the repeat does not.
  store.set('config/app', { currency: 'GBP', vatPercent: 0, fares: { normalFirstMile: 9, normalPerMile: 3, vatPercent: 0 } });
  const again = await run({ repeatId: r.repeatId, price: 12.5, weekdays: [3] });
  assert.equal(again.price, 12.5);
  store.set('config/app', { currency: 'GBP', vatPercent: 0, fares: { normalFirstMile: 5, normalPerMile: 1.65, vatPercent: 0 } });
});

test('closed dates are skipped; mistakes are refused with a reason', async () => {
  await fns.saveFleetClosedDates({ closedDates: [{ name: 'Christmas break', from: '2026-12-01', to: '2027-12-31' }] }, op);
  const r = await run({ weekdays: [1, 2, 3, 4, 5, 6, 7] });
  assert.equal(r.made, 0, 'all closed');
  assert.equal(r.next[0], '2028-01-01', 'next runs after the break');
  await assert.rejects(fns.saveFleetClosedDates({ closedDates: [{ name: 'Bad', from: 'soon' }] }, op), /Bad: choose the first day/);
  await assert.rejects(run({ driverId: 'other' }), /not in your fleet/);
  await assert.rejects(run({ weekdays: [] }), /at least one day/);
  await assert.rejects(run({ dropoff: null }), /pickup and a drop-off/);
  await fns.saveFleetClosedDates({ closedDates: [] }, op);
});

test('deleted: gone, and no more jobs from it', async () => {
  const r = await run({ weekdays: [2] });
  assert.equal((await fns.deleteFleetRepeat({ repeatId: r.repeatId }, op)).deleted, true);
  assert.equal(store.has(`fleets/f1/repeats/${r.repeatId}`), false);
  assert.equal([...store.keys()].some((k) => k.startsWith(`fleets/f1/repeats/${r.repeatId}/`)), false);
});
