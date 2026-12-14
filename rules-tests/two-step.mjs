// Admins' two-step sign-in (functions/twoStep.js, firestore.rules isAdmin)
// against the emulators. Run like admin-users.mjs (see README).
//
// The emulators accept unsigned ID tokens, so a sign-in "with the code from
// the app" is the admin's own emulator token with firebase.sign_in_second_factor
// added, the claim Firebase sets after a real second step.
import { initializeApp } from 'firebase/app';
import { getAuth, connectAuthEmulator, signInWithEmailAndPassword, createUserWithEmailAndPassword } from 'firebase/auth';
import { getFirestore, connectFirestoreEmulator, doc, getDoc, getDocs, setDoc, collection } from 'firebase/firestore';
import { getFunctions, connectFunctionsEmulator, httpsCallable } from 'firebase/functions';
import assert from 'node:assert/strict';

const PROJECT = 'demo-tar';
const mk = (name, mockUserToken) => {
  const app = initializeApp({ projectId: PROJECT, apiKey: 'fake', authDomain: 'x' }, name);
  const auth = getAuth(app); connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  const db = getFirestore(app); connectFirestoreEmulator(db, '127.0.0.1', 8080, mockUserToken ? { mockUserToken } : undefined);
  const fn = getFunctions(app, 'us-central1'); connectFunctionsEmulator(fn, '127.0.0.1', 5001);
  return { auth, db, call: (n, d) => httpsCallable(fn, n)(d).then((r) => r.data) };
};
const REST = `http://127.0.0.1:8080/v1/projects/${PROJECT}/databases/(default)/documents`;
const H = { Authorization: 'Bearer owner', 'Content-Type': 'application/json' };
const enc = (v) => typeof v === 'boolean' ? { booleanValue: v } : typeof v === 'number' ? { integerValue: String(v) } : { stringValue: String(v) };
async function adminSet(path, data) {
  const fields = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, enc(v)]));
  const r = await fetch(`${REST}/${path}`, { method: 'PATCH', headers: H, body: JSON.stringify({ fields }) });
  if (!r.ok) throw new Error(await r.text());
}
const field = async (path, key) => {
  const f = ((await (await fetch(`${REST}/${path}`, { headers: H })).json()).fields || {})[key];
  return f ? ('booleanValue' in f ? f.booleanValue : f.stringValue) : undefined;
};
let steps = 0;
const step = (s) => { steps += 1; console.log('•', s); };

const AUTH = `http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/projects/${PROJECT}`;
const setPassword = async (email, password) => {
  const users = await (await fetch(`${AUTH}/accounts:query`, { method: 'POST', headers: H, body: '{}' })).json();
  const u = users.userInfo.find((x) => x.email === email);
  await fetch(`${AUTH}/accounts:update`, { method: 'POST', headers: H, body: JSON.stringify({ localId: u.localId, password }) });
  return u.localId;
};
// Gives a sign-in a second step (the emulator only offers text-message ones,
// which count the same: any enrolled factor).
const enrol = async (uid) => {
  const r = await fetch(`${AUTH}/accounts:update`, { method: 'POST', headers: H,
    body: JSON.stringify({ localId: uid, mfa: { enrollments: [{ mfaEnrollmentId: `mfa-${uid}`, phoneInfo: '+447700900' + String(100 + Math.floor(Math.random() * 800)), displayName: 'Phone' }] } }) });
  if (!r.ok) throw new Error(await r.text());
};

