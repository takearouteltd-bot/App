import "./config/firebase";
import "react-native-gesture-handler";
import React, { useState, useEffect, useRef, useCallback } from "react";
import { LogBox, View } from "react-native";
import { Text } from "./components/ui/Text";
import { NavigationContainer, createNavigationContainerRef } from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { auth, db } from "./config/firebase";
import { doc, onSnapshot, setDoc, serverTimestamp } from "firebase/firestore";
import { onAuthStateChanged } from "firebase/auth";

import AuthStack from "./navigation/AuthStack";
import RiderNavigator from "./navigation/RiderNavigator";
import DriverNavigator from "./navigation/DriverNavigator";
import { StripeProvider } from "@stripe/stripe-react-native";
import SplashScreen from "./Splash/SplashScreen";
import { AlertHost } from "./components/ui/alert";
import AppErrorBoundary from "./components/AppErrorBoundary";
import FollowOnPopup from "./components/FollowOnPopup";
import DestinationChangePopup from "./components/DestinationChangePopup";
import ComingSoonPill from "./components/ComingSoonPill";
import UpdatePrompt from "./components/UpdatePrompt";
import { installGlobalErrorLogging } from "./utils/errorLog";
import { confirmDeleteAccount } from "./utils/deleteAccount";
import * as NativeSplash from "expo-splash-screen";
import { startAppConfigSync } from "./utils/appConfig";
import { startFacebookAds } from "./utils/facebookAds";
import {
  registerForPushNotifications,
  onNotificationOpened,
  showPushesWhileOpen,
  takeLaunchNotification,
  signOutEverywhere,
} from "./utils/notifications";
import { COLORS, SPACE, TYPE, Button } from './components/ui/kit';
import { ACCEPT, answeredInBackground } from "./utils/offerAlerts";

const Stack = createNativeStackNavigator();

// Lets a notification tap navigate from outside any screen.
const navigationRef = createNavigationContainerRef();
// Errors are logged with the screen they happened on (utils/errorLog.js).
const currentScreen = () => {
  try {
    return navigationRef.isReady() ? navigationRef.getCurrentRoute()?.name || null : null;
  } catch (e) {
    return null;
  }
};
installGlobalErrorLogging(currentScreen);

// Keep the native launch screen up until our own splash has drawn over it;
// Splash/SplashScreen hides it. Without this it vanished on the first frame
// and showed white before the JS splash appeared.
NativeSplash.preventAutoHideAsync().catch(() => {});

LogBox.ignoreLogs([
  "Uncaught Error in snapshot listener",
  "permission-denied",
  "Missing or insufficient permissions",
]);

/* Where a tapped notification should take the person, by the `type` the
   Cloud Functions put in every push and the role they are signed in as.
   Anything unknown, or a mismatch of role, opens the home tab, which resumes
   a live ride by itself. */
