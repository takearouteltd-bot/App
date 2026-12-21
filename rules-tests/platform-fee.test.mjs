// Which fleets pay a fixed price instead of the platform fee per ride
// (functions/platformFee.js). Plain unit tests ("unit" suite); the charge
// itself is tested in platform-fee.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { fixedPriceFleet } = createRequire(import.meta.url)('../functions/platformFee.js');

test('a monthly price above 0 replaces the fee per ride', () => {
  assert.equal(fixedPriceFleet({ billingPlan: 'monthly', monthlyFee: 25 }), true);
  assert.equal(fixedPriceFleet({ billingPlan: 'monthly', monthlyFee: '200' }), true);
});

test('no price, or per driver, still pays the fee per ride', () => {
  assert.equal(fixedPriceFleet({ billingPlan: 'monthly', monthlyFee: 0 }), false);
  assert.equal(fixedPriceFleet({ billingPlan: 'monthly', monthlyFee: null }), false);
  assert.equal(fixedPriceFleet({ billingPlan: 'per_driver', monthlyFee: 25 }), false);
  assert.equal(fixedPriceFleet({ perDriverMonthly: 25 }), false);
  assert.equal(fixedPriceFleet(null), false);
});
