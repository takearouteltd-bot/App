"use strict";

/* ======================================
   ADDING AND REMOVING TAKEAROUTE ADMINS

   An admin is a sign-in with admins/{uid} {isActive: true}. Two roles:
     super_admin  everything, and adds or removes admins
     admin        everything else in the dashboard
   (firestore.rules: isAdmin, isSuperAdmin.) Only a super admin calls these.

   addAdmin     by email: the sign-in is created if there is none (the
                dashboard then emails them a link to choose a password),
                or an existing one is made an admin, or a removed admin is
                brought back, or an admin's role or name is changed. Not a
                driver's or fleet staff's sign-in: one login, one job.
   removeAdmin  turns the admin off (isActive false, kept for the record)
                and signs them out everywhere. Never yourself, and never
                the last active super admin.
   ====================================== */

const ROLES = ["admin", "super_admin"];
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const {TAKEN} = require("./staffLogins");
const {adminAllowed} = require("./twoStep");

module.exports = ({functions, admin, db}) => {
  const {HttpsError} = functions.https;
  const {FieldValue} = require("firebase-admin/firestore");
  const admins = db.collection("admins");
  const text = (v, max) => String(v === undefined || v === null ? "" : v)
      .trim().slice(0, max);

  /**
   * Throws unless the caller is an active super admin.
   * @param {Object} context Callable context.
   * @return {Promise<Object>} The caller's admin record.
   */
  async function assertSuperAdmin(context) {
    if (!context.auth) throw new HttpsError("unauthenticated", "Sign in.");
    const me = await adminAllowed(db, context, HttpsError) || {};
    if (me.role !== "super_admin") {
      throw new HttpsError("permission-denied",
          "Only a super admin can add or remove admins.");
    }
    return me;
  }

  const addAdmin = functions.https.onCall(async (data, context) => {
    const me = await assertSuperAdmin(context);
    const email = text(data && data.email, 120).toLowerCase();
    const name = text(data && data.name, 80);
    const role = ROLES.includes(data && data.role) ? data.role : "admin";
    if (!EMAIL.test(email)) {
      throw new HttpsError("invalid-argument", "Enter their email address.");
    }
    if (!name) throw new HttpsError("invalid-argument", "Enter their name.");

    // An existing account is checked below: a driver's or fleet's login is
    // refused with its own message, and any other account that is not
    // already an admin is refused (staffLogins.js).
    let user;
    let newLogin = false;
    try {
      user = await admin.auth().getUserByEmail(email);
    } catch (error) {
      if (error.code !== "auth/user-not-found") throw error;
      user = await admin.auth().createUser({email, displayName: name});
      newLogin = true;
    }
    if (user.uid === me.uid && role !== "super_admin") {
      throw new HttpsError("failed-precondition",
          "You can't take away your own super admin role.");
    }
    const [driver, manager, existing] = await Promise.all([
      db.collection("drivers").doc(user.uid).get(),
      db.collection("fleetManagers").doc(user.uid).get(),
      admins.doc(user.uid).get(),
    ]);
    if (driver.exists) {
      throw new HttpsError("already-exists",
          "That email is a driver's login. Use another email for the admin.");
    }
    if (manager.exists && manager.data().isActive === true) {
      throw new HttpsError("already-exists",
          "That email is a fleet's staff login. Use another email.");
    }
    if (!newLogin && !existing.exists) {
      throw new HttpsError("already-exists", TAKEN);
    }
    const was = existing.exists ? existing.data() : null;
    // New admins follow the "Require two-step sign-in" switch (twoStep.js).
    const security = await db.collection("config").doc("security").get();
    const requireTwoStep = security.exists &&
      security.data().adminTwoStep === true;
    if (was && was.isActive === true && was.role === "super_admin" &&
        role !== "super_admin") {
      await assertAnotherSuperAdmin(user.uid);
    }
    await admins.doc(user.uid).set(Object.assign({
      email, displayName: name, role, isActive: true, requireTwoStep,
      updatedAt: FieldValue.serverTimestamp(), updatedBy: me.email || me.uid,
      removedAt: FieldValue.delete(), removedBy: FieldValue.delete(),
    }, was ? {} : {
      createdAt: FieldValue.serverTimestamp(), createdBy: me.email || me.uid,
    }), {merge: true});
    console.log("addAdmin", user.uid, role, was ? "updated" : "added",
        "by", me.uid);
    return {uid: user.uid, newLogin, restored: Boolean(was &&
      was.isActive !== true), updated: Boolean(was && was.isActive === true)};
  });

  /**
   * Throws if turning this super admin off would leave none.
   * @param {string} uid The super admin being changed.
   * @return {Promise<void>}
   */
  async function assertAnotherSuperAdmin(uid) {
    const supers = await admins.where("role", "==", "super_admin")
        .where("isActive", "==", true).get();
    if (!supers.docs.some((d) => d.id !== uid)) {
      throw new HttpsError("failed-precondition",
          "There must always be at least one active super admin.");
    }
  }

  const removeAdmin = functions.https.onCall(async (data, context) => {
    const me = await assertSuperAdmin(context);
    const uid = text(data && data.uid, 128);
    if (!uid) throw new HttpsError("invalid-argument", "Choose an admin.");
    if (uid === me.uid) {
      throw new HttpsError("failed-precondition",
          "You can't remove yourself. Ask another super admin.");
    }
    const snap = await admins.doc(uid).get();
    if (!snap.exists || snap.data().isActive !== true) {
      throw new HttpsError("not-found", "That admin is already removed.");
    }
    if (snap.data().role === "super_admin") await assertAnotherSuperAdmin(uid);
    await snap.ref.update({isActive: false,
      removedAt: FieldValue.serverTimestamp(), removedBy: me.email || me.uid});
    // Signed out everywhere; the rules and server already refuse an
    // inactive admin on their next request.
    await admin.auth().revokeRefreshTokens(uid).catch((e) =>
      console.error("removeAdmin revoke", uid, e.message));
    console.log("removeAdmin", uid, "by", me.uid);
    return {ok: true};
  });

  return {functions: {addAdmin, removeAdmin}};
};
