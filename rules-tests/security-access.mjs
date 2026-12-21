// Accounts and access (audit 13 Dec 2026, batch 2): staff logins never take
// an existing app account (H2, H4); a fleet cannot lift a TakeARoute
// suspension (H3); drivers cannot give themselves server fields (H5);
// change requests and document links are checked (H6, M11); driver contact
// changes refuse staff accounts (M1). Against the emulators (auth 9099,
// firestore 8080, functions 5001), project demo-tar. Run like
// admin-users.mjs (see README).
import { initializeApp } from 'firebase/app';
import { getAuth, connectAuthEmulator, signInWithEmailAndPassword, createUserWithEmailAndPassword } from 'firebase/auth';
import { getFirestore, connectFirestoreEmulator, doc, setDoc, updateDoc, addDoc, collection, serverTimestamp } from 'firebase/firestore';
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
const dec = (v) => { const [k, x] = Object.entries(v)[0]; return k === 'mapValue' ? Object.fromEntries(Object.entries(x.fields || {}).map(([a, b]) => [a, dec(b)])) : k === 'arrayValue' ? (x.values || []).map(dec) : k === 'integerValue' ? Number(x) : k === 'doubleValue' ? Number(x) : k === 'nullValue' ? null : x; };
async function adminSet(path, data, mask = false) {
  const fields = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, enc(v)]));
  const r = await fetch(`${REST}/${path}${mask ? '?' + Object.keys(data).map((k) => 'updateMask.fieldPaths=' + k).join('&') : ''}`, { method: 'PATCH', headers: H, body: JSON.stringify({ fields }) });
  if (!r.ok) throw new Error(await r.text());
}
async function adminGet(path) {
  const r = await fetch(`${REST}/${path}`, { headers: H });
  if (!r.ok) return null;
  return Object.fromEntries(Object.entries((await r.json()).fields || {}).map(([k, v]) => [k, dec(v)]));
}
const authApi = (path, body) => fetch(`http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/projects/${PROJECT}/${path}`, { method: 'POST', headers: H, body: JSON.stringify(body) }).then((r) => r.json());
async function setPassword(email, password) {
  const u = (await authApi('accounts:query', {})).userInfo.find((x) => x.email === email);
  await authApi('accounts:update', { localId: u.localId, password });
  return u.localId;
}
const step = (s) => console.log('•', s);
const denied = /permission/i;
const STORE = (uid, path) => `https://firebasestorage.googleapis.com/v0/b/takearoute-719df.firebasestorage.app/o/drivers%2F${uid}%2F${path}?alt=media&token=t1`;

const A = mk('admin'), O = mk('owner'), R = mk('rider'), D = mk('driver'), N = mk('newdriver');
const adm = await createUserWithEmailAndPassword(A.auth, 'super-sa@test.dev', 'secret123');
await adminSet(`admins/${adm.user.uid}`, { isActive: true, role: 'super_admin', email: 'super-sa@test.dev' });
await adminSet('config/app', { currency: 'GBP' });

// A passenger who signed up in the app with an email.
const rider = (await createUserWithEmailAndPassword(R.auth, 'rider-sa@test.dev', 'secret123')).user.uid;
await adminSet(`riders/${rider}`, { fullName: 'Rita Rider' });

step('H2/H4: an admin, a fleet or an operator is never made from an existing app account');
await assert.rejects(A.call('addAdmin', { email: 'rider-sa@test.dev', name: 'Rita' }), /already has a TakeARoute account/);
assert.equal(await adminGet(`admins/${rider}`), null);
await assert.rejects(A.call('createFleet', { name: 'Grab Cars', ownerName: 'G', email: 'rider-sa@test.dev', phone: '07700900601' }), /already has a TakeARoute account/);
const fleet = await A.call('createFleet', { name: 'Safe Cars', ownerName: 'S', email: 'owner-sa@test.dev', phone: '07700900602' });
assert.ok(fleet.passwordLink, 'a new owner login gets a set-password link');
await setPassword('owner-sa@test.dev', 'owner123');
await signInWithEmailAndPassword(O.auth, 'owner-sa@test.dev', 'owner123');
await assert.rejects(O.call('addFleetOperator', { email: 'rider-sa@test.dev', name: 'Rita' }), /already has a TakeARoute account/);
const op = await O.call('addFleetOperator', { email: 'op-sa@test.dev', name: 'Op' });
assert.ok(op.passwordLink);
// Adding the same operator again is fine, but no link to their account.
const again = await O.call('addFleetOperator', { email: 'op-sa@test.dev', name: 'Op' });
assert.equal(again.passwordLink, null);

