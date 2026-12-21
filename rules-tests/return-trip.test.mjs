// Return trips (functions/returnTrip.js): the price, waiting at the far end,
// ending early, and the app's own copies of the sums. Plain unit tests: no
// emulator needed, they run in the "unit" suite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const need = createRequire(import.meta.url);
const { returnSettings, returnRefusal, withReturn, farePart, returnWaiting, onWayOut } = need('../functions/returnTrip.js');
const { endedEarlyFare } = need('../functions/earlyEnd.js');
// The app's files are ES modules in a package that isn't: load the text.
const appModule = async (path, swaps = []) => {
  let src = readFileSync(new URL(path, import.meta.url), 'utf8');
  for (const [a, b] of swaps) src = src.replace(a, b);
  return import('data:text/javascript;base64,' + Buffer.from(src).toString('base64'));
};
const { priceTrip, priceReturnTrip } = await appModule('../utils/fares.js');
const { fareSoFar } = await appModule('../utils/fareSoFar.js');

const HOME = { latitude: 52.30, longitude: -1.9 };
const HALF = { latitude: 52.35, longitude: -1.9 };
const AIRPORT = { latitude: 52.40, longitude: -1.9 };
const near = (a, b, d = 0.011) => assert.ok(Math.abs(a - b) <= d, `${a} is not ${b}`);
const km = (a, b) => Math.abs(a.latitude - b.latitude) * 111;
const min = (n) => n * 60000;

test('off until switched on; the percentage never above the full price', () => {
  assert.equal(returnSettings({}).enabled, 0);
  assert.equal(returnSettings({ returnTrips: { enabled: 1 } }).pricePercent, 50);
  assert.equal(returnSettings({ returnTrips: { pricePercent: 0 } }).pricePercent, 0);
  assert.equal(returnSettings({ returnTrips: { pricePercent: 900 } }).pricePercent, 100);
});

test('a booking must have a turn and come back to the pickup', () => {
  const on = { returnTrips: { enabled: 1 } };
  const ride = { returnTrip: true, pickupLocation: HOME, dropoffLocation: HOME, stops: [AIRPORT] };
  assert.equal(returnRefusal(ride, on, km), null);
  assert.equal(returnRefusal(ride, {}, km), 'off');
  assert.equal(returnRefusal({ ...ride, stops: [] }, on, km), 'bad_route');
  assert.equal(returnRefusal({ ...ride, dropoffLocation: HALF }, on, km), 'bad_route');
  assert.equal(returnRefusal({ ...ride, dropoffLocation: null }, on, (a, b) => (b ? 0 : Infinity)), 'bad_route');
});

// The live Normal prices on 21 Dec 2026.
const FARES = { normalFirstMile: 5, normalPerMile: 1.65, normalPerStop: 2, minimumFare: 0, ratePerMinute: 0,
  normalMile2: 1, normalMile3: 1, normalMile4: 1, normalMile5: 1.5, normalMile6: 1.5,
  normalMile7: 1.4, normalMile8: 1.4, normalMile9: 1.4, normalMile10: 1.4 };
const KM_17_7 = 17.7 / 0.621371;

test("M&S's example: Redditch to Birmingham airport and back is about £47.30", () => {
  const p = priceReturnTrip(FARES, 'RouteMini', { distanceKm: KM_17_7, minutes: 30 }, { distanceKm: KM_17_7, minutes: 30 }, 1, 1, 50);
  const oneWay = priceTrip(FARES, 'RouteMini', KM_17_7, 30, 1, 0).beforeVat;
  near(oneWay, 29.3, 1.1);
  near(p.beforeVat, oneWay + 2 + oneWay / 2, 0.02);
  assert.equal(p.distanceInMiles, 35.4); assert.equal(p.returnMiles, 17.7);
  near(p.returnShare, (oneWay / 2) / p.beforeVat, 0.0002);
});

