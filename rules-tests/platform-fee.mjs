// TakeARoute's platform fee (functions/platformFee.js) through the real
// rules and functions: charged once on completed app and National booking
// centre jobs (card or cash), never on a fleet's own jobs or cancelled ones;
// company drivers' fees on the fleet wallet; the owed limit, grace period,
// cash jobs stopped, paying by card, and the driver unable to clear it.
// Same set-up as driver-cancel (STRIPE_API_BASE=http://127.0.0.1:8999 in
// functions/.env.local, dummy Stripe secrets). Fake Stripe on :8999.
import { initializeApp } from 'firebase/app';
import { getAuth, connectAuthEmulator, createUserWithEmailAndPassword } from 'firebase/auth';
import { getFirestore, connectFirestoreEmulator, addDoc, arrayUnion, collection, doc, serverTimestamp, updateDoc } from 'firebase/firestore';
import { getFunctions, connectFunctionsEmulator, httpsCallable } from 'firebase/functions';
import assert from 'node:assert/strict';
import http from 'node:http';

const charges = [];
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const p = new URLSearchParams(body);
    if (req.url.startsWith('/v1/payment_intents') && req.method === 'POST') {
      if (p.get('payment_method') === 'pm_decline') {
        res.writeHead(402, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { type: 'card_error', code: 'card_declined', message: 'Your card was declined.' } }));
      }
      charges.push({ amount: Number(p.get('amount')), type: p.get('metadata[type]') });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ id: 'pi_fee_' + charges.length, object: 'payment_intent', amount: Number(p.get('amount')), status: 'succeeded' }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end('{}');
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
const enc = (v) => v instanceof Date ? { timestampValue: v.toISOString() }
  : typeof v === 'boolean' ? { booleanValue: v }
  : typeof v === 'number' ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v })
  : typeof v === 'string' ? { stringValue: v }
  : v === null ? { nullValue: null }
  : Array.isArray(v) ? { arrayValue: { values: v.map(enc) } }
  : { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, enc(x)])) } };
async function adminSet(path, data, mask = false) {
  const fields = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, enc(v)]));
  const q = mask ? '?' + Object.keys(data).map((k) => 'updateMask.fieldPaths=' + k).join('&') : '';
  const r = await fetch(`${REST}/${path}${q}`, { method: 'PATCH', headers: H, body: JSON.stringify({ fields }) });
  if (!r.ok) throw new Error(await r.text());
}
const adminGet = async (path) => (await (await fetch(`${REST}/${path}`, { headers: H })).json()).fields || null;
const list = async (path) => ((await (await fetch(`${REST}/${path}?pageSize=300`, { headers: H })).json()).documents || []);
const val = (f) => {
  if (!f) return undefined;
  if ('integerValue' in f) return Number(f.integerValue);
  if ('doubleValue' in f) return f.doubleValue;
  if ('nullValue' in f) return null;
  if ('mapValue' in f) return Object.fromEntries(Object.entries(f.mapValue.fields || {}).map(([k, x]) => [k, val(x)]));
  return f.stringValue ?? f.booleanValue ?? f.timestampValue;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, tries = 240) {
  for (let i = 0; i < tries; i++) {
    const got = await check();
    if (got) return got;
    await sleep(250);
  }
  throw new Error('Timed out waiting for ' + what);
}
let steps = 0;
const step = (s) => { steps += 1; console.log('•', s); };


const schedule = async (name) => {
  const pub = await fetch(`http://127.0.0.1:8085/v1/projects/${PROJECT}/topics/firebase-schedule-${name}:publish`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ data: Buffer.from('{}').toString('base64') }] }) });
  assert.ok(pub.ok, 'pubsub publish: ' + pub.status);
};
const wallet = async (id, col = 'driverWallets') => val((await adminGet(`${col}/${id}`))?.availableBalance) ?? 0;
const near = (a, b) => Math.abs(a - b) < 0.001;
const P = { latitude: 52.3069, longitude: -1.9492, address: 'Redditch Station, Redditch' };
const Q = { latitude: 52.3200, longitude: -1.9300, address: 'Headless Cross, Redditch' };
let n = 0;
// A job done by a driver: written as accepted, then completed (the trigger
// fires on the change to completed).
async function done(driverId, extra = {}, status = 'completed') {
  const id = `fee${++n}`;
  await adminSet(`rides/${id}`, { status: 'accepted', driverId, pickupLocation: P, dropoffLocation: Q, currency: 'GBP', fare: { total: 10 }, paymentMethod: 'cash', ...extra });
  await adminSet(`rides/${id}`, { status }, true);
  return id;
}
const feeOn = (rideId) => until(async () => val((await adminGet(`rides/${rideId}`))?.platformFee), 'fee on ' + rideId);
const noFee = async (rideId) => { await sleep(4000); assert.equal(val((await adminGet(`rides/${rideId}`))?.platformFee), undefined, 'no fee on ' + rideId); };