step('H5: a new driver record cannot carry server fields or start online');
const drv = (await createUserWithEmailAndPassword(D.auth, 'driver-sa@test.dev', 'secret123')).user.uid;
for (const extra of [{ autoPayout: true }, { rating: 5 }, { ratingCount: 900 }, { feeDebt: 0 }, { status: 'online' },
  { subscriptionBeforeFleet: { status: 'active' } }, { onboardingStatus: 'approved' }, { blockedKind: 'fleet_removed' },
  { removedFromFleetId: fleet.fleetId }]) {
  await assert.rejects(setDoc(doc(D.db, 'drivers', drv), { firstName: 'Dan', ...extra }), denied, JSON.stringify(extra));
}
await setDoc(doc(D.db, 'drivers', drv), { firstName: 'Dan', status: 'offline' });
await assert.rejects(updateDoc(doc(D.db, 'drivers', drv), { autoPayout: true }), denied, 'autoPayout while applying');
// While applying, the driver fills in their own car; never their display name.
await updateDoc(doc(D.db, 'drivers', drv), { makeModel: 'Toyota Prius', registrationNumber: 'AB12 CDE', vehicleColor: 'Silver' });
await assert.rejects(updateDoc(doc(D.db, 'drivers', drv), { displayName: 'Danny' }), denied, 'displayName while applying');

step('M11: document links while applying must be the driver\'s own uploads');
await setDoc(doc(D.db, 'driverFiles', drv), { motUrl: STORE(drv, 'mot.jpg') });
await assert.rejects(setDoc(doc(D.db, 'driverFiles', drv), { insuranceUrl: 'https://evil.example/login' }, { merge: true }), denied);
await assert.rejects(setDoc(doc(D.db, 'driverFiles', drv), { insuranceUrl: STORE('someoneelse', 'ins.jpg') }, { merge: true }), denied);

step('H5: payouts only for an approved driver');
await adminSet(`driverWallets/${drv}`, { availableBalance: 100 });
await adminSet(`driverPrivate/${drv}`, { accountDetails: { sortCode: '000000', accountNumber: '12345678', accountHolder: 'Dan' } });
await assert.rejects(D.call('requestDriverPayout', { amount: 50 }), /approved/);

step('H6: change requests only name fields the app asks about, with the driver\'s own pending upload');
await adminSet(`drivers/${drv}`, { approved: true, onboardingComplete: true }, true);
const cr = (x) => addDoc(collection(D.db, 'changeRequests'), {
  driverId: drv, driverName: 'Dan', kind: 'detail', field: 'fullName', fieldLabel: 'Full name', currentValue: 'Dan',
  requestedValue: 'Dan Driver', fileUrl: null, note: '', status: 'pending', adminNote: '', createdAt: serverTimestamp(),
  decidedAt: null, decidedBy: null, ...x,
});
await cr({});
await cr({ kind: 'document', field: 'motUrl', fieldLabel: 'MOT', requestedValue: '2027-05-01', fileUrl: STORE(drv, 'pending%2Fmot_1.jpg'), note: 'expiryKey:mot' });
await cr({ kind: 'document', field: 'selfieUrl', fieldLabel: 'Profile photo', requestedValue: null, fileUrl: STORE(drv, 'pending%2Fselfie_1.jpg') });
for (const bad of [{ field: 'approved', requestedValue: 'true' }, { field: 'autoPayout' }, { status: 'approved' },
  { kind: 'document', field: 'motUrl', fileUrl: 'https://evil.example/mot' },
  { kind: 'document', field: 'motUrl', fileUrl: STORE(drv, 'mot.jpg') },
  { kind: 'document', field: 'subscription', fileUrl: STORE(drv, 'pending%2Fx.jpg') },
  { kind: 'document', field: 'motUrl', fileUrl: STORE(drv, 'pending%2Fmot_2.jpg'), note: 'expiryKey:subscription' },
  { adminNote: 'approved by me' }, { extra: 1 }]) {
  await assert.rejects(cr(bad), denied, JSON.stringify(bad));
}

