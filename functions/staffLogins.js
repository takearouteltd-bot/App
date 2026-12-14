/* Logins made by an admin or a fleet owner for someone else: admins
   (adminUsers.js addAdmin), fleet owners (fleet.js createFleet) and fleet
   operators (fleet.js addFleetOperator).

   An email that already has a TakeARoute account is refused, unless that
   account is already this kind of staff (the caller says, mayReuse). Taking
   any existing account would hand it staff powers while someone else may
   hold its password (anyone can sign up in the app with an email they do
   not own), and the set-password link would let the fleet owner into a
   passenger's or driver's account (audit 13 Dec 2026, H2, H4). */

const TAKEN = "That email already has a TakeARoute account (the passenger " +
  "or driver app). Use another email for this login.";

/**
 * The login for a new staff member: a new account, or an existing one the
 * caller allows.
 * @param {Object} deps {admin, HttpsError}.
 * @param {string} email Lower-case email.
 * @param {string} name Display name for a new account.
 * @param {function(Object): Promise<boolean>} mayReuse Whether an existing
 *     account (Firebase user record) may be used.
 * @return {Promise<{user: Object, newLogin: boolean}>}
 */
async function staffLogin({admin, HttpsError}, email, name, mayReuse) {
  let user = null;
  try {
    user = await admin.auth().getUserByEmail(email);
  } catch (error) {
    if (error.code !== "auth/user-not-found") throw error;
  }
  if (!user) {
    return {user: await admin.auth().createUser({email, displayName: name}),
      newLogin: true};
  }
  if (!(await mayReuse(user))) throw new HttpsError("already-exists", TAKEN);
  return {user, newLogin: false};
}

module.exports = {staffLogin, TAKEN};
