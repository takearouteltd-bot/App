// utils/notifications.js
// Push notifications on the phone.
//
// The phone's FCM registration token is saved to pushTokens/{uid}, and Cloud
// Functions send through Firebase Cloud Messaging (admin.messaging()). This
// does not depend on the Expo account that owns the project.
//
// The token comes from @react-native-firebase/messaging on both platforms.
// expo-notifications' getDevicePushTokenAsync() gives a raw APNs token on
// iOS, which admin.messaging() rejects, so every iPhone send failed and the
// token was pruned. Permission is still asked through expo-notifications,
// which also owns the Android channels and the tap handling.
//
// iOS still needs an APNs key in Firebase (Project settings, Cloud Messaging)
// before anything is delivered.
//
// Channels (Android sets sound and importance per channel, not per message):
//   job-ring      new job offers. Rising three-note chime, vibration. Replaces
//                 "job-offers" (same reason as below: a channel's sound is
//                 fixed once the phone has made it).
//   job-offers    older job channel, kept for pushes from older servers.
//                 Replaces "job-alerts": Android never lets an app change a
//                 channel's sound once the phone has created it, so phones
//                 that made "job-alerts" before the chime was bundled rang
//                 silently for good. A new id gets a fresh channel.
//   trip-updates  driver arrived, ride cancelled, and similar.
//   messages      chat and support replies.
//   general       announcements from TakeARoute.
//   job-offer-buttons  silent copy of an offer alert with Accept / Decline
//                 (made in utils/offerAlerts.js).
import { AppState, Platform, Vibration } from 'react-native';
import { createAudioPlayer, setAudioModeAsync } from 'expo-audio';
import * as Notifications from 'expo-notifications';
import * as Device from 'expo-device';
import { signOut } from 'firebase/auth';
import { arrayRemove, arrayUnion, doc, getDoc, serverTimestamp, setDoc } from 'firebase/firestore';
import { getMessaging, getToken, onMessage, registerDeviceForRemoteMessages } from '@react-native-firebase/messaging';
import { auth, db } from '../config/firebase';
import { alertTagFor, dismissOfferAlerts, notificationData } from './offerAlerts';

// Show notifications while the app is open too.
// iOS shows a push that arrives while the app is open through this handler.
// A job offer (or follow-on offer) is already rung by the driver home screen
// (ringForNewJob) or the follow-on pop-up, so showing the push as well would
// ring twice. Android filters the same two types in showPushesWhileOpen.
const RUNG_IN_APP = ['job_offer', 'follow_on_offer'];

function pushType(notification) {
  return notificationData(notification).type || null;
}

Notifications.setNotificationHandler({
  handleNotification: async (notification) => {
    const quiet = Platform.OS === 'ios' &&
      isRemotePush(notification) &&
      RUNG_IN_APP.includes(pushType(notification));
    return {
      shouldShowBanner: !quiet,
      shouldShowList: !quiet,
      shouldPlaySound: !quiet,
      shouldSetBadge: false,
    };
  },
});

// Only pushes from the server are hidden; the app's own local job alert is
// scheduled while it is in the background and must still show.
function isRemotePush(notification) {
  return notification?.request?.trigger?.type === 'push';
}

let channelsReady = false;

const JOB_VIBRATION = [0, 800, 400, 800, 400, 800, 400, 800];

export async function ensureChannels() {
  if (Platform.OS !== 'android' || channelsReady) return;
  await Notifications.deleteNotificationChannelAsync('job-alerts').catch(() => {});
  await Notifications.setNotificationChannelAsync('job-ring', {
    name: 'New job offers',
    description: 'Rings when a new job is offered to you.',
    importance: Notifications.AndroidImportance.MAX,
    sound: 'job_ring.wav',
    vibrationPattern: JOB_VIBRATION,
    enableVibrate: true,
    lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
    bypassDnd: false,
  });
  await Notifications.setNotificationChannelAsync('job-offers', {
    name: 'New job offers',
    description: 'Rings when a new job is offered to you.',
    importance: Notifications.AndroidImportance.MAX,
    sound: 'job_alert.wav',
    vibrationPattern: JOB_VIBRATION,
    enableVibrate: true,
    lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
    bypassDnd: false,
  });
  await Notifications.setNotificationChannelAsync('trip-updates', {
    name: 'Trip updates',
    description: 'Driver arrived, ride cancelled and other trip changes.',
    importance: Notifications.AndroidImportance.HIGH,
    vibrationPattern: [0, 300, 200, 300],
  });
  await Notifications.setNotificationChannelAsync('messages', {
    name: 'Messages',
    description: 'Chat during a trip and replies from support.',
    importance: Notifications.AndroidImportance.HIGH,
  });
  await Notifications.setNotificationChannelAsync('general', {
    name: 'News from TakeARoute',
    importance: Notifications.AndroidImportance.DEFAULT,
  });
  channelsReady = true;
}

