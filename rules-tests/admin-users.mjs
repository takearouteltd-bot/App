// Super admins add and remove admins (addAdmin / removeAdmin, functions/adminUsers.js)
// against the emulators. Run like account-delete.mjs (see README).
import { initializeApp } from 'firebase/app';
import { getAuth, connectAuthEmulator, signInWithEmailAndPassword, createUserWithEmailAndPassword } from 'firebase/auth';
import { getFirestore, connectFirestoreEmulator, doc, getDoc, getDocs, collection } from 'firebase/firestore';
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
const enc = (v) => typeof v === 'boolean' ? { booleanValue: v } : typeof v === 'number' ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v })
  : v === null ? { nullValue: null } : Array.isArray(v) ? { arrayValue: { values: v.map(enc) } } : typeof v === 'object' ? { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, enc(x)])) } } : { stringValue: String(v) };
async function adminSet(path, data, mask = false) {
  const fields = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, enc(v)]));
  const r = await fetch(`${REST}/${path}${mask ? '?' + Object.keys(data).map((k) => 'updateMask.fieldPaths=' + k).join('&') : ''}`, { method: 'PATCH', headers: H, body: JSON.stringify({ fields }) });
  if (!r.ok) throw new Error(await r.text());
}
const exists = async (path) => (await fetch(`${REST}/${path}`, { headers: H })).ok;
const adminGet = async (path) => (await (await fetch(`${REST}/${path}`, { headers: H })).json()).fields || {};
// Firestore REST values back to plain JS.
const dec = (v) => v == null ? v : 'stringValue' in v ? v.stringValue : 'integerValue' in v ? Number(v.integerValue) : 'doubleValue' in v ? v.doubleValue
  : 'booleanValue' in v ? v.booleanValue : 'nullValue' in v ? null : 'timestampValue' in v ? v.timestampValue
  : 'arrayValue' in v ? (v.arrayValue.values || []).map(dec) : 'mapValue' in v ? Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, dec(x)])) : v;
const plain = async (path) => Object.fromEntries(Object.entries(await adminGet(path)).map(([k, v]) => [k, dec(v)]));
let steps = 0;
const step = (s) => { steps += 1; console.log('•', s); };
const setPassword = async (email, password) => {
  const users = await (await fetch(`http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/projects/${PROJECT}/accounts:query`, { method: 'POST', headers: H, body: '{}' })).json();
  const u = users.userInfo.find((x) => x.email === email);
  await fetch(`http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/projects/${PROJECT}/accounts:update`, { method: 'POST', headers: H, body: JSON.stringify({ localId: u.localId, password }) });
  return u.localId;
};

const S = mk('super'), N = mk('new'), D = mk('driver'), O = mk('owner');
const sup = await createUserWithEmailAndPassword(S.auth, 'super@test.dev', 'secret123');
await adminSet(`admins/${sup.user.uid}`, { isActive: true, role: 'super_admin', displayName: 'Super', email: 'super@test.dev' });
await adminSet('config/app', { currency: 'GBP' });

step('a super admin adds a new admin by email: a login is made for them');
const added = await S.call('addAdmin', { email: 'New.Person@Test.dev', name: 'New Person', role: 'admin' });
assert.equal(added.newLogin, true);
let rec = await plain(`admins/${added.uid}`);
assert.equal(rec.isActive, true); assert.equal(rec.role, 'admin'); assert.equal(rec.email, 'new.person@test.dev'); assert.equal(rec.createdBy, 'super@test.dev');

step('the new admin signs in and is an admin, but cannot add or remove admins');
await setPassword('new.person@test.dev', 'newpass1');
await signInWithEmailAndPassword(N.auth, 'new.person@test.dev', 'newpass1');
await getDocs(collection(N.db, 'admins'));
await assert.rejects(N.call('addAdmin', { email: 'x@test.dev', name: 'X' }), /super admin/);
await assert.rejects(N.call('removeAdmin', { uid: sup.user.uid }), /super admin/);

step('bad input is refused');
await assert.rejects(S.call('addAdmin', { email: 'not-an-email', name: 'X' }), /email/);
await assert.rejects(S.call('addAdmin', { email: 'y@test.dev', name: '' }), /name/);

step('a driver\'s login or a fleet\'s staff login cannot be made an admin');
const drv = await createUserWithEmailAndPassword(D.auth, 'driver@test.dev', 'secret123');
await adminSet(`drivers/${drv.user.uid}`, { firstName: 'Dee', approved: true });
await assert.rejects(S.call('addAdmin', { email: 'driver@test.dev', name: 'Dee' }), /driver's login/);
const fleet = await S.call('createFleet', { name: 'Time Taxis', ownerName: 'Own', email: 'owner@test.dev', phone: '07700900001' });
assert.ok(fleet.fleetId);
await assert.rejects(S.call('addAdmin', { email: 'owner@test.dev', name: 'Own' }), /staff login/);

step('the role can be changed: made a super admin');
const up = await S.call('addAdmin', { email: 'new.person@test.dev', name: 'New Person', role: 'super_admin' });
assert.equal(up.updated, true); assert.equal(up.newLogin, false);
assert.equal((await plain(`admins/${added.uid}`)).role, 'super_admin');

step('nobody removes themselves');
await assert.rejects(S.call('removeAdmin', { uid: sup.user.uid }), /yourself/);
await assert.rejects(S.call('addAdmin', { email: 'super@test.dev', name: 'Super', role: 'admin' }), /your own super admin/);

step('a super admin removes another: off, kept on record, and locked out');
assert.deepEqual(await S.call('removeAdmin', { uid: added.uid }), { ok: true });
rec = await plain(`admins/${added.uid}`);
assert.equal(rec.isActive, false); assert.equal(rec.removedBy, 'super@test.dev');
await assert.rejects(S.call('removeAdmin', { uid: added.uid }), /already removed/);

step('with two super admins, either can remove the other, but never themselves');
const second = await S.call('addAdmin', { email: 'second@test.dev', name: 'Second', role: 'super_admin' });
await setPassword('second@test.dev', 'second1');
const S2 = mk('second');
await signInWithEmailAndPassword(S2.auth, 'second@test.dev', 'second1');
await assert.rejects(S2.call('addAdmin', { email: 'second@test.dev', name: 'Second', role: 'admin' }), /your own super admin/);
await S.call('removeAdmin', { uid: second.uid });
assert.equal((await plain(`admins/${second.uid}`)).isActive, false);
await assert.rejects(S2.call('removeAdmin', { uid: sup.user.uid }), /super admin/, 'a removed super admin can do nothing');

step('a removed admin can be brought back');
const back = await S.call('addAdmin', { email: 'new.person@test.dev', name: 'New Person', role: 'admin' });
assert.equal(back.restored, true);
rec = await plain(`admins/${added.uid}`);
assert.equal(rec.isActive, true); assert.equal(rec.removedAt, undefined);

console.log(`\nAll ${steps} steps passed`);
process.exit(0);