function routeForNotification(data, role) {
  const type = data?.type;
  if (role === "driver") {
    const tab = (name, params) => ["DriverNavigator", { screen: "DriverTabs", params: { screen: name, params } }];
    if (type === "report" && data.reportId) {
      return tab("Account", { screen: "ReportDetail", params: { reportId: data.reportId, role: "driver" } });
    }
    if (type === "announcement") return tab("Account", { screen: "Inbox", params: { role: "driver" } });
    if (type === "fleet_chat" || type === "fleet_message") return tab("Account", { screen: "OfficeChat" });
    if (type === "change_request") return tab("Account", { screen: "DriverPersonalInformation" });
    if (type === "membership") return tab("Membership");
    if (type === "payout" || type === "tip") return tab("Earnings", { screen: "EarningsScreen" });
    // A booked job given to them, changed or taken off them.
    if (type === "booked_job") return tab("Home", { screen: "DriverBookedJobs" });
    // Accept pressed on a job offer alert: the home screen takes the job as
    // soon as it is on its list (acceptAt makes a second press a new ask).
    if (type === "job_offer" && data.tapAction === ACCEPT && data.rideId) {
      return tab("Home", { screen: "DriverHome", params: { acceptJobId: data.rideId, acceptAt: Date.now() } });
    }
    // job_offer, trip, chat and anything else: the driver home resumes the
    // current job and shows new offers.
    return tab("Home", { screen: "DriverHome" });
  }
  if (role === "rider") {
    const tab = (name, params) => ["RiderNavigator", { screen: "RiderTabs", params: { screen: name, params } }];
    if (type === "report" && data.reportId) {
      return tab("Profile", { screen: "ReportDetail", params: { reportId: data.reportId, role: "rider" } });
    }
    if (type === "announcement") return tab("Profile", { screen: "Inbox", params: { role: "rider" } });
    if (type === "counter_offer" && data.rideId) {
      return tab("Home", { screen: "RideRequest", params: { rideId: data.rideId } });
    }
    if (type === "chat" && data.rideId) {
      // A chat push only exists once a driver is assigned; the tracking screen
      // hands over to the in-progress screen by itself.
      return tab("Home", { screen: "RideTracking", params: { rideId: data.rideId } });
    }
    // Extra miles to approve or dispute: the finished trip's screen, which
    // has the Approve / Dispute card (functions/destinationChange.js).
    if (type === "extended_trip" && data.rideId) {
      return tab("Home", { screen: "RiderRideCompleted", params: { rideId: data.rideId } });
    }
    // trip updates and anything else: the home screen shows the live ride.
    return tab("Home", { screen: "HomeScreen" });
  }
  return null;
}

/* A tap about the ride already on screen changes nothing: that screen is
   live. Navigating anyway popped the passenger back to the home map, or
   stacked a second copy of the job screen (with its own listeners) on top
   of the one the driver was using. */
const DRIVER_JOB_SCREENS = ["DriverRideInProgress", "RideToDropoff", "ChatScreen"];
const RIDER_RIDE_SCREENS = ["RideRequest", "RideTracking", "RideInProgress", "RiderRideCompleted", "ChatScreen"];
function alreadyThere(data, role) {
  const current = navigationRef.getCurrentRoute();
  if (!current) return false;
  const type = data?.type;
  if (role === "driver") {
    // A follow-on offer pops up over any screen (components/
    // FollowOnPopup.jsx); a tap from outside the trip screens goes home,
    // which resumes the trip screen with the pop-up over it.
    return DRIVER_JOB_SCREENS.includes(current.name) &&
      ["job_offer", "trip", "chat", "follow_on_offer"].includes(type);
  }
  if (role === "rider") {
    return RIDER_RIDE_SCREENS.includes(current.name) &&
      !!data?.rideId && current.params?.rideId === data.rideId;
  }
  return false;
}