// This phone's FCM registration token, or null when there is none (simulator,
// or iOS before APNs registration succeeds). One code path for both platforms
// so register and unregister always agree on which token they mean.
// This phone's token as last saved to the account.
let savedToken = null;

async function getPushToken() {
  if (!Device.isDevice) return null;
  const messaging = getMessaging();
  if (Platform.OS === 'ios') {
    await registerDeviceForRemoteMessages(messaging);
  }
  const token = await getToken(messaging);
  return token || null;
}

// Asks permission once, then saves this phone's token against the user.
// Safe to call on every sign-in; it does nothing on simulators.
export async function registerForPushNotifications(uid) {
  try {
    if (!uid || !Device.isDevice) return null;
    await ensureChannels();

    const current = await Notifications.getPermissionsAsync();
    let status = current.status;
    if (status !== 'granted') {
      const asked = await Notifications.requestPermissionsAsync();
      status = asked.status;
    }
    if (status !== 'granted') return null;

    const token = await getPushToken();
    if (!token) return null;
    savedToken = token;

    await setDoc(
      doc(db, 'pushTokens', uid),
      {
        tokens: arrayUnion(token),
        platform: Platform.OS,
        tokenType: 'fcm',
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );
    return token;
  } catch (error) {
    console.log('Push registration error:', error);
    return null;
  }
}

/* Removes this phone's token so the person genuinely stops receiving pushes.
   sendPush() reads pushTokens/{uid}, so with no token there is nothing to send
   to. Turning notifications "off" in a settings screen has to do this — a flag
   the server never reads is just a switch that lies. */
export async function unregisterPushNotifications(uid) {
  try {
    if (!uid) return false;
    // The token saved at sign-in covers a sign-out on a bad connection.
    const token = (await getPushToken().catch(() => null)) || savedToken;
    if (token) {
      await setDoc(
        doc(db, 'pushTokens', uid),
        { tokens: arrayRemove(token), updatedAt: serverTimestamp() },
        { merge: true }
      );
    }
    // No token at all: leave the list alone. Clearing it took the pushes
    // away from every other phone signed in to this account (a shared
    // driver account lost its job alerts when one phone signed out offline).
    return true;
  } catch (error) {
    console.log('Push unregister error:', error);
    return false;
  }
}

/* Signs out properly: this phone's token is removed from the account first,
   so the next person to sign in on the phone does not keep receiving the
   previous account's job alerts, trip updates and messages. Every sign-out
   in the app goes through here. */
export async function signOutEverywhere() {
  const uid = auth.currentUser?.uid;
  if (uid) await unregisterPushNotifications(uid);
  await signOut(auth);
}

// Whether this phone currently has a token saved against the account.
export async function hasPushToken(uid) {
  try {
    if (!uid) return false;
    const snap = await getDoc(doc(db, 'pushTokens', uid));
    const tokens = snap.exists() ? snap.data().tokens || [] : [];
    return tokens.length > 0;
  } catch (error) {
    return false;
  }
}

// Android hands a push that arrives while the app is open to
// @react-native-firebase/messaging instead of showing it, so job offers and
// trip updates came in silently whenever the app was on screen. This shows
// each one on its own channel, which plays that channel's sound (the job
// chime for offers). iOS shows foreground pushes itself. Returns a cleanup.
export function showPushesWhileOpen() {
  if (Platform.OS !== 'android' || !Device.isDevice) return () => {};
  return onMessage(getMessaging(), async (message) => {
    try {
      const note = message?.notification;
      if (!note?.title && !note?.body) return;
      // The driver home screen sees the job itself and rings for it
      // (ringForNewJob), so showing the push too would ring twice.
      if (message?.data?.type === 'job_offer') return;
      // Same for a follow-on offer: it pops up on whatever screen the driver
      // has open (components/FollowOnPopup.jsx) and chimes there.
      if (message?.data?.type === 'follow_on_offer') return;
      await ensureChannels();
      await Notifications.scheduleNotificationAsync({
        content: {
          title: note.title || 'TakeARoute',
          body: note.body || '',
          data: message.data || {},
        },
        trigger: { channelId: note.android?.channelId || 'general' },
      });
    } catch (error) {
      console.log('Foreground push error:', error);
    }
  });
}

/* Rings and vibrates for a job that has just appeared on the driver's
   screen. Called by the driver home screen for every new offer, so the
   driver hears it whether or not the push arrived (the push only goes to
   drivers who were online and nearby when the passenger booked).

   With the app open, the tune plays from the app itself and loops until the
   job is taken, declined or gone (at most RING_MS). A notification sound
   only rang the first time: Android quietens repeat alerts from one app
   that arrive close together. In the background a notification rings on
   the job-ring channel instead. */
const RING_MS = 30000;
let ringPlayer = null;
let ringTimer = null;

export function stopJobRing() {
  clearTimeout(ringTimer);
  ringTimer = null;
  Vibration.cancel();
  try {
    ringPlayer?.pause();
    ringPlayer?.seekTo(0);
  } catch (error) {
    // Not critical.
  }
}

async function playRing() {
  if (!ringPlayer) {
    await setAudioModeAsync({ playsInSilentMode: true, interruptionModeAndroid: 'duckOthers' }).catch(() => {});
    ringPlayer = createAudioPlayer(require('../assets/sounds/job_ring.wav'));
    ringPlayer.loop = true;
  }
  stopJobRing();
  ringPlayer.play();
  ringTimer = setTimeout(stopJobRing, RING_MS);
}

/* A short ring, not the 30 second loop: for a follow-on job offered while
   a passenger is on board (components/FollowOnCard.jsx). */
export async function ringBriefly(ms = 4000) {
  try {
    Vibration.vibrate([0, 400, 200, 400]);
    if (AppState.currentState !== 'active') return;
    await playRing();
    clearTimeout(ringTimer);
    ringTimer = setTimeout(stopJobRing, ms);
  } catch (error) {
    console.log('Ring error:', error);
  }
}

export async function ringForNewJob(ride) {
  try {
    Vibration.vibrate(JOB_VIBRATION);
    if (AppState.currentState === 'active') {
      await playRing();
      return;
    }
    await ensureChannels();
    // Take down the last job alert so this one rings as a new one.
    await clearJobAlerts();
    const pickup = ride?.pickupLocation?.address || 'a nearby pickup';
    // Under the same id as the server's push for this job, so the two are
    // one alert, with Accept / Decline (utils/offerAlerts.js).
    const tag = alertTagFor('job_offer', ride?.id);
    await Notifications.scheduleNotificationAsync({
      ...(tag ? { identifier: tag } : {}),
      content: {
        title: 'New job offer',
        body: `Pickup at ${pickup}.`,
        sound: 'job_ring.wav',
        data: { type: 'job_offer', rideId: ride?.id || '', ...(tag ? { alertTag: tag } : {}) },
        categoryIdentifier: 'job_offer',
      },
      trigger: Platform.OS === 'android' ? { channelId: 'job-ring' } : null,
    });
  } catch (error) {
    console.log('Job ring error:', error);
  }
}

// Clears job alerts still showing, e.g. after the driver accepts a job.
// The server's pushes too (Android names those by their tag, offer_...).
export async function clearJobAlerts() {
  stopJobRing();
  await dismissOfferAlerts('job_offer', null);
}

/* What a tapped notification carries, plus tapAction: which button was
   pressed (Notifications.DEFAULT_ACTION_IDENTIFIER for the alert itself).
   iPhone pushes carry their data only in trigger.payload, so before this
   every tapped iPhone push arrived with no type and opened the home tab. */
function tapData(response) {
  return {
    ...notificationData(response?.notification),
    tapAction: response?.actionIdentifier || Notifications.DEFAULT_ACTION_IDENTIFIER,
  };
}

// Calls onOpen(data) when the person taps a notification while the app is
// running or in the background.
export function onNotificationOpened(onOpen) {
  const sub = Notifications.addNotificationResponseReceivedListener((response) => {
    onOpen(tapData(response));
  });
  return () => sub.remove();
}

// The notification that launched the app from cold, if any. Cleared once
// read, so the same tap is never acted on twice.
export async function takeLaunchNotification() {
  try {
    const response = await Notifications.getLastNotificationResponseAsync();
    if (!response) return null;
    await Notifications.clearLastNotificationResponseAsync().catch(() => {});
    return tapData(response);
  } catch (error) {
    return null;
  }
}