test('the server and the app agree, with busy-time pricing and VAT', () => {
  for (const [out, back, surge, stops, percent] of [[28.5, 28.5, 1, 1, 50], [12.3, 14.1, 1.5, 3, 75], [0.9, 0.8, 1, 1, 50], [40, 41, 1.2, 2, 100]]) {
    const app = priceReturnTrip(FARES, 'RouteMini', { distanceKm: out, minutes: 0 }, { distanceKm: back, minutes: 0 }, surge, stops, percent);
    const fare = (d, n) => {
      const t = priceTrip(FARES, 'RouteMini', d, 0, surge, n);
      const r = (x) => Number(x.toFixed(2));
      return { baseFare: r(t.baseFare), distanceFare: r(t.distanceFare), timeFare: 0, surgeMultiplier: surge,
        distanceInMiles: t.distanceInMiles, vatPercent: 20, subtotal: r(t.beforeVat) };
    };
    const server = withReturn(fare(out, stops), fare(back, 0), percent);
    near(server.subtotal, app.beforeVat, 0.02); near(server.returnFare, app.returnFare, 0.02);
    near(server.returnShare, app.returnShare, 0.0005); near(server.total, server.subtotal * 1.2, 0.011);
    assert.equal(server.distanceInMiles, app.distanceInMiles);
  }
});

const TRIP = { returnTrip: true, pickupLocation: HOME, dropoffLocation: HOME, stops: [AIRPORT], stopsCompleted: 0,
  fare: { total: 45, returnShare: 1 / 3 } };

test('ended at the airport: the way out in full, not half the price', () => {
  near(endedEarlyFare(TRIP, AIRPORT, 0).total, 30);
  near(endedEarlyFare({ ...TRIP, stopsCompleted: 1 }, AIRPORT, 0).total, 30);
  near(endedEarlyFare(TRIP, HALF, 0).total, 15);
  near(endedEarlyFare({ ...TRIP, stopsCompleted: 1 }, HALF, 0).total, 37.5);
  near(endedEarlyFare(TRIP, HOME, 6).total, 6);
  near(endedEarlyFare({ ...TRIP, stopsCompleted: 1 }, HOME, 6).total, 45);
});

test('no position: the distance to home is not used while still going out', () => {
  const started = Date.now() - min(30);
  const ride = { ...TRIP, startedAt: started, route: { durationMinutes: 60 } };
  near(endedEarlyFare(ride, null, 0, Date.now(), 0.1).total, 30, 0.1);
});

test('the driver app shows the same fare so far as the server charges', () => {
  for (const done of [0, 1]) for (const at of [HOME, HALF, AIRPORT]) {
    const ride = { ...TRIP, stopsCompleted: done };
    near(fareSoFar(ride, km(at, HOME), 6, at), endedEarlyFare(ride, at, 6).total);
  }
  const plain = { pickupLocation: HOME, dropoffLocation: AIRPORT, fare: { total: 20 } };
  near(fareSoFar(plain, km(HALF, AIRPORT), 6, HALF), endedEarlyFare(plain, HALF, 6).total);
  near(fareSoFar(plain, 5.55, 6), 10, 0.05);
});

test('an ordinary trip is priced by its share, as before', () => {
  assert.equal(farePart({ fare: {} }, 0.4, 0.5), 0.4);
  assert.equal(farePart({ returnTrip: true, fare: {} }, 0.4, 0.5), 0.4);
});

test('waiting at the turn: 5 minutes free, by the minute after, capped, only when the driver was there', () => {
  const t0 = 1.8e12;
  const policy = { freeMinutes: 5, ratePerMinute: 0.25, maxCharge: 10 };
  const ride = { returnTrip: true, returnWaitingPolicy: policy, returnArrivedAt: t0, returnLeftAt: t0 + min(20) };
  assert.equal(returnWaiting(ride), 3.75);
  assert.equal(returnWaiting({ ...ride, returnLeftAt: t0 + min(4) }), 0);
  assert.equal(returnWaiting({ ...ride, returnLeftAt: t0 + min(500) }), 10);
  assert.equal(returnWaiting({ ...ride, returnWaitCheck: { ok: false } }), 0);
  assert.equal(returnWaiting({ ...ride, returnTrip: false }), 0);
  assert.equal(returnWaiting({ ...ride, returnArrivedAt: undefined }), 0);
  // Never pressed "start the return": charged only if the trip ended there.
  const stayed = { ...ride, returnLeftAt: undefined, completedAt: t0 + min(20) };
  assert.equal(returnWaiting(stayed), 0);
  assert.equal(returnWaiting({ ...stayed, completedAwayFromDropoff: true }), 3.75);
});

test('on the way out until the last stop is ticked off', () => {
  assert.equal(onWayOut(TRIP), true);
  assert.equal(onWayOut({ ...TRIP, stopsCompleted: 1 }), false);
  assert.equal(onWayOut({ stops: [AIRPORT] }), false);
});