step('Car and display name: only an admin changes them once the application is in');
for (const change of [{ registrationNumber: 'ZZ99 ZZZ' }, { vehicleRegistration: 'ZZ99 ZZZ' }, { makeModel: 'Mercedes S-Class' },
  { vehicleMake: 'Mercedes' }, { vehicleModel: 'S-Class' }, { vehicleColor: 'Gold' }, { displayName: 'Danny' },
  { selfieUrl: STORE(drv, 'other.jpg') }, { profileImage: STORE(drv, 'other.jpg') }]) {
  await assert.rejects(updateDoc(doc(D.db, 'drivers', drv), change), denied, JSON.stringify(change));
}
// A driver who joined before sign-up asked for the colour adds it once.
await adminSet(`drivers/${drv}`, { vehicleColor: '' }, true);
await assert.rejects(updateDoc(doc(D.db, 'drivers', drv), { vehicleColor: 'Gold', makeModel: 'Mercedes S-Class' }), denied);
await assert.rejects(updateDoc(doc(D.db, 'drivers', drv), { vehicleColor: 'x'.repeat(60) }), denied);
await updateDoc(doc(D.db, 'drivers', drv), { vehicleColor: 'Silver' });
await assert.rejects(updateDoc(doc(D.db, 'drivers', drv), { vehicleColor: 'Gold' }), denied);
// Their own settings still save.
await updateDoc(doc(D.db, 'drivers', drv), { cashJobs: false });
await updateDoc(doc(A.db, 'drivers', drv), { makeModel: 'Skoda Octavia', registrationNumber: 'CD34 EFG', vehicleColor: 'Black', displayName: 'Danny' });
assert.equal((await adminGet(`drivers/${drv}`)).displayName, 'Danny');

step('H3: a blocked driver cannot join a fleet');
await adminSet(`drivers/${drv}`, { blocked: true, blockedReason: 'TakeARoute review', blockedByFleet: null }, true);
await assert.rejects(D.call('requestFleetJoin', { code: fleet.joinCode }), /suspended/);

step('H3: removing a company driver keeps TakeARoute\'s suspension, and the fleet cannot reinstate them');
const d2 = (await createUserWithEmailAndPassword(N.auth, 'driver2-sa@test.dev', 'secret123')).user.uid;
await adminSet(`drivers/${d2}`, { firstName: 'Ed', approved: true, onboardingComplete: true, status: 'offline', fleetId: fleet.fleetId,
  fleetName: 'Safe Cars', fleetDriverType: 'company', blocked: true, blockedReason: 'TakeARoute review', blockedByFleet: null });
await O.call('removeFleetDriver', { driverId: d2 });
let d2doc = await adminGet(`drivers/${d2}`);
assert.equal(d2doc.blocked, true); assert.equal(d2doc.blockedReason, 'TakeARoute review');
assert.equal(d2doc.blockedKind, undefined);
await assert.rejects(O.call('reinstateFleetDriver', { driverId: d2 }), /not waiting to be reinstated/);
// The driver cannot dress the suspension up as the fleet's either.
await assert.rejects(updateDoc(doc(N.db, 'drivers', d2), { blockedKind: 'fleet_removed', blockedByFleet: fleet.fleetId }), denied);
await assert.rejects(updateDoc(doc(N.db, 'drivers', d2), { removedFromFleetId: 'another-fleet' }), denied);
await assert.rejects(updateDoc(doc(N.db, 'drivers', d2), { onboardingStatus: 'approved' }), denied);
// Even if the record said so, a block by TakeARoute is not the fleet's to lift.
await adminSet(`drivers/${d2}`, { blockedKind: 'fleet_removed', removedFromFleetId: fleet.fleetId }, true);
await assert.rejects(O.call('reinstateFleetDriver', { driverId: d2 }), /not waiting to be reinstated/);
d2doc = await adminGet(`drivers/${d2}`);
assert.equal(d2doc.blocked, true);

step('M1: driver contact changes refuse staff logins');
await adminSet(`drivers/${adm.user.uid}`, { firstName: 'Super', onboardingComplete: true });
await assert.rejects(A.call('saveDriverContact', { driverId: adm.user.uid, email: 'mine@evil.example' }), /staff login/);
const opUid = op.uid;
await adminSet(`drivers/${opUid}`, { firstName: 'Op', onboardingComplete: true, fleetId: fleet.fleetId });
await assert.rejects(O.call('saveDriverContact', { driverId: opUid, phone: '07700900999' }), /staff login/);

console.log('ALL SECURITY ACCESS CHECKS PASSED');
process.exit(0);
