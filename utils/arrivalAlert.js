// utils/arrivalAlert.js
// "You've arrived" alerts over Google Maps.
//
// On a job the driver navigates in Google Maps, and Google Maps never hands
// back to the app on arrival. Drivers then forgot "I've arrived" (the
// passenger is not told, and the waiting time does not start) or "Complete
// trip" (the job stays open). So while a job screen is waiting for one of
// those taps, the background location task (utils/driverLocation.js) passes
// each fix here, and when the car comes within ARRIVAL_RADIUS_M of the
// pickup, or of the destination, an alert is shown over the map. Tapping it
// opens the app on the job screen (App.js: type "trip" goes to the job).
//
// - Only while the app is in the background: on screen, the driver already
//   sees the job.
// - Once per job and leg, and only after the car has been seen well away
//   from the point first, so a job accepted at the kerb does not alert at
//   once.
// - Taken down when the leg ends (arrived, completed, cancelled) or the job
//   screen closes.
//
// The job screens set and clear the leg (watchArrival / clearArrival). The
// state lives in this module, which stays loaded while Android's location
// service and iOS background location keep the app running during a trip.
import { AppState, Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import { ensureChannels } from './notifications';

export const ARRIVAL_RADIUS_M = 100;
// Seen at least this far from the point before an arrival counts.
const ARM_DISTANCE_M = ARRIVAL_RADIUS_M + 150;
// A fix less accurate than this is not trusted for "arrived".
const MAX_ACCURACY_M = 75;

const TEXT = {
  pickup: { title: "You've arrived at the pickup", body: "Tap to open the job and press I've arrived." },
  dropoff: { title: "You've arrived at the destination", body: 'Tap to open the job and complete the trip.' },
  // The far end of a return trip (utils/returnTrip.js).
  turn: { title: "You've arrived", body: 'Tap to open the job and press Arrived, so your waiting time counts.' },
};

// { rideId, leg: 'pickup' | 'dropoff' | 'turn', point, armed, alerted }
let watching = null;

const isPoint = (p) => Number.isFinite(p?.latitude) && Number.isFinite(p?.longitude);

function metresApart(a, b) {
  const R = 6371000;
  const dLat = ((b.latitude - a.latitude) * Math.PI) / 180;
  const dLng = ((b.longitude - a.longitude) * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.latitude * Math.PI) / 180) * Math.cos((b.latitude * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** The alert's id, so the same job and leg is one alert, taken down by id. */
export function arrivalAlertId(rideId, leg) {
  return `arrived_${leg}_${rideId}`.slice(0, 64);
}

/**
 * Starts watching for the car reaching a job's pickup or destination.
 * Calling it again for the same job and leg keeps what has been seen so far.
 * @param {string} rideId The job.
 * @param {'pickup'|'dropoff'|'turn'} leg Which point.
 * @param {{latitude: number, longitude: number}} point Where it is.
 */
export function watchArrival(rideId, leg, point) {
  if (!rideId || !TEXT[leg] || !isPoint(point)) return;
  if (watching && watching.rideId === rideId && watching.leg === leg) {
    watching.point = { latitude: point.latitude, longitude: point.longitude };
    return;
  }
  if (watching) takeDown(watching);
  watching = {
    rideId, leg,
    point: { latitude: point.latitude, longitude: point.longitude },
    armed: false, alerted: false,
  };
}

/**
 * Stops watching that job and leg (or whatever is watched, with no
 * arguments), and takes its alert down.
 * @param {string=} rideId The job.
 * @param {string=} leg Which point.
 */
export function clearArrival(rideId, leg) {
  if (!watching) return;
  if (rideId && (watching.rideId !== rideId || (leg && watching.leg !== leg))) return;
  takeDown(watching);
  watching = null;
}

function takeDown(w) {
  if (!w.alerted) return;
  Notifications.dismissNotificationAsync(arrivalAlertId(w.rideId, w.leg)).catch(() => {});
}

/**
 * A new position from the background location task.
 * @param {{latitude: number, longitude: number, accuracy?: number}} coords The fix.
 * @param {string=} appState The app's state (for tests); the live one by default.
 * @return {Promise<boolean>} Whether an alert was shown.
 */
export async function checkArrival(coords, appState = AppState.currentState) {
  const w = watching;
  if (!w || w.alerted || !isPoint(coords)) return false;
  const away = metresApart(coords, w.point);
  if (away >= ARM_DISTANCE_M) {
    w.armed = true;
    return false;
  }
  if (!w.armed || away > ARRIVAL_RADIUS_M) return false;
  if (typeof coords.accuracy === 'number' && coords.accuracy > MAX_ACCURACY_M) return false;
  if (appState === 'active') return false;
  w.alerted = true;
  try {
    await ensureChannels();
    const text = TEXT[w.leg];
    await Notifications.scheduleNotificationAsync({
      identifier: arrivalAlertId(w.rideId, w.leg),
      content: {
        title: text.title,
        body: text.body,
        sound: 'default',
        data: { type: 'trip', rideId: w.rideId, arrival: w.leg },
        ...(Platform.OS === 'ios' ? { interruptionLevel: 'timeSensitive' } : {}),
      },
      trigger: Platform.OS === 'android' ? { channelId: 'trip-updates' } : null,
    });
    return true;
  } catch (error) {
    console.log('Arrival alert error:', error?.message || error);
    return false;
  }
}
