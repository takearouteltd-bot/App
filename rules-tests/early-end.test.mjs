// The fare for a trip that ended early (functions/earlyEnd.js). Plain
// unit tests: no emulator needed, but they run in the "unit" suite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { endedEarlyFare } = createRequire(import.meta.url)('../functions/earlyEnd.js');
const P = { latitude: 52.30, longitude: -1.9 };
const NEAR_P = { latitude: 52.301, longitude: -1.9 };
const MID = { latitude: 52.35, longitude: -1.9 };
const FAR = { latitude: 52.40, longitude: -1.9 };

test('a straight trip ended half way costs half the fare', () => {
  const f = endedEarlyFare({ fare: { total: 20 }, pickupLocation: P, dropoffLocation: FAR }, MID, 6);
  assert.equal(f.percent, 50); assert.equal(f.total, 10); assert.equal(f.fullTotal, 20);
});

test('audit 13 Dec 2026, H8: a round trip ended at its far stop is half the fare, not the minimum', () => {
  const ride = { fare: { total: 30 }, pickupLocation: P, dropoffLocation: NEAR_P, stops: [FAR], stopsCompleted: 0 };
  const f = endedEarlyFare(ride, FAR, 6);
  assert.ok(f.percent >= 49 && f.percent <= 51, String(f.percent));
  assert.ok(f.total > 14, String(f.total));
});

test('a stop already made is not counted again', () => {
  const ride = { fare: { total: 30 }, pickupLocation: P, dropoffLocation: P, stops: [MID, FAR], stopsCompleted: 2 };
  // Ended back at MID on the way home: pickup->MID->FAR done, FAR->MID done of FAR->P.
  const f = endedEarlyFare(ride, MID, 6);
  assert.ok(f.percent >= 74 && f.percent <= 76, String(f.percent));
});

test('never below the minimum fare, never above the agreed fare', () => {
  assert.equal(endedEarlyFare({ fare: { total: 20 }, pickupLocation: P, dropoffLocation: FAR }, P, 6).total, 6);
  assert.equal(endedEarlyFare({ fare: { total: 20 }, pickupLocation: P, dropoffLocation: FAR }, FAR, 6).total, 20);
  assert.equal(endedEarlyFare({ fare: { total: 4 }, pickupLocation: P, dropoffLocation: FAR }, P, 6).total, 4);
});

test('the driver\'s own "distance left" is only used without a car position', () => {
  const ride = { fare: { total: 20 }, pickupLocation: P, dropoffLocation: FAR };
  assert.equal(endedEarlyFare(ride, MID, 6, Date.now(), 11.1).percent, 50);
  assert.equal(endedEarlyFare(ride, null, 6, Date.now(), 0).percent, 100);
});
