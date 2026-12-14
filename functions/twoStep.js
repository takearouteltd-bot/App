"use strict";

/* ======================================
   TWO-STEP SIGN-IN FOR ADMINS (authenticator app)

   Firebase Identity Platform, TOTP factor (Google Authenticator and the
   like). Each admin sets it up in the dashboard (Settings > You >
   Account). A super admin then turns on "Require two-step sign-in"
   (setAdminTwoStep): every active admin record gets requireTwoStep true
   and config/security.adminTwoStep is set. From then on an admin whose
   sign-in did not include a code is refused here (adminAllowed), in
   firestore.rules / storage.rules isAdmin(), and by the dashboard.

   addAdmin (adminUsers.js) copies the switch onto new admins, who set up
   their app on their first sign-in. A super admin can reset a lost
   authenticator (resetAdminTwoStep); that admin sets it up again on their
   next password sign-in.

   Fleet staff are not covered: they keep password sign-in (user, 14 Dec
   2026).
   ====================================== */

const TWO_STEP_NEEDED =
  "Sign out, then sign in again with the code from your authenticator app.";

/**
 * Whether this admin record and ID token pass the two-step rule.
 * @param {Object} record admins/{uid} data.
 * @param {Object} token Decoded ID token (context.auth.token).
 * @return {boolean}
 */
function twoStepOk(record, token) {
  if (!record || record.requireTwoStep !== true) return true;
  const fb = (token && token.firebase) || {};
  return Boolean(fb.sign_in_second_factor);
}

/**
 * The caller's admin record when they are an active admin who passes the
 * two-step rule; null when they are not an admin. Throws when they are an
 * admin who still has to sign in with a code.
 * @param {Object} db Firestore.
 * @param {Object} context Callable context.
 * @param {Function} HttpsError functions.https.HttpsError.
 * @return {Promise<Object|null>}
 */
async function adminAllowed(db, context, HttpsError) {
  if (!context.auth) return null;
  const snap = await db.collection("admins").doc(context.auth.uid).get();
  const record = snap.exists ? snap.data() : null;
  if (!record || record.isActive !== true) return null;
  if (!twoStepOk(record, context.auth.token)) {
    throw new HttpsError("permission-denied", TWO_STEP_NEEDED);
  }
  return Object.assign({uid: context.auth.uid}, record);
}

/**
 * The callable functions.
 * @param {Object} deps {functions, admin, db}
 * @return {{functions: Object}}
 */
function twoStepFunctions({functions, admin, db}) {
  const {HttpsError} = functions.https;
  const {FieldValue} = require("firebase-admin/firestore");
  const admins = db.collection("admins");
  const securityRef = db.collection("config").doc("security");

  /**
   * Throws unless the caller is an active admin (optionally super admin)
   * who passes the two-step rule.
   * @param {Object} context Callable context.
   * @param {boolean} superOnly Super admins only.
   * @return {Promise<Object>} The caller's admin record.
   */
  async function caller(context, superOnly) {
    if (!context.auth) throw new HttpsError("unauthenticated", "Sign in.");
    const me = await adminAllowed(db, context, HttpsError);
    if (!me) throw new HttpsError("permission-denied", "Admins only.");
    if (superOnly && me.role !== "super_admin") {
      throw new HttpsError("permission-denied",
          "Only a super admin can do this.");
    }
    return me;
  }

  /**
   * Whether this sign-in has a second step set up.
   * @param {string} uid Auth uid.
   * @return {Promise<boolean>}
   */
  async function enrolled(uid) {
    const user = await admin.auth().getUser(uid).catch(() => null);
    const factors = user && user.multiFactor ?
      user.multiFactor.enrolledFactors || [] : [];
    return factors.length > 0;
  }

  const adminTwoStepStatus = functions.https.onCall(async (data, context) => {
    await caller(context, false);
    const [list, security] = await Promise.all([
      admins.where("isActive", "==", true).get(), securityRef.get()]);
    const rows = await Promise.all(list.docs.map(async (d) => ({
      uid: d.id, enrolled: await enrolled(d.id),
      required: d.data().requireTwoStep === true,
    })));
    return {
      required: security.exists && security.data().adminTwoStep === true,
      admins: rows,
    };
  });

  const setAdminTwoStep = functions.https.onCall(async (data, context) => {
    const me = await caller(context, true);
    const on = Boolean(data && data.on === true);
    const list = await admins.where("isActive", "==", true).get();
    if (on) {
      const fb = context.auth.token.firebase || {};
      if (!fb.sign_in_second_factor) {
        throw new HttpsError("failed-precondition",
            "Set up your own authenticator app, then sign out and sign in " +
            "again with its code before turning this on.");
      }
      const missing = [];
      for (const d of list.docs) {
        if (!(await enrolled(d.id))) {
          missing.push(d.data().displayName || d.data().email || d.id);
        }
      }
      if (missing.length) {
        throw new HttpsError("failed-precondition",
            `Not set up yet: ${missing.join(", ")}. Every admin needs ` +
            "their authenticator app first, or they would be locked out.");
      }
    }
    const batch = db.batch();
    list.docs.forEach((d) => batch.update(d.ref, {requireTwoStep: on}));
    batch.set(securityRef, {adminTwoStep: on,
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: me.email || me.uid}, {merge: true});
    await batch.commit();
    console.log("setAdminTwoStep", on, "by", me.uid);
    return {ok: true, required: on};
  });

  const resetAdminTwoStep = functions.https.onCall(async (data, context) => {
    const me = await caller(context, true);
    const uid = String((data && data.uid) || "").trim().slice(0, 128);
    if (!uid) throw new HttpsError("invalid-argument", "Choose an admin.");
    if (uid === me.uid) {
      throw new HttpsError("failed-precondition",
          "You can't reset your own. Ask another super admin.");
    }
    const snap = await admins.doc(uid).get();
    if (!snap.exists) throw new HttpsError("not-found", "No such admin.");
    await admin.auth().updateUser(uid, {multiFactor: {enrolledFactors: null}});
    // Signed out everywhere; they set up a new app on their next sign-in.
    await admin.auth().revokeRefreshTokens(uid).catch((e) =>
      console.error("resetAdminTwoStep revoke", uid, e.message));
    console.log("resetAdminTwoStep", uid, "by", me.uid);
    return {ok: true};
  });

  return {functions: {adminTwoStepStatus, setAdminTwoStep, resetAdminTwoStep}};
}

module.exports = {twoStepOk, adminAllowed, twoStepFunctions, TWO_STEP_NEEDED};
