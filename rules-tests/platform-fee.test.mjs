// Which fleets pay a fixed price instead of the platform fee per ride
// (functions/platformFee.js), and a commission fleet's share of it. Plain unit tests ("unit" suite); the charge
// itself is tested in platform-fee.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { fixedPriceFleet, fleetShare, feeApplies } = createRequire(import.meta.url)('../functions/platformFee.js');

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

test('the fleet share: 10p until set, never above the fee, none on a fixed price or a closed fleet', () => {
  assert.equal(fleetShare({ billingPlan: 'per_driver' }, 0.5), 0.1);
  assert.equal(fleetShare({ billingPlan: 'monthly', monthlyFee: 0 }, 0.5), 0.1);
  assert.equal(fleetShare({ feeShare: 0.2 }, 0.5), 0.2);
  assert.equal(fleetShare({ feeShare: 0 }, 0.5), 0);
  assert.equal(fleetShare({ feeShare: 2 }, 0.5), 0.5);
  assert.equal(fleetShare({ feeShare: -1 }, 0.5), 0);
  assert.equal(fleetShare({ billingPlan: 'monthly', monthlyFee: 25, feeShare: 0.2 }, 0.5), 0);
  assert.equal(fleetShare({ closedAt: 1 }, 0.5), 0);
  assert.equal(fleetShare(null, 0.5), 0);
});

test('a job that cost nothing pays no fee; a job with no price known still does', () => {
  const job = (fare) => ({ status: 'completed', driverId: 'd1', paymentMethod: 'cash', fare });
  assert.equal(feeApplies(job({ total: 10 })), true);
  assert.equal(feeApplies(job({ total: '7.30' })), true);
  assert.equal(feeApplies(job({ total: 0 })), false);
  assert.equal(feeApplies(job({ total: 10, finalTotal: 0 })), false);
  assert.equal(feeApplies(job({ total: 0, finalTotal: 4 })), true);
  assert.equal(feeApplies(job(undefined)), true);
  assert.equal(feeApplies(job({})), true);
  assert.equal(feeApplies({ ...job({ total: 0 }), source: 'phone', bookedVia: 'national' }), false);
});