// The same person's token, as if they had also typed their code.
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const withCode = async (auth) => {
  const token = await auth.currentUser.getIdToken(true);
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
  claims.firebase = { ...claims.firebase, sign_in_second_factor: 'phone' };
  return { token: `${b64({ alg: 'none', typ: 'JWT' })}.${b64(claims)}.`, claims };
};
const callAs = async (token, name, data = {}) => {
  const r = await fetch(`http://127.0.0.1:5001/${PROJECT}/us-central1/${name}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ data }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
};
const dbWithCode = (name, claims) => mk(name, { ...claims, sub: claims.user_id }).db;

const S = mk('super'), A = mk('admin');
const sup = await createUserWithEmailAndPassword(S.auth, 'super@test.dev', 'secret123');
await adminSet(`admins/${sup.user.uid}`, { isActive: true, role: 'super_admin', displayName: 'Super', email: 'super@test.dev' });
const adm = await createUserWithEmailAndPassword(A.auth, 'admin@test.dev', 'secret123');
await adminSet(`admins/${adm.user.uid}`, { isActive: true, role: 'admin', displayName: 'Ada', email: 'admin@test.dev' });
await adminSet('config/app', { currency: 'GBP' });

step('before anything is switched on, password-only admins work as today');
let status = await S.call('adminTwoStepStatus');
assert.equal(status.required, false);
assert.equal(status.admins.length, 2);
assert.ok(status.admins.every((a) => a.enrolled === false));
await getDocs(collection(A.db, 'admins'));

step('the switch cannot be turned on from a password-only sign-in');
await assert.rejects(S.call('setAdminTwoStep', { on: true }), /sign in again with its code/);

step('nor while any admin has no authenticator app (they would be locked out)');
// Both stay signed in from before they set up a second step.
await enrol(sup.user.uid);
const s2 = await withCode(S.auth);
await assert.rejects(callAs(s2.token, 'setAdminTwoStep', { on: true }), /Not set up yet: Ada/);

step('a plain admin cannot turn it on');
await enrol(adm.user.uid);
const a2 = await withCode(A.auth);
await assert.rejects(callAs(a2.token, 'setAdminTwoStep', { on: true }), /super admin/);

step('once everyone is set up, a super admin signed in with a code turns it on');
assert.deepEqual(await callAs(s2.token, 'setAdminTwoStep', { on: true }), { ok: true, required: true });
assert.equal(await field(`admins/${adm.user.uid}`, 'requireTwoStep'), true);
assert.equal(await field(`admins/${sup.user.uid}`, 'requireTwoStep'), true);
assert.equal(await field('config/security', 'adminTwoStep'), true);
status = await callAs(s2.token, 'adminTwoStepStatus');
assert.equal(status.required, true);
assert.ok(status.admins.every((a) => a.enrolled && a.required));

step('now a password-only admin is refused by the rules and the server');
await assert.rejects(getDocs(collection(A.db, 'admins')), /permission/i);
await assert.rejects(setDoc(doc(A.db, 'config', 'app'), { currency: 'GBP' }), /permission/i);
await assert.rejects(A.call('adminTwoStepStatus'), /authenticator app/);
step('but can still read their own admin record (the dashboard checks it)');
assert.equal((await getDoc(doc(A.db, 'admins', adm.user.uid))).data().requireTwoStep, true);

step('the same admin signed in with a code gets everything back');
const aDb = dbWithCode('admin-code', a2.claims);
await getDocs(collection(aDb, 'admins'));
await setDoc(doc(aDb, 'config', 'app'), { currency: 'GBP' }, { merge: true });
assert.equal((await callAs(a2.token, 'adminTwoStepStatus')).required, true);

step('nobody writes config/security directly, not even a super admin with a code');
await assert.rejects(setDoc(doc(dbWithCode('super-code', s2.claims), 'config', 'security'), { adminTwoStep: false }), /permission/i);

step('new admins added while it is on must use two-step too');
const added = await callAs(s2.token, 'addAdmin', { email: 'new@test.dev', name: 'Newt', role: 'admin' });
assert.equal(await field(`admins/${added.uid}`, 'requireTwoStep'), true);

step('a super admin resets a lost authenticator, but not their own');
await assert.rejects(callAs(s2.token, 'resetAdminTwoStep', { uid: sup.user.uid }), /your own/);
await assert.rejects(callAs(a2.token, 'resetAdminTwoStep', { uid: sup.user.uid }), /super admin/);
assert.deepEqual(await callAs(s2.token, 'resetAdminTwoStep', { uid: adm.user.uid }), { ok: true });
status = await callAs(s2.token, 'adminTwoStepStatus');
assert.equal(status.admins.find((a) => a.uid === adm.user.uid).enrolled, false);

step('turning it off lets password-only admins back in');
assert.deepEqual(await callAs(s2.token, 'setAdminTwoStep', { on: false }), { ok: true, required: false });
assert.equal(await field(`admins/${adm.user.uid}`, 'requireTwoStep'), false);
await signInWithEmailAndPassword(A.auth, 'admin@test.dev', 'secret123');
await getDocs(collection(A.db, 'admins'));
assert.equal((await A.call('adminTwoStepStatus')).required, false);

console.log(`\nAll ${steps} steps passed`);
process.exit(0);