export default function App() {
  const [initializing, setInitializing] = useState(true);
  const [signedIn, setSignedIn] = useState(false);
  const [userRole, setUserRole] = useState(null);
  const [riderOnboardingStatus, setRiderOnboardingStatus] = useState("not_started");
  const [driverOnboardingStatus, setDriverOnboardingStatus] = useState(null);
  // Set from the admin dashboard (Users > Block account).
  const [isBlocked, setIsBlocked] = useState(false);
  // Why, and whether the driver's fleet (rather than TakeARoute) did it.
  const [blockInfo, setBlockInfo] = useState(null);
  // Bumped on sign-out so the sign-in flow starts again from the first screen.
  const [authEpoch, setAuthEpoch] = useState(0);
  const [navReady, setNavReady] = useState(false);
  // Bumped by "Back to start" after a screen error, to rebuild navigation.
  const [navEpoch, setNavEpoch] = useState(0);
  // The screen on show, so the follow-on pop-up keeps off the trip screen
  // (which shows the offer itself).
  const [routeName, setRouteName] = useState(null);

  // Latest role for the notification handler, which lives outside React's
  // render cycle; and a tap that arrived before the app was ready to act.
  const roleRef = useRef(null);
  const pendingTap = useRef(null);
  const launchTapChecked = useRef(false);

  useEffect(() => {
    let unsubscribeUserDoc = null;
    let unsubscribeRoleDoc = null;
    let watchedRole = null;
    // Which account this phone's push token has been saved for.
    let pushRegisteredFor = null;

    const stopRoleDoc = () => {
      if (unsubscribeRoleDoc) {
        unsubscribeRoleDoc();
        unsubscribeRoleDoc = null;
      }
      watchedRole = null;
    };

    // The role record (riders/{uid} or drivers/{uid}) is watched live, so a
    // block, an approval or a finished sign-up step takes effect at once
    // instead of on the next launch.
    const watchRoleDoc = (uid, role) => {
      stopRoleDoc();
      const collection = role === "rider" ? "riders" : "drivers";
      unsubscribeRoleDoc = onSnapshot(
        doc(db, collection, uid),
        (snap) => {
          const data = snap.exists() ? snap.data() : null;
          setIsBlocked(data?.blocked === true);
          setBlockInfo(data?.blocked === true ? { reason: data.blockedReason || '', byFleet: Boolean(data.blockedByFleet), fleetName: data.fleetName || '', kind: data.blockedKind || '', removedFrom: data.removedFromFleetName || '' } : null);

          if (role === "rider") {
            if (!data || !data.fullName) {
              setRiderOnboardingStatus("profile");
            } else if (!data.locationEnabled) {
              setRiderOnboardingStatus("location");
            } else {
              setRiderOnboardingStatus("complete");
            }
          } else if (!data || !data.onboardingComplete) {
            setDriverOnboardingStatus("onboarding");
          } else if (data.onboardingStatus === "rejected") {
            setDriverOnboardingStatus("rejected");
          } else if (!data.approved) {
            setDriverOnboardingStatus("pending");
          } else {
            setDriverOnboardingStatus("complete");
          }
          setInitializing(false);
        },
        (error) => {
          // Sign-out races the listener; nothing to do.
          if (error.code !== "permission-denied") console.error("Role doc snapshot error:", error);
          setInitializing(false);
        }
      );
    };

    const unsubscribeAuth = onAuthStateChanged(auth, (user) => {
      // Clean up previous listeners
      if (unsubscribeUserDoc) {
        unsubscribeUserDoc();
        unsubscribeUserDoc = null;
      }
      stopRoleDoc();
      pushRegisteredFor = null;

      if (!user) {
        setSignedIn(false);
        setIsBlocked(false);
        setUserRole(null);
        roleRef.current = null;
        setDriverOnboardingStatus(null);
        setRiderOnboardingStatus("not_started");
        setAuthEpoch((n) => n + 1);
        setInitializing(false);
        return;
      }

      const uid = user.uid;
      setSignedIn(true);

      // Load admin settings (currency, prices, limits) once signed in.
      startAppConfigSync();

      unsubscribeUserDoc = onSnapshot(
        doc(db, "users", uid),
        (snap) => {
          if (!snap.exists()) {
            // An account whose record never got written (sign-up interrupted
            // offline, or an old orphaned login). Create it and let the
            // person pick how they use the app; merge, so a role written in
            // the meantime is kept.
            setDoc(
              doc(db, "users", uid),
              {
                email: user.email || null,
                phoneNumber: user.phoneNumber || null,
                role: null,
                createdAt: serverTimestamp(),
                authProvider: user.providerData?.[0]?.providerId || "unknown",
              },
              { merge: true }
            ).catch((error) => console.log("Could not create user record:", error));
            stopRoleDoc();
            setUserRole(null);
            roleRef.current = null;
            setIsBlocked(false);
            setInitializing(false);
            return;
          }

          const role = snap.data().role === "driver" ? "driver" : snap.data().role === "rider" ? "rider" : null;
          setUserRole(role);
          roleRef.current = role;

          if (!role) {
            stopRoleDoc();
            setIsBlocked(false);
            setInitializing(false);
            return;
          }

          // Save this phone for push notifications (job offers, trip updates,
          // messages) once there is a role to send them for. Asks permission
          // the first time.
          if (pushRegisteredFor !== uid) {
            pushRegisteredFor = uid;
            registerForPushNotifications(uid);
          }

          // The users record changes for other reasons too (updatedAt); only
          // start a new watch when the role itself changes.
          if (watchedRole !== role) {
            watchRoleDoc(uid, role);
            watchedRole = role;
          }
        },
        (error) => {
          if (error.code === "permission-denied") {
            console.log("User doc listener: permission denied");
            return;
          }
          console.error("User doc snapshot error:", error);
          setInitializing(false);
        }
      );
    });

    return () => {
      unsubscribeAuth();
      if (unsubscribeUserDoc) unsubscribeUserDoc();
      stopRoleDoc();
    };
  }, []);

  // Belt and braces: whatever renders first, the native splash must not be
  // left covering the app.
  useEffect(() => {
    if (!initializing) NativeSplash.hideAsync().catch(() => {});
  }, [initializing]);

  // Facebook ads measurement: starts once the app is on screen, because the
  // iPhone "Allow tracking?" question can only show over a visible app.
  useEffect(() => {
    if (initializing) return;
    const t = setTimeout(() => { startFacebookAds(); }, 1000);
    return () => clearTimeout(t);
  }, [initializing]);

  /* ---------------- notification taps ---------------- */

  // Acts on a tapped notification, or keeps it until the app can.
  const openFromNotification = useCallback((data) => {
    if (!data) return;
    // Accept / No thanks pressed on an offer alert: answered where the
    // driver is, without moving them (utils/offerAlerts.js).
    if (answeredInBackground(data)) return;
    const role = roleRef.current;
    if (!navigationRef.isReady() || !role) {
      pendingTap.current = data;
      return;
    }
    if (alreadyThere(data, role)) return;
    const target = routeForNotification(data, role);
    if (target) navigationRef.navigate(...target);
  }, []);

  useEffect(() => onNotificationOpened(openFromNotification), [openFromNotification]);
  useEffect(() => showPushesWhileOpen(), []);

  // Once navigation and the role are both ready: the tap that launched the
  // app from cold, then any tap that arrived while it was still loading.
  useEffect(() => {
    if (!navReady || !userRole || initializing) return;
    let cancelled = false;
    (async () => {
      if (!launchTapChecked.current) {
        launchTapChecked.current = true;
        const data = await takeLaunchNotification();
        if (cancelled) return;
        if (data) pendingTap.current = data;
      }
      const data = pendingTap.current;
      pendingTap.current = null;
      if (data) openFromNotification(data);
    })();
    return () => {
      cancelled = true;
    };
  }, [navReady, userRole, initializing, openFromNotification]);

  if (initializing) {
    return <SplashScreen />;
  }

  if (isBlocked) {
    return (
      <View style={{ flex: 1, backgroundColor: COLORS.surface, alignItems: "center", justifyContent: "center", padding: SPACE[7] }}>
        <Text style={[TYPE.title, { textAlign: "center", marginBottom: SPACE[3] }]}>
          Account suspended
        </Text>
        <Text style={[TYPE.body, { color: COLORS.muted, textAlign: "center", marginBottom: SPACE[6] }]}>
          {blockInfo?.kind === 'fleet_removed'
            ? /has closed$/.test(blockInfo.reason || '') ? `${blockInfo.reason}, so this driver account is suspended. Please contact TakeARoute.` : `${blockInfo.removedFrom || 'Your fleet'} removed you, so this driver account is suspended. Only ${blockInfo.removedFrom || 'your fleet'} can reinstate it. To drive with your own car, for another fleet or for TakeARoute, delete this account below and register again.`
            : <>
              {blockInfo?.byFleet
                ? `${blockInfo.fleetName || 'Your fleet'} has suspended your account for breaking the terms and conditions.`
                : 'Your TakeARoute account has been suspended for breaking the terms and conditions.'}
              {blockInfo?.reason ? ` Reason: ${blockInfo.reason}.` : ''}
              {blockInfo?.byFleet
                ? ' Please speak to your fleet.'
                : ' Please email support@takearoute.ltd if you think this is a mistake.'}
            </>}
        </Text>
        <Button title="Sign out" variant="dark" onPress={() => signOutEverywhere().catch(() => {})} />
        <Text
          accessibilityRole="button"
          onPress={() => confirmDeleteAccount()}
          style={[TYPE.body, { color: COLORS.red, marginTop: SPACE[5], textAlign: "center" }]}
        >
          Delete my account
        </Text>
        <AlertHost />
      </View>
    );
  }

  return (
    <StripeProvider
      publishableKey="pk_live_51T4pF7REPqWRLyvftXlZAED5bv5rrFjSh9MQle6LfToqYzspQzy5DDNZy8gU7fG2ilbj9UGhHAexEP5feYj9QW3p00AaGLzXVu"
    >
      <AppErrorBoundary getScreen={currentScreen} onReset={() => setNavEpoch((n) => n + 1)}>
      <NavigationContainer
        key={navEpoch}
        ref={navigationRef}
        onReady={() => {
          setNavReady(true);
          setRouteName(currentScreen());
        }}
        onStateChange={() => setRouteName(currentScreen())}
      >
        <Stack.Navigator screenOptions={{ headerShown: false }}>
          {!userRole && (
            // Signed in but no role chosen yet (the record was created but the
            // person closed the app): straight to the choice, not a second
            // sign-in. Remounted on sign-out so it starts at the first screen.
            <Stack.Screen name="Auth" key={`auth-${authEpoch}`}>
              {(props) => (
                <AuthStack
                  {...props}
                  initialRouteName={signedIn ? "SelectUserType" : "Landing"}
                  setUserRole={setUserRole}
                  setRiderOnboardingStatus={setRiderOnboardingStatus}
                  setDriverOnboardingStatus={setDriverOnboardingStatus}
                />
              )}
            </Stack.Screen>
          )}

          {userRole === "rider" && (
            <Stack.Screen name="RiderNavigator">
              {(props) => (
                <RiderNavigator
                  {...props}
                  onboardingStatus={riderOnboardingStatus}
                  setOnboardingStatus={setRiderOnboardingStatus}
                />
              )}
            </Stack.Screen>
          )}

          {userRole === "driver" && (
            <Stack.Screen name="DriverNavigator">
              {(props) => (
                <DriverNavigator
                  {...props}
                  onboardingStatus={driverOnboardingStatus}
                  setOnboardingStatus={setDriverOnboardingStatus}
                />
              )}
            </Stack.Screen>
          )}
        </Stack.Navigator>
      </NavigationContainer>
      {userRole === "driver" && auth.currentUser?.uid ? (
        <FollowOnPopup driverId={auth.currentUser.uid} routeName={routeName} />
      ) : null}
      {/* The passenger asking to go somewhere else, over any screen. */}
      {userRole === "driver" && auth.currentUser?.uid ? (
        <DestinationChangePopup driverId={auth.currentUser.uid} />
      ) : null}
      {/* The dashboard's banner, passengers and drivers, while switched on. */}
      {userRole ? <ComingSoonPill /> : null}
      {/* "A new version is ready", for older apps, while switched on. */}
      {userRole ? <UpdatePrompt /> : null}
      </AppErrorBoundary>
      <AlertHost />
    </StripeProvider>
  );
}