const DR = mk('driverFee');
const drv = (await createUserWithEmailAndPassword(DR.auth, 'fee-driver@test.dev', 'secret123')).user.uid;
await adminSet(`drivers/${drv}`, { approved: true, onboardingComplete: true, vehicleType: 'RouteMini', status: 'online', firstName: 'Fee' });
const company = 'feeDriverCo';
await adminSet(`drivers/${company}`, { approved: true, fleetId: 'fleetFee', fleetDriverType: 'company', firstName: 'Co' });

step('switched off: nothing is charged');
// Its own driver: the emulator can run a trigger late, after the next step
// has switched the fee on, and that must not move the main driver's wallet.
const off = 'feeDriverOff';
await adminSet(`drivers/${off}`, { approved: true, firstName: 'Off' });
await adminSet('config/app', { currency: 'GBP', platformFee: { enabled: 0, amount: 0.25, owedLimit: 1, graceDays: 7 } });
const offRide = await done(off);
await until(async () => val((await adminGet(`rides/${offRide}`))?.paymentStatus) === 'cash', 'completion handled');
await noFee(offRide);
assert.equal(await wallet(off), 0);

step('on: a cash app job takes 25p from the wallet, once, and records it');
await adminSet('config/app', { platformFee: { enabled: 1, amount: 0.25, owedLimit: 1, graceDays: 7 } }, true);
const c1 = await done(drv);
const f1 = await feeOn(c1);
assert.equal(f1.amount, 0.25); assert.equal(f1.chargedTo, 'driver_wallet');
assert.ok(near(await wallet(drv), -0.25));
assert.equal(val((await adminGet(`platformFees/${c1}`))?.source), 'app');
const txs = (await list(`driverWallets/${drv}/transactions`)).map((d) => val(d.fields.type));
assert.deepEqual(txs.filter((t) => t === 'platform_fee'), ['platform_fee']);
await adminSet(`rides/${c1}`, { status: 'accepted' }, true); await adminSet(`rides/${c1}`, { status: 'completed' }, true);
await sleep(2500); assert.ok(near(await wallet(drv), -0.25), 'completed again: still charged once');

step('a National booking centre cash job pays it; a fleet\'s own phone or account job, a cancelled job and a £0 job do not');
await feeOn(await done(drv, { source: 'phone', bookedVia: 'national', fleetId: 'desk' }));
assert.equal(val((await adminGet(`platformFees/fee${n}`))?.source), 'national_desk');
await noFee(await done(drv, { source: 'phone', fleetId: 'someFleet' }));
await noFee(await done(drv, { paymentMethod: 'fleet' }));
await noFee(await done(drv, {}, 'cancelled'));
// A job that ended at £0 (a test, say) pays nothing (INSTAXI, 23 Dec 2026).
await noFee(await done(drv, { source: 'phone', bookedVia: 'national', fleetId: 'desk', fare: { total: 0 } }));
assert.ok(near(await wallet(drv), -0.5));

step('a company driver\'s fee comes out of the fleet wallet');
const cc = await done(company);
assert.equal((await feeOn(cc)).chargedTo, 'fleet_wallet');
assert.ok(near(await wallet('fleetFee', 'fleetWallets'), -0.25));
assert.equal((await adminGet(`drivers/${company}`)).feeDebt, undefined, 'no grace for company drivers');

step('a fleet on a fixed monthly price: no fee for its company or self-employed drivers, on app or National booking centre jobs');
await adminSet('fleets/fleetFixed', { name: 'Fixed Cars', billingPlan: 'monthly', monthlyFee: 200 });
await adminSet('drivers/fixedCo', { approved: true, fleetId: 'fleetFixed', fleetDriverType: 'company', firstName: 'Fc' });
await adminSet('drivers/fixedSelf', { approved: true, fleetId: 'fleetFixed', fleetDriverType: 'self', firstName: 'Fs' });
await noFee(await done('fixedCo'));
await noFee(await done('fixedSelf'));
await noFee(await done('fixedSelf', { source: 'phone', bookedVia: 'national', fleetId: 'desk' }));
assert.equal(await wallet('fleetFixed', 'fleetWallets'), 0);
assert.equal(await wallet('fixedSelf'), 0);

