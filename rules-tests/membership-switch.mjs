// The driver membership switched off and on for everyone
// (functions/membershipSwitch.js). Emulators only, same set-up as
// membership-grant.mjs (see README).
import { initializeApp } from 'firebase/app';
import { getAuth, connectAuthEmulator, createUserWithEmailAndPassword } from 'firebase/auth';
import { getFirestore, connectFirestoreEmulator, doc, updateDoc } from 'firebase/firestore';
import { getFunctions, connectFunctionsEmulator, httpsCallable } from 'firebase/functions';
import assert from 'node:assert/strict';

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
const enc = (v) => (v instanceof Date ? { timestampValue: v.toISOString() }
  : typeof v === 'boolean' ? { booleanValue: v } : typeof v === 'number' ? { integerValue: String(v) }
  : v === null ? { nullValue: null } : typeof v === 'object' ? { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, enc(x)])) } } : { stringValue: String(v) });
const adminSet = async (path, data) => {
  const r = await fetch(`${REST}/${path}`, { method: 'PATCH', headers: H, body: JSON.stringify({ fields: enc(data).mapValue.fields }) });
  if (!r.ok) throw new Error(await r.text());
};
const adminGet = async (path) => (await (await fetch(`${REST}/${path}`, { headers: H })).json()).fields || {};
const val = (f) => (f ? Object.values(f)[0] : undefined);
const sub = async (u) => (await adminGet(`drivers/${u}`)).subscription?.mapValue?.fields;
const step = (s) => console.log('•', s);
const waitFor = async (what, check) => {
  for (let i = 0; i < 60; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for: ${what}`);
};

const A = mk('admin');
const adm = await createUserWithEmailAndPassword(A.auth, 'admin@test.dev', 'secret123');
await adminSet(`admins/${adm.user.uid}`, { isActive: true, role: 'super_admin' });
await adminSet('config/app', { currency: 'GBP', subscription: { monthlyPrice: 25, weeklyPrice: 0, graceDays: 3 } });

const users = {};
for (const name of ['owes', 'paid', 'fleet', 'granted', 'pending', 'none', 'later']) {
  const c = mk(name);
  users[name] = { c, uid: (await createUserWithEmailAndPassword(c.auth, `${name}@test.dev`, 'secret123')).user.uid };
}
const id = (n) => users[n].uid;
const OWES = { status: 'active', tier: 'monthly', amount: 25, paymentMethod: 'wallet_deduction', debtAmount: 25, lastPaidAt: null, graceUntil: null, autoRenew: true };
const PAID = { status: 'past_due', tier: 'monthly', amount: 25, paymentMethod: 'wallet_deduction', debtAmount: 10, lastPaidAt: new Date('2026-11-01T10:00:00Z'), graceUntil: new Date('2026-12-30T10:00:00Z'), autoRenew: true };
await adminSet(`drivers/${id('owes')}`, { approved: true, onboardingComplete: true, status: 'offline', subscription: OWES });
await adminSet(`drivers/${id('paid')}`, { approved: true, onboardingComplete: true, status: 'offline', subscription: PAID });
await adminSet(`drivers/${id('fleet')}`, { approved: true, onboardingComplete: true, status: 'offline', subscription: { status: 'active', paymentMethod: 'fleet', fleetId: 'f1' } });
await adminSet(`drivers/${id('granted')}`, { approved: true, onboardingComplete: true, status: 'offline' });
await adminSet(`drivers/${id('pending')}`, { approved: false, onboardingComplete: true, status: 'offline', subscription: OWES });
await adminSet(`drivers/${id('none')}`, { approved: true, onboardingComplete: true, status: 'offline' });
await adminSet(`drivers/${id('later')}`, { approved: false, onboardingComplete: true, status: 'offline' });
await A.call('adminSetDriverMembership', { driverId: id('granted'), granted: true });

step('membership on: owing the first month stops them going online');
await assert.rejects(updateDoc(doc(users.owes.c.db, 'drivers', id('owes')), { status: 'online' }));

step('switched OFF: every own-plan approved driver is free');
await adminSet('config/app', { currency: 'GBP', subscription: { enabled: 0, monthlyPrice: 25, weeklyPrice: 0, graceDays: 3 } });
await waitFor('owes made free', async () => val((await sub(id('owes')))?.grantReason) === 'membership_off');
await waitFor('none made free', async () => val((await sub(id('none')))?.grantReason) === 'membership_off');
let s = await sub(id('owes'));
assert.equal(val(s.paymentMethod), 'admin_granted'); assert.equal(val(s.status), 'active');
assert.equal(Number(val(s.debtAmount)), 0); assert.equal(val(s.nextBillingDate), null);
await updateDoc(doc(users.owes.c.db, 'drivers', id('owes')), { status: 'online' });
await waitFor('paid made free', async () => val((await sub(id('paid')))?.grantReason) === 'membership_off');
const kept = (await adminGet(`drivers/${id('paid')}`)).subscriptionBeforeOff?.mapValue?.fields;
assert.equal(Number(val(kept.debtAmount)), 10, 'old debt set aside, not wiped');

step('left alone: fleet pays, admin-granted, not approved');
assert.equal(val((await sub(id('fleet'))).paymentMethod), 'fleet');
assert.equal(val((await sub(id('granted'))).grantReason), undefined);
assert.equal(val((await sub(id('pending'))).paymentMethod), 'wallet_deduction');

step('a driver cannot edit the plan kept for later');
await assert.rejects(updateDoc(doc(users.paid.c.db, 'drivers', id('paid')), { 'subscriptionBeforeOff.debtAmount': 0 }));
step('an admin cannot take one driver off it while it is switched off');
await assert.rejects(A.call('adminSetDriverMembership', { driverId: id('owes'), granted: false }), /switched off/);

step('a driver approved later gets it free when they press Activate');
await adminSet(`drivers/${id('later')}`, { approved: true, onboardingComplete: true, status: 'offline' });
const r = await users.later.c.call('activateDriverMembership', { tier: 'monthly' });
assert.equal(r.free, true); assert.equal(r.alreadyActive, true);
assert.equal(val((await sub(id('later'))).grantReason), 'membership_off');
step('a fleet-paid driver pressing Activate keeps their fleet');
await users.fleet.c.call('activateDriverMembership', {});
assert.equal(val((await sub(id('fleet'))).paymentMethod), 'fleet');

step('switched back ON: own plans come back, billed from now');
await adminSet('config/app', { currency: 'GBP', subscription: { enabled: 1, monthlyPrice: 25, weeklyPrice: 0, graceDays: 3 } });
await waitFor('paid restored', async () => val((await sub(id('paid')))?.paymentMethod) === 'wallet_deduction');
s = await sub(id('paid'));
assert.equal(Number(val(s.debtAmount)), 10, 'debt for months they drove comes back');
assert.equal(val(s.status), 'active');
assert.ok(new Date(val(s.nextBillingDate)).getTime() <= Date.now() + 1000);
await waitFor('owes restored', async () => val((await sub(id('owes')))?.paymentMethod) === 'wallet_deduction');
s = await sub(id('owes'));
assert.equal(Number(val(s.debtAmount)), 0, 'a first month never paid is dropped');
assert.equal((await adminGet(`drivers/${id('owes')}`)).subscriptionBeforeOff, undefined);
await waitFor('none back to no plan', async () => (await sub(id('none'))) === undefined);
await waitFor('later back to no plan', async () => (await sub(id('later'))) === undefined);
assert.equal(val((await sub(id('granted'))).paymentMethod), 'admin_granted', 'one-by-one free membership stays');
console.log('membership-switch: all passed');
process.exit(0);
