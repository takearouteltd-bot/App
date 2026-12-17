// The name passengers see for a driver (functions/driverName.js): an
// admin's display name, else the first name; receipts use the full name
// unless there is a display name. Plain unit tests ("unit" suite).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { passengerName, receiptName } = createRequire(import.meta.url)('../functions/driverName.js');

test('without a display name passengers see the first name, as before', () => {
  assert.equal(passengerName({ firstName: 'Mohammed', fullName: 'Mohammed Sarfraz' }), 'Mohammed');
  assert.equal(passengerName({ fullName: '  Mohammed Sarfraz' }), 'Mohammed');
  assert.equal(passengerName({}, 'Your driver'), 'Your driver');
  assert.equal(passengerName(null), 'Driver');
});

test('a display name replaces it, trimmed', () => {
  assert.equal(passengerName({ firstName: 'Mohammed', displayName: ' Sarfraz ' }), 'Sarfraz');
  assert.equal(passengerName({ firstName: 'Mohammed', displayName: '   ' }), 'Mohammed');
  assert.equal(passengerName({ displayName: 'x'.repeat(60) }).length, 40);
});

test('receipts: display name, else the full name', () => {
  assert.equal(receiptName({ fullName: 'Mohammed Sarfraz' }), 'Mohammed Sarfraz');
  assert.equal(receiptName({ firstName: 'Mo', lastName: 'Sarfraz' }), 'Mo Sarfraz');
  assert.equal(receiptName({ fullName: 'Mohammed Sarfraz', displayName: 'Sarfraz' }), 'Sarfraz');
  assert.equal(receiptName({}), '');
});
