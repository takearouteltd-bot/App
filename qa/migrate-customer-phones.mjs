#!/usr/bin/env node
/* One-off: moves phone customers' numbers off rides/{id}.customer into
   rideContacts/{rideId} (see functions/customerContact.js), so the driver
   on a job can no longer read them. The ride keeps the last three digits.

   Read-only unless run with --apply. Each ride's contact record and its
   masked customer are written in the same atomic batch, so a number is
   never lost between the two. Safe to run twice: rides already moved are
   skipped.

   Deploy the functions with customerContact.js first (the server then
   reads numbers from rideContacts), then run this.

   Run from the App folder, signed in with gcloud as an owner of the project:
     gcloud auth application-default login
     node qa/migrate-customer-phones.mjs --project takearoute-719df          # dry run
     node qa/migrate-customer-phones.mjs --project takearoute-719df --apply */
import { createRequire } from 'node:module';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const admin = require('firebase-admin');
const { isFullNumber, rideCustomer } = require('./customerContact.js');

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const projectId = arg('--project');
const apply = process.argv.includes('--apply');
if (!projectId) {
  console.error('Give --project <project-id>.');
  process.exit(1);
}
admin.initializeApp({ projectId });
const db = admin.firestore();

const rides = await db.collection('rides').where('source', '==', 'phone').get();
const todo = rides.docs.filter((d) => isFullNumber((d.data().customer || {}).phone));
console.log(`${rides.size} phone jobs, ${todo.length} still have the number on the ride.`);
if (!apply) {
  console.log('Dry run: nothing written. Add --apply to move them.');
  process.exit(0);
}

let done = 0;
for (let i = 0; i < todo.length; i += 200) {
  const batch = db.batch();
  for (const d of todo.slice(i, i + 200)) {
    const r = d.data();
    const c = r.customer;
    batch.set(db.collection('rideContacts').doc(d.id), {
      phone: c.phone,
      prevPhone: null,
      fleetId: typeof r.fleetId === 'string' ? r.fleetId : null,
      driverFleetId: typeof r.driverFleetId === 'string' ? r.driverFleetId : null,
      createdAt: (r.timestamps && r.timestamps.createdAt) || admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
    batch.update(d.ref, { customer: rideCustomer(c, c.phoneRev || 0) });
  }
  await batch.commit();
  done += Math.min(200, todo.length - i);
  console.log(`Moved ${done} of ${todo.length}`);
}
console.log('Done.');
