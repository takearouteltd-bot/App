// New app bookings are checked by the server (checkNewRide in
// functions/index.js): working cities, the price against Google's route
// (a fake on :8999: put ROUTES_API_BASE=http://127.0.0.1:8999 in
// functions/.env.local for the run), payment method and bidding, and promo
// codes (checkPromoCode, uses left, once per passenger), and the per-stop
// price. Also: a driver cannot change their own car type
// after approval, and rejecting a payout still works with the new push.
// Against the emulators (auth 9099, firestore 8080, functions 5001), project
// demo-tar. Run like fleet-e2e.mjs (see README).
import { initializeApp } from 'firebase/app';
import { getAuth, connectAuthEmulator, createUserWithEmailAndPassword } from 'firebase/auth';
import { getFirestore, connectFirestoreEmulator, addDoc, collection, doc, getDoc, serverTimestamp, setDoc, updateDoc } from 'firebase/firestore';
import { getFunctions, connectFunctionsEmulator, httpsCallable } from 'firebase/functions';
import assert from 'node:assert/strict';
import http from 'node:http';

// Fake Google Routes: 1 mile, 5 minutes, unless switched off.
let routesDown = false;
let routeMeters = 1609;
const fake = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    if (routesDown) { res.writeHead(500); return res.end('{}'); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ routes: [{ distanceMeters: routeMeters, duration: '300s' }] }));
  });
});
await new Promise((r) => fake.listen(8999, '127.0.0.1', r));

const PROJECT = 'demo-tar';
const mk = (name) => {
  const app = initializeApp({ projectId: PROJECT, apiKey: 'fake', authDomain: 'x' }, name);
  const auth = getAuth(app); connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  const db = getFirestore(app); connectFirestoreEmulator(db, '127.0.0.1', 8080);
  const fn = getFunctions(app, 'us-central1'); connectFunctionsEmulator(fn, '127.0.0.1', 5001);
  return { auth, db, call: (n, d) => httpsCallable(fn, n)(d).then((r) => r.data) };
};
const REST = `http://127.0.0.1:8080/v1/projects/${PROJECT}/databases/(default)/documents`;
const H = { Authorization: 'Bearer owner', 'Content-Type': 'application/json' };
const enc = (v) => typeof v === 'boolean' ? { booleanValue: v } : typeof v === 'number' ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v })
  : v === null ? { nullValue: null } : Array.isArray(v) ? { arrayValue: { values: v.map(enc) } } : typeof v === 'object' ? { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, enc(x)])) } } : { stringValue: String(v) };