step('a monthly price of 0 is no fixed price, and per driver is not either: the fee is charged');
await adminSet('fleets/fleetFixed', { monthlyFee: 0 }, true);
assert.equal((await feeOn(await done('fixedCo'))).chargedTo, 'fleet_wallet');
await adminSet('fleets/fleetFixed', { billingPlan: 'per_driver', monthlyFee: null }, true);
const before = await wallet('fleetFixed', 'fleetWallets');
const shared = await feeOn(await done('fixedSelf'));
assert.equal(shared.chargedTo, 'driver_wallet');

step('a self-employed driver pays the whole fee and their fleet gets its share: 10p, or what the admin set; none for a company driver');
assert.equal(shared.amount, 0.25); assert.equal(shared.fleetShare, 0.1); assert.equal(shared.shareFleetId, 'fleetFixed');
assert.ok(near(await wallet('fixedSelf'), -0.25), 'the driver pays the whole fee');
assert.ok(near(await wallet('fleetFixed', 'fleetWallets') - before, 0.1));
assert.ok((await list('fleetWallets/fleetFixed/transactions')).some((d) => val(d.fields.type) === 'fee_share'));
await adminSet('fleets/fleetFixed', { feeShare: 0.05 }, true);
assert.equal((await feeOn(await done('fixedSelf'))).fleetShare, 0.05);
await adminSet('fleets/fleetFixed', { feeShare: 0 }, true);
assert.equal((await feeOn(await done('fixedSelf'))).fleetShare, undefined);
await adminSet('fleets/fleetFixed', { feeShare: 0.1 }, true);
assert.equal((await feeOn(await done('fixedCo'))).fleetShare, undefined);

step('reaching the owed limit starts the grace period; the driver cannot clear it');
await feeOn(await done(drv)); await feeOn(await done(drv));
assert.ok(near(await wallet(drv), -1));
const debt = await until(async () => val((await adminGet(`drivers/${drv}`))?.feeDebt), 'grace started');
assert.equal(debt.blocked, false); assert.ok(new Date(debt.graceUntil).getTime() > Date.now() + 6 * 86400000);
await assert.rejects(updateDoc(doc(DR.db, 'drivers', drv), { feeDebt: null }), 'rules: the driver cannot clear it');

step('grace runs out: cash jobs stop');
await adminSet(`drivers/${drv}`, { feeDebt: { blocked: false, graceUntil: new Date(Date.now() - 60000) } }, true);
await schedule('enforcePlatformFees');
await until(async () => val((await adminGet(`drivers/${drv}`))?.feeDebt)?.blocked === true, 'blocked');

step('paying: no card, a declined card, then paid by card clears it and credits only what was owed');
await assert.rejects(DR.call('payPlatformFees', {}), /Add a card/);
await adminSet(`riders/${drv}`, { stripeCustomerId: 'cus_fee', defaultPaymentMethodId: 'pm_decline' });
await assert.rejects(DR.call('payPlatformFees', {}), /declined/);
await adminSet(`riders/${drv}`, { defaultPaymentMethodId: 'pm_good' }, true);
const paid = await DR.call('payPlatformFees', {});
assert.equal(paid.amount, 1); assert.equal(charges.at(-1).amount, 100); assert.equal(charges.at(-1).type, 'platform_fees');
assert.ok(near(await wallet(drv), 0), 'back to zero, nothing to withdraw');
await until(async () => (await adminGet(`drivers/${drv}`))?.feeDebt === undefined, 'cleared');
await assert.rejects(DR.call('payPlatformFees', {}), /Nothing is owed/);

step('a card job bringing the wallet back above the limit clears it too');
await feeOn(await done(drv)); await feeOn(await done(drv)); await feeOn(await done(drv)); await feeOn(await done(drv));
await until(async () => val((await adminGet(`drivers/${drv}`))?.feeDebt), 'grace again');
await adminSet(`driverWallets/${drv}`, { availableBalance: 5 }, true);
await until(async () => (await adminGet(`drivers/${drv}`))?.feeDebt === undefined, 'cleared by a card job');

fake.close();
console.log(`\nALL ${steps} PLATFORM FEE STEPS PASSED`);
process.exit(0);