async function adminSet(path, data, mask = false) {
  const fields = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, enc(v)]));
  const r = await fetch(`${REST}/${path}${mask ? '?' + Object.keys(data).map((k) => 'updateMask.fieldPaths=' + k).join('&') : ''}`, { method: 'PATCH', headers: H, body: JSON.stringify({ fields }) });
  if (!r.ok) throw new Error(await r.text());
}
const del = (path) => fetch(`${REST}/${path}`, { method: 'DELETE', headers: H });
const adminGet = async (path) => (await (await fetch(`${REST}/${path}`, { headers: H })).json()).fields || {};
const val = (f) => f && (f.stringValue ?? f.integerValue ?? f.booleanValue ?? f.doubleValue ?? null);
const step = (s) => console.log('•', s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Waits for the onCreate check to settle: cancelled, or price-checked.
// The promo use is written just after the price check, so wait for it.
async function promoUsed(expected) {
  let used = null;
  for (let i = 0; i < 40; i++) {
    used = val((await adminGet('promoCodes/WELCOME10')).used);
    if (used === expected) return used;
    await sleep(250);
  }
  return used;
}

async function settled(id) {
  // The emulator runs every trigger of the previous step first, one by one.
  // Up to 3 minutes: on a slow machine the trigger backlog takes a while.
  for (let i = 0; i < 720; i++) {
    const r = await adminGet(`rides/${id}`);
    if (val(r.status) === 'cancelled' || val(r.pricing) === 'checked') return r;
    await sleep(250);
  }
  return adminGet(`rides/${id}`);
}
// A booking refused for its promo code: the price check is stamped before
// the code is checked, so wait past it for the refusal.
async function refused(id) {
  let r = await settled(id);
  for (let i = 0; i < 240 && val(r.status) !== 'cancelled'; i++) {
    await sleep(250);
    r = await adminGet(`rides/${id}`);
  }
  return r;
}
// 1 mile, 5 min, default first-mile pricing: Normal's first mile 4.50 (no
// base fare, no time charge) before VAT, 5.40 with it; with 10% off, 4.86.
// Priority's first mile is 5.50: 6.60 with VAT.
const FULL = 5.4;

const A = mk('admin'), R = mk('rider'), R2 = mk('rider2'), D = mk('driver');
const adm = await createUserWithEmailAndPassword(A.auth, 'admin-bc@test.dev', 'secret123');
await adminSet(`admins/${adm.user.uid}`, { isActive: true, role: 'super_admin' });
await adminSet('config/app', { currency: 'GBP' });
const rider = (await createUserWithEmailAndPassword(R.auth, 'rider-bc@test.dev', 'secret123')).user.uid;
const rider2 = (await createUserWithEmailAndPassword(R2.auth, 'rider2-bc@test.dev', 'secret123')).user.uid;
const REDDITCH = { latitude: 52.3069, longitude: -1.9492, address: 'Redditch' };
const LONDON = { latitude: 51.5072, longitude: -0.1276, address: 'London' };
const book = (who, uid, pickup, fare = {}) => addDoc(collection(who.db, 'rides'), {
  riderId: uid, driverId: null, status: 'searching', rideType: 'RouteMini',
  pickupLocation: pickup, dropoffLocation: { latitude: 52.31, longitude: -1.94, address: 'Town' },
  fare: { total: FULL, discount: 0, promoCode: null, vatPercent: 20, ...fare }, cityId: null, paymentMethod: 'card',
  waitingPolicy: { freeMinutes: 60, ratePerMinute: 0, maxCharge: 0 },
}).then((r) => r.id);

step('no cities switched on: a booking anywhere goes ahead');
let id = await book(R, rider, LONDON);
let r = await settled(id);
assert.equal(val(r.status), 'searching');
await adminSet(`rides/${id}`, { status: 'completed' }, true);

step('with Redditch switched on: a London pickup is refused with a reason; a Redditch one gets its city');
await adminSet('cities/redditch', { name: 'Redditch', latitude: 52.3069, longitude: -1.9492, radiusKm: 15, active: true });
await adminSet('cities/off', { name: 'Leeds', latitude: 51.5, longitude: -0.12, radiusKm: 50, active: false });
id = await book(R, rider, LONDON);
r = await settled(id);
assert.equal(val(r.status), 'cancelled'); assert.equal(val(r.cancelledBy), 'system');
assert.equal(val(r.cancelReason), 'outside_service_area'); assert.match(val(r.cancelMessage), /We currently cover Redditch\./);
id = await book(R, rider, REDDITCH);
r = await settled(id);
assert.equal(val(r.status), 'searching'); assert.equal(val(r.cityId), 'redditch');
await adminSet(`rides/${id}`, { status: 'completed' }, true);

step('All of the UK on: a London pickup outside every city goes ahead with no city; Dublin and Calais are refused');
await adminSet('config/serviceArea', { wholeUk: true });
id = await book(R, rider, LONDON);
r = await settled(id);
assert.equal(val(r.status), 'searching'); assert.equal(val(r.cityId), null);
await adminSet(`rides/${id}`, { status: 'completed' }, true);
id = await book(R, rider, REDDITCH);
r = await settled(id);
assert.equal(val(r.status), 'searching'); assert.equal(val(r.cityId), 'redditch');
await adminSet(`rides/${id}`, { status: 'completed' }, true);
for (const place of [{ latitude: 53.35, longitude: -6.26, address: 'Dublin' }, { latitude: 50.95, longitude: 1.86, address: 'Calais' }]) {
  id = await book(R, rider, place);
  r = await settled(id);
  assert.equal(val(r.status), 'cancelled', place.address);
  assert.equal(val(r.cancelReason), 'outside_service_area'); assert.match(val(r.cancelMessage), /We currently cover the UK\./);
}
await adminSet('config/serviceArea', { wholeUk: false });

step('promo check: unknown, off, expired, valid');
await adminSet('promoCodes/WELCOME10', { code: 'WELCOME10', percent: 10, active: true, maxUses: 2, expiresAt: null });
await adminSet('promoCodes/OLD5', { code: 'OLD5', percent: 5, active: true, expiresAt: '2020-01-01' });
await adminSet('promoCodes/OFF5', { code: 'OFF5', percent: 5, active: false });
assert.deepEqual(await R.call('checkPromoCode', { code: 'nope1' }), { ok: false, message: 'This code is not valid.' });
assert.equal((await R.call('checkPromoCode', { code: 'off5' })).ok, false);
assert.equal((await R.call('checkPromoCode', { code: 'old5' })).message, 'This code has expired.');
assert.deepEqual(await R.call('checkPromoCode', { code: 'welcome10' }), { ok: true, code: 'WELCOME10', percent: 10 });

step('booking with the code uses it once; the same passenger cannot use it again');
const promoFare = { promoCode: 'WELCOME10', discount: 0.1, total: 4.86 };
id = await book(R, rider, REDDITCH, promoFare);
r = await settled(id);
assert.equal(val(r.status), 'searching');
assert.equal(await promoUsed('1'), '1');
assert.equal(val((await adminGet(`promoCodes/WELCOME10/uses/${rider}`)).rideId), id);
await adminSet(`rides/${id}`, { status: 'completed' }, true);
assert.equal((await R.call('checkPromoCode', { code: 'WELCOME10' })).message, 'You have already used this code.');
id = await book(R, rider, REDDITCH, promoFare);
r = await refused(id);
assert.equal(val(r.cancelReason), 'promo_invalid'); assert.match(val(r.cancelMessage), /already used this code/);

step('a cancelled booking gives the use back to that passenger (not counted twice)');
const one = await book(R2, rider2, REDDITCH, promoFare);
await settled(one);
assert.equal(await promoUsed('2'), '2');
await adminSet(`rides/${one}`, { status: 'cancelled' }, true);
assert.equal((await R2.call('checkPromoCode', { code: 'WELCOME10' })).ok, false, 'limit of 2 reached');
await adminSet('promoCodes/WELCOME10', { maxUses: 3 }, true);
assert.equal((await R2.call('checkPromoCode', { code: 'WELCOME10' })).ok, true);
id = await book(R2, rider2, REDDITCH, promoFare);
r = await settled(id);
assert.equal(val(r.status), 'searching');
assert.equal(await promoUsed('2'), '2');
await adminSet(`rides/${id}`, { status: 'completed' }, true);

step('the promo money is the server\'s: a booking that names its own discount amount gets the real one (audit 19 Nov 2026)');
await adminSet('promoCodes/AUD10', { code: 'AUD10', percent: 10, active: true });
id = await book(R, rider, REDDITCH, { promoCode: 'AUD10', discount: 0.1, total: 4.86, subtotal: 4.5, discountAmount: 5000 });
r = await settled(id);
assert.equal(val(r.status), 'searching');
assert.equal(Number(val(r.fare.mapValue.fields.discountAmount)), 0.45, '4.50 before VAT x 10%');
assert.equal(Number(val(r.priceCheck.mapValue.fields.discountAmount)), 0.45);
await adminSet(`rides/${id}`, { status: 'completed' }, true);

step('a tampered discount is refused');
await adminSet('promoCodes/BIG', { code: 'BIG', percent: 5, active: true });
id = await book(R2, rider2, REDDITCH, { promoCode: 'BIG', discount: 0.9, total: 0.54 });
r = await refused(id);
assert.equal(val(r.status), 'cancelled'); // a 90% discount the code does not give: refused

step('limit reached: refused at booking too');
await adminSet('promoCodes/ONE', { code: 'ONE', percent: 5, active: true, maxUses: 1, used: 1 });
id = await book(R, rider, REDDITCH, { promoCode: 'ONE', discount: 0.05, total: 5.13 });
r = await refused(id);
assert.match(val(r.cancelMessage), /fully used/);

step('price: an honest booking is checked, the hold matches, the waiting terms are the real ones');
id = await book(R, rider, REDDITCH);
r = await settled(id);
assert.equal(val(r.pricing), 'checked'); assert.equal(Number(val(r.fareEstimate)), FULL);
assert.equal(Number(val(r.priceCheck.mapValue.fields.expectedTotal)), FULL);
assert.equal(Number(val(r.waitingPolicy.mapValue.fields.ratePerMinute)), 0.25);
await adminSet(`rides/${id}`, { status: 'completed' }, true);

step('price: a booking written at £1 is refused');
id = await book(R, rider, REDDITCH, { total: 1 });
r = await settled(id);
assert.equal(val(r.status), 'cancelled'); assert.equal(val(r.cancelReason), 'price_changed');
assert.match(val(r.cancelMessage), /price for this trip has changed/);

step('price: a discount with no promo code is refused (it would be a free ride)');
id = await book(R, rider, REDDITCH, { total: 0, discount: 1 });
r = await settled(id);
assert.equal(val(r.status), 'cancelled'); assert.equal(val(r.cancelReason), 'price_changed');

step('price: cash while cash is off, and bidding while bidding is off, are refused');
id = await addDoc(collection(R.db, 'rides'), { riderId: rider, status: 'searching', rideType: 'RouteMini', pickupLocation: REDDITCH, dropoffLocation: REDDITCH, fare: { total: FULL }, paymentMethod: 'cash' }).then((x) => x.id);
assert.equal(val((await settled(id)).cancelReason), 'bad_payment');
id = await addDoc(collection(R.db, 'rides'), { riderId: rider, status: 'searching', rideType: 'RouteMini', pickupLocation: REDDITCH, dropoffLocation: REDDITCH, fare: { total: 2 }, bidding: true, offeredFare: 2, paymentMethod: 'card' }).then((x) => x.id);
assert.equal(val((await settled(id)).cancelReason), 'bidding_off');

step('price: with bidding on, an offer at the lowest allowed (80%) goes through; below it does not');
await adminSet('config/app', { bidding: { enabled: 1, minOfferPercent: 80 } }, true);
id = await addDoc(collection(R.db, 'rides'), { riderId: rider, status: 'searching', rideType: 'RouteMini', pickupLocation: REDDITCH, dropoffLocation: REDDITCH, fare: { total: 4.32 }, bidding: true, offeredFare: 4.32, paymentMethod: 'card' }).then((x) => x.id);
r = await settled(id);
assert.equal(val(r.pricing), 'checked'); assert.equal(Number(val(r.fareEstimate)), 4.32);
await adminSet(`rides/${id}`, { status: 'completed' }, true);
id = await addDoc(collection(R.db, 'rides'), { riderId: rider, status: 'searching', rideType: 'RouteMini', pickupLocation: REDDITCH, dropoffLocation: REDDITCH, fare: { total: 3 }, bidding: true, offeredFare: 3, paymentMethod: 'card' }).then((x) => x.id);
assert.equal(val((await settled(id)).cancelReason), 'price_changed');
await adminSet('config/app', { bidding: { enabled: 0 } }, true);

step('job categories: Priority is priced on its own; a Priority job at the Normal price is refused');
id = await addDoc(collection(R.db, 'rides'), { riderId: rider, status: 'searching', rideType: 'RoutePriority', pickupLocation: REDDITCH, dropoffLocation: REDDITCH, fare: { total: 6.6 }, paymentMethod: 'card' }).then((x) => x.id);
r = await settled(id);
assert.equal(val(r.pricing), 'checked'); assert.equal(Number(val(r.priceCheck.mapValue.fields.expectedTotal)), 6.6);
await adminSet(`rides/${id}`, { status: 'completed' }, true);
id = await addDoc(collection(R.db, 'rides'), { riderId: rider, status: 'searching', rideType: 'RoutePriority', pickupLocation: REDDITCH, dropoffLocation: REDDITCH, fare: { total: FULL }, paymentMethod: 'card' }).then((x) => x.id);
assert.equal(val((await settled(id)).cancelReason), 'price_changed');
id = await addDoc(collection(R.db, 'rides'), { riderId: rider, status: 'searching', rideType: 'RouteUrgent', pickupLocation: REDDITCH, dropoffLocation: REDDITCH, fare: { total: 7.8 }, paymentMethod: 'card' }).then((x) => x.id);
r = await settled(id);
assert.equal(val(r.pricing), 'checked'); assert.equal(Number(val(r.priceCheck.mapValue.fields.expectedTotal)), 7.8);
await adminSet(`rides/${id}`, { status: 'completed' }, true);

step('job categories: Wheelchair is bookable and priced like Normal by default');
id = await addDoc(collection(R.db, 'rides'), { riderId: rider, status: 'searching', rideType: 'RouteWheelchair', pickupLocation: REDDITCH, dropoffLocation: REDDITCH, fare: { total: 5.4 }, paymentMethod: 'card' }).then((x) => x.id);
r = await settled(id);
assert.equal(val(r.pricing), 'checked'); assert.equal(Number(val(r.priceCheck.mapValue.fields.expectedTotal)), 5.4);
await adminSet(`rides/${id}`, { status: 'completed' }, true);

step('stops: each adds the category\'s per-stop price; a new build that leaves it out is refused, an old build (no stopCharge) is checked without it');
await adminSet('config/app', { fares: { normalPerStop: 1 } }, true);
const TWO_STOPS = [{ latitude: 52.305, longitude: -1.945, address: 'Stop 1' }, { latitude: 52.308, longitude: -1.94, address: 'Stop 2' }];
const withStops = (fare) => addDoc(collection(R.db, 'rides'), { riderId: rider, status: 'searching', rideType: 'RouteMini', pickupLocation: REDDITCH, dropoffLocation: { latitude: 52.31, longitude: -1.94, address: 'Town' }, stops: TWO_STOPS, fare, paymentMethod: 'card' }).then((x) => x.id);
// 1 mile (fake Routes) 4.50 + 2 stops x 1.00 = 6.50, 7.80 with VAT.
id = await withStops({ total: 7.8, stopCharge: 2, stops: 2, vatPercent: 20 });
r = await settled(id);
assert.equal(val(r.pricing), 'checked'); assert.equal(Number(val(r.priceCheck.mapValue.fields.expectedTotal)), 7.8);
await adminSet(`rides/${id}`, { status: 'completed' }, true);
id = await withStops({ total: FULL, stopCharge: 0, stops: 2, vatPercent: 20 });
assert.equal(val((await settled(id)).cancelReason), 'price_changed');
id = await withStops({ total: FULL, vatPercent: 20 });
r = await settled(id);
assert.equal(val(r.pricing), 'checked'); assert.equal(Number(val(r.priceCheck.mapValue.fields.expectedTotal)), FULL);
await adminSet(`rides/${id}`, { status: 'completed' }, true);
await adminSet('config/app', { fares: { normalPerStop: 0 } }, true);

step('mile prices (Dec 2026): each mile at its own price; an old build (no mileRates) is checked at one price per mile');
routeMeters = 9656; // 6.0 miles
await adminSet('config/app', { fares: { normalFirstMile: 5, normalPerMile: 1, normalMile6: 5 } }, true);
const sixMiles = (fare) => addDoc(collection(R.db, 'rides'), { riderId: rider, status: 'searching', rideType: 'RouteMini', pickupLocation: REDDITCH, dropoffLocation: { latitude: 52.31, longitude: -1.94, address: 'Town' }, fare: { vatPercent: 20, stopCharge: 0, stops: 0, ...fare }, paymentMethod: 'card' }).then((x) => x.id);
const RATES = [1, 1, 1, 1, 5, 1, 1, 1, 1];
// Mile 1 5.00 + miles 2-5 4 x 1.00 + mile 6 5.00 = 14.00, 16.80 with VAT.
id = await sixMiles({ total: 16.8, mileRates: RATES });
r = await settled(id);
assert.equal(val(r.pricing), 'checked'); assert.equal(Number(val(r.priceCheck.mapValue.fields.expectedTotal)), 16.8);
await adminSet(`rides/${id}`, { status: 'completed' }, true);
// The same build at the old one-price-a-mile sum (5.00 + 5 x 1.00, 12.00 with VAT) is refused...
id = await sixMiles({ total: 12, mileRates: RATES });
assert.equal(val((await settled(id)).cancelReason), 'price_changed');
// ...but an older app, which prices that way, still books.
id = await sixMiles({ total: 12 });
r = await settled(id);
assert.equal(val(r.pricing), 'checked'); assert.equal(Number(val(r.priceCheck.mapValue.fields.expectedTotal)), 12);
await adminSet(`rides/${id}`, { status: 'completed' }, true);
// Audit 13 Dec 2026, M8: once old apps are switched off, only the current formula counts.
await adminSet('config/app', { pricing: { oldAppPrices: 0 } }, true);
id = await sixMiles({ total: 12 });
assert.equal(val((await settled(id)).cancelReason), 'price_changed');
await adminSet('config/app', { pricing: { oldAppPrices: 1 } }, true);
await adminSet('config/app', { fares: {} }, true);
routeMeters = 1609;

step('price: an unknown car type is refused; Google down falls back to straight-line and lets an honest booking through');
id = await book(R, rider, REDDITCH, {});
await settled(id); await adminSet(`rides/${id}`, { status: 'completed' }, true);
id = await addDoc(collection(R.db, 'rides'), { riderId: rider, status: 'searching', rideType: 'RouteSpaceship', pickupLocation: REDDITCH, dropoffLocation: REDDITCH, fare: { total: FULL }, paymentMethod: 'card' }).then((x) => x.id);
assert.equal(val((await settled(id)).cancelReason), 'bad_ride_type');
routesDown = true;
id = await book(R, rider, REDDITCH);
r = await settled(id);
assert.equal(val(r.pricing), 'checked'); assert.equal(val(r.priceCheck.mapValue.fields.source), 'straight_line');
await adminSet(`rides/${id}`, { status: 'completed' }, true);
routesDown = false;

step('return trips: refused while off; when on, the way back is half price, and the waiting terms are stamped');
await adminSet('config/app', { currency: 'GBP', returnTrips: { enabled: 0 } });
const AIRPORT = { latitude: 52.45, longitude: -1.75, address: 'Airport' };
const bookReturn = (fare, extra = {}) => addDoc(collection(R.db, 'rides'), {
  riderId: rider, driverId: null, status: 'searching', rideType: 'RouteMini', returnTrip: true,
  pickupLocation: REDDITCH, stops: [AIRPORT], stopsCompleted: 0, dropoffLocation: REDDITCH,
  fare: { discount: 0, promoCode: null, vatPercent: 20, stopCharge: 0, mileRates: [], ...fare }, cityId: null, paymentMethod: 'card', ...extra,
}).then((x) => x.id);
// The fake route is 1 mile each way: 4.50 out + 2.25 back = 6.75, 8.10 with VAT.
id = await bookReturn({ total: 8.1 });
r = await settled(id);
assert.equal(val(r.status), 'cancelled'); assert.match(val(r.cancelMessage), /Return trips are not available/);
await adminSet('config/app', { currency: 'GBP', returnTrips: { enabled: 1, freeMinutes: 10 } });
id = await bookReturn({ total: 5.4 });
r = await settled(id);
assert.equal(val(r.status), 'cancelled', 'the one-way price is refused');
id = await bookReturn({ total: 8.1 }, { dropoffLocation: LONDON });
r = await settled(id);
assert.equal(val(r.status), 'cancelled', 'it must come back to the pickup');
await assert.rejects(bookReturn({ total: 8.1 }, { returnArrivedAt: new Date() }), 'the waiting clock is not the booking\'s');
const tripId = await bookReturn({ total: 8.1, returnShare: 0.9 });
r = await settled(tripId);
assert.equal(val(r.pricing), 'checked');
assert.equal(Number(val(r.priceCheck.mapValue.fields.expectedTotal)), 8.1);
assert.ok(Math.abs(Number(val(r.fare.mapValue.fields.returnShare)) - 1 / 3) < 0.001, 'the server\'s own share');
assert.equal(val(r.returnWaitingPolicy.mapValue.fields.freeMinutes), '10');

step('return trips: the driver marks arriving at the far end and starting back, once each, at the server time');
const RD = mk('returndriver');
const rdrv = (await createUserWithEmailAndPassword(RD.auth, 'return-bc@test.dev', 'secret123')).user.uid;
await adminSet(`drivers/${rdrv}`, { approved: true, onboardingComplete: true, status: 'on_ride', location: { latitude: 52.451, longitude: -1.751 } });
await fetch(`${REST}/drivers/${rdrv}?updateMask.fieldPaths=lastUpdated`, { method: 'PATCH', headers: H, body: JSON.stringify({ fields: { lastUpdated: { timestampValue: new Date().toISOString() } } }) });
await adminSet(`rides/${tripId}`, { status: 'ongoing', driverId: rdrv }, true);
const tripRef = doc(RD.db, 'rides', tripId);
await assert.rejects(updateDoc(tripRef, { returnLeftAt: serverTimestamp() }), 'not before arriving');
await assert.rejects(updateDoc(tripRef, { stopsCompleted: 1, returnArrivedAt: new Date(Date.now() - 3600e3) }), 'not back-dated');
await updateDoc(tripRef, { stopsCompleted: 1, returnArrivedAt: serverTimestamp() });
for (let i = 0; i < 80 && !r.returnWaitCheck; i++) { await sleep(500); r = await adminGet(`rides/${tripId}`); }
assert.equal(val(r.returnWaitCheck.mapValue.fields.ok), true);
await updateDoc(tripRef, { returnLeftAt: serverTimestamp() });
await assert.rejects(updateDoc(tripRef, { returnLeftAt: serverTimestamp() }), 'once');
await adminSet(`rides/${tripId}`, { status: 'completed' }, true);
await adminSet('config/app', { currency: 'GBP' });

step('a driver cannot change their own car type after approval; an admin can');
const drv = (await createUserWithEmailAndPassword(D.auth, 'driver-bc@test.dev', 'secret123')).user.uid;
await adminSet(`drivers/${drv}`, { approved: true, onboardingComplete: true, vehicleType: 'RouteMini', status: 'offline' });
await assert.rejects(updateDoc(doc(D.db, 'drivers', drv), { vehicleType: 'RouteExecutive' }));
await updateDoc(doc(D.db, 'drivers', drv), { status: 'offline' });
await assert.rejects(updateDoc(doc(D.db, 'drivers', drv), { vehicleType: 'RouteWheelchair' }));
await updateDoc(doc(A.db, 'drivers', drv), { vehicleType: 'RouteWheelchair' });
assert.equal(val((await adminGet(`drivers/${drv}`)).vehicleType), 'RouteWheelchair');
await updateDoc(doc(A.db, 'drivers', drv), { vehicleType: 'RouteXL' });
assert.equal(val((await adminGet(`drivers/${drv}`)).vehicleType), 'RouteXL');
// ...but they choose their own job types.
await updateDoc(doc(D.db, 'drivers', drv), { jobTypes: ['RouteXL', 'RouteMini'] });
assert.equal((await adminGet(`drivers/${drv}`)).jobTypes.arrayValue.values.length, 2);

step('rejecting a payout returns the money and still succeeds with the push');
await adminSet(`driverWallets/${drv}`, { availableBalance: 0 });
await adminSet('driverPayouts/bc1', { driverId: drv, amount: 25, status: 'pending_admin' });
assert.equal((await A.call('rejectDriverPayout', { payoutId: 'bc1', reason: 'Bank details do not match' })).success, true);
assert.equal(val((await adminGet(`driverWallets/${drv}`)).availableBalance), '25');
assert.equal(val((await adminGet('driverPayouts/bc1')).status), 'rejected');

step('booking for someone else: their name on the job, booker stamped by the server, their mobile private, tracking page for them');
await adminSet(`riders/${rider}`, { fullName: 'Alex Booker' });
const forId = await addDoc(collection(R.db, 'rides'), {
  riderId: rider, driverId: null, status: 'searching', rideType: 'RouteMini',
  pickupLocation: REDDITCH, dropoffLocation: { latitude: 52.31, longitude: -1.94, address: 'Town' },
  passengerFor: { name: 'Sarah', hasPhone: true },
  fare: { total: FULL, discount: 0, promoCode: null, vatPercent: 20 }, cityId: null, paymentMethod: 'card',
  waitingPolicy: { freeMinutes: 60, ratePerMinute: 0, maxCharge: 0 },
}).then((x) => x.id);
await setDoc(doc(R.db, 'rides', forId, 'contact', 'passenger'), { phone: '+447700900123' });
r = await settled(forId);
assert.equal(val(r.status), 'searching');
assert.equal(val(r.passengerFor.mapValue.fields.name), 'Sarah');
for (let i = 0; i < 240 && !val((await adminGet(`rides/${forId}`)).bookedByName); i++) await sleep(250);
assert.equal(val((await adminGet(`rides/${forId}`)).bookedByName), 'Alex');
// A driver takes it: the person riding gets a tracking link (texted when
// Twilio is on; here it is off, so only the link is made).
await adminSet(`rides/${forId}`, { status: 'accepted', driverId: drv }, true);
let tok = null;
for (let i = 0; i < 240 && !tok; i++) {
  tok = val((await adminGet(`rides/${forId}`)).trackToken);
  if (!tok) await sleep(250);
}
assert.ok(tok, 'no tracking link made for the person riding');
const seen = await R2.call('webTrack', { trackToken: tok });
assert.equal(seen.status, 'accepted');
assert.equal(seen.fleetName, 'TakeARoute');
assert.equal(seen.bookedBy, 'Alex');
assert.equal(seen.fare, null, 'a card ride paid by the booker shows no price to the person riding');
assert.equal(seen.canCancel, false);
await adminSet(`rides/${forId}`, { status: 'completed' }, true);

await del('cities/redditch');

step("Apple's App Review passenger: refused outside the Inverness test area by the rules; an Inverness booking is marked appReview by the server");
const R3 = mk('reviewer');
const reviewer = (await createUserWithEmailAndPassword(R3.auth, 'review-bc@test.dev', 'secret123')).user.uid;
await adminSet(`riders/${reviewer}`, { fullName: 'App Review', locationEnabled: true, appReview: true });
await assert.rejects(book(R3, reviewer, LONDON), /permission/i, 'a review booking in London must be refused before any driver sees it');
const INVERNESS = { latitude: 57.4800, longitude: -4.2240, address: 'Inverness Station' };
id = await book(R3, reviewer, INVERNESS);
r = await settled(id);
assert.equal(val(r.status), 'searching');
for (let i = 0; i < 240 && val((await adminGet(`rides/${id}`)).appReview) !== true; i++) await sleep(250);
assert.equal(val((await adminGet(`rides/${id}`)).appReview), true);
await adminSet(`rides/${id}`, { status: 'completed' }, true);
// An ordinary passenger is not held to Inverness.
id = await book(R, rider, LONDON);
r = await settled(id);
assert.equal(val(r.status), 'searching');
assert.notEqual(val(r.appReview), true);
await adminSet(`rides/${id}`, { status: 'completed' }, true);

step('audit 13 Dec 2026, C2: the VAT is the server\'s; a promo code that is not letters and numbers is refused before drivers see the job');
await adminSet('promoCodes/VAT10', { code: 'VAT10', percent: 10, active: true });
id = await book(R, rider, REDDITCH, { promoCode: 'VAT10', discount: 0.1, total: 4.86, vatPercent: 900 });
r = await settled(id);
assert.equal(val(r.status), 'searching');
assert.equal(Number(val(r.fare.mapValue.fields.vatPercent)), 20);
assert.equal(Number(val(r.priceCheck.mapValue.fields.vatPercent)), 20);
assert.equal(val((await adminGet(`promoCodes/VAT10/uses/${rider}`)).rideId), id, 'live only once the code was taken');
await adminSet(`rides/${id}`, { status: 'completed' }, true);
for (const bad of ['VAT10/uses/x', 'vat10', '__x__']) {
  id = await book(R2, rider2, REDDITCH, { promoCode: bad, discount: 0.1, total: 4.86 });
  r = await refused(id);
  assert.equal(val(r.status), 'cancelled', bad); assert.equal(val(r.cancelReason), 'promo_invalid', bad);
  assert.notEqual(val(r.pricing), 'checked', bad);
}

step('audit 13 Dec 2026, H1: a passenger cannot book with web-booking, office or end-of-trip fields');
for (const extra of [{ channel: 'web' }, { webPayment: { intentId: 'pi_x', status: 'authorised' } },
  { trackToken: 'abc' }, { bookedBy: { via: 'web' } }, { collectBy: 'online' }, { account: { id: 'a1' } },
  { customer: { name: 'x' } }, { endedEarlyBy: 'driver' }, { cancellationFeePaid: true }]) {
  await assert.rejects(addDoc(collection(R.db, 'rides'), {
    riderId: rider, driverId: null, status: 'searching', rideType: 'RouteMini',
    pickupLocation: REDDITCH, dropoffLocation: { latitude: 52.31, longitude: -1.94, address: 'Town' },
    fare: { total: FULL, discount: 0, promoCode: null, vatPercent: 20 }, cityId: null, paymentMethod: 'card',
    waitingPolicy: { freeMinutes: 60, ratePerMinute: 0, maxCharge: 0 }, ...extra,
  }), /permission/i, JSON.stringify(extra));
}
await assert.rejects(book(R, rider, REDDITCH, { fullTotal: 1 }), /permission/i, 'fare.fullTotal');

step('audit 13 Dec 2026, C1: chat messages carry only chat fields; ids with a slash are refused');
id = await book(R, rider, REDDITCH);
await settled(id);
const msg = { senderId: rider, senderType: 'rider', text: 'Hello', timestamp: new Date(), read: false };
await addDoc(collection(R.db, 'rides', id, 'messages'), msg);
await assert.rejects(addDoc(collection(R.db, 'rides', id, 'messages'),
  { ...msg, paymentIntentId: 'pi_other', paymentStatus: 'authorized', extendedTrip: { state: 'approved' } }), /permission/i);
await assert.rejects(addDoc(collection(R.db, 'rides', id, 'messages'), { ...msg, text: 'x'.repeat(2001) }), /permission/i);
for (const [name, data] of [['answerExtendedTrip', { rideId: `${id}/messages/m1`, approve: true }],
  ['requestDestinationChange', { rideId: `${id}/messages/m1`, destination: {} }],
  ['answerFollowOnJob', { rideId: `${id}/messages/m1`, answer: 'accept' }]]) {
  await assert.rejects(R.call(name, data), (e) => e.code === 'functions/invalid-argument', name);
}
await adminSet(`rides/${id}`, { status: 'completed' }, true);

step('audit 13 Dec 2026, C3: a driver\'s heading and speed are numbers, never text');
await setDoc(doc(D.db, 'driverLocations', drv), { latitude: 52.3, longitude: -1.9, heading: 90, speedKph: 30 });
await setDoc(doc(D.db, 'driverLocations', drv), { latitude: 52.3, longitude: -1.9, heading: null, speedKph: null });
await assert.rejects(setDoc(doc(D.db, 'driverLocations', drv),
  { latitude: 52.3, longitude: -1.9, heading: '0deg)"><img src=x onerror=alert(1)>' }), /permission/i);
await updateDoc(doc(D.db, 'drivers', drv), { heading: 180, speedKph: 12 });
await assert.rejects(updateDoc(doc(D.db, 'drivers', drv), { heading: '<img src=x onerror=alert(1)>' }), /permission/i);
await assert.rejects(updateDoc(doc(D.db, 'drivers', drv), { speedKph: 'fast' }), /permission/i);

step('prices by area (24 Dec 2026): a pickup in a fleet\'s area is checked against its prices; the app\'s copy is the server\'s');
const own = Object.assign({}, ...['normal', 'priority', 'urgent', 'xl', 'executive', 'wheelchair'].map((c) => ({ [`${c}FirstMile`]: 20, [`${c}PerMile`]: 4 })));
await adminSet('fleets/areafleet', { name: 'Area Cars', status: 'active', ownFares: true, fares: own, nightFares: {}, holidayFares: {}, tariffs: {} });
await assert.rejects(R.call('adminSetFleetPricing', { fleetId: 'areafleet', pricesOff: true }), (e) => e.code === 'functions/permission-denied');
await A.call('adminSetFleetPricing', { fleetId: 'areafleet', area: { center: REDDITCH, radiusKm: 5 } });
const kept = (await getDoc(doc(R.db, 'config', 'pricing'))).data();
assert.equal(kept.areas.length, 1); assert.equal(kept.areas[0].id, 'areafleet'); assert.ok(kept.bankHolidays.length);
await assert.rejects(setDoc(doc(R.db, 'config', 'pricing'), { areas: [] }), /permission/i);
await assert.rejects(setDoc(doc(A.db, 'config', 'pricing'), { areas: [] }), /permission/i);
// This app at TakeARoute's price: refused. At the area's (20.00 + VAT): taken.
id = await book(R, rider, REDDITCH, { tariff: 'day', priceArea: null, mileRates: [], stopCharge: 0 });
r = await settled(id);
assert.equal(val(r.status), 'cancelled'); assert.equal(val(r.cancelReason), 'price_changed');
id = await book(R, rider, REDDITCH, { total: 24, tariff: 'day', priceArea: 'areafleet', mileRates: [], stopCharge: 0 });
r = await settled(id);
assert.equal(val(r.status), 'searching');
assert.equal(val(r.priceCheck.mapValue.fields.priceArea), 'areafleet'); assert.equal(val(r.fare.mapValue.fields.tariff), 'day');
await adminSet(`rides/${id}`, { status: 'completed' }, true);
// An app from before this still books at TakeARoute's.
id = await book(R, rider, REDDITCH);
r = await settled(id);
assert.equal(val(r.status), 'searching'); assert.equal(val(r.priceCheck.mapValue.fields.priceArea), null);
await adminSet(`rides/${id}`, { status: 'completed' }, true);
await A.call('adminSetFleetPricing', { fleetId: 'areafleet', pricesOff: true });
assert.deepEqual((await getDoc(doc(R.db, 'config', 'pricing'))).data().areas, []);

fake.close();
console.log('ALL BOOKING CHECKS PASSED');
process.exit(0);
