// utils/stops.js
// Stops between pickup and drop-off.
//
// A passenger may add as many as they like, up to MAX_STOPS (Google's route
// service takes at most 25 points in one route, including both ends). The
// fare needs no special rule: it is priced on the distance and time of the
// whole route through every stop, exactly like a trip without them.
//
// On the ride: stops = [{ latitude, longitude, address }] in order, and
// stopsCompleted = how many the driver has reached so far.
import { Linking, Platform } from 'react-native';

export const MAX_STOPS = 20;

export function stopsOf(ride) {
  return Array.isArray(ride?.stops)
    ? ride.stops.filter((s) => Number.isFinite(s?.latitude) && Number.isFinite(s?.longitude))
    : [];
}

/* Stops the driver has not reached yet. */
export function remainingStops(ride) {
  return stopsOf(ride).slice(Math.max(0, Number(ride?.stopsCompleted) || 0));
}

/* Turn-by-turn in Google Maps through every remaining stop. */
export function navigationUrl(destination, stops) {
  const base = `https://www.google.com/maps/dir/?api=1&destination=${destination.latitude},${destination.longitude}&travelmode=driving`;
  if (!stops?.length) return base;
  return `${base}&waypoints=${encodeURIComponent(stops.map((s) => `${s.latitude},${s.longitude}`).join('|'))}`;
}

/* Opens turn-by-turn directions. On an iPhone with Google Maps installed it
   uses Google's x-callback link, which puts a "Back to TakeARoute" button at
   the top of Google Maps, so the driver gets back to the job in one tap
   (an iPhone app can never bring itself back in front). Google's iPhone
   link has no documented way to pass stops, so a trip with stops still
   left uses the web link, as does an iPhone without Google Maps (the
   x-callback link then fails to open) and every Android phone (where the
   phone's Back button already returns to the job).
   Rejects when no maps app can open either link. */
export async function openNavigation(destination, stops) {
  if (Platform.OS === 'ios' && !stops?.length) {
    const back = 'comgooglemaps-x-callback://' +
      `?daddr=${destination.latitude},${destination.longitude}` +
      '&directionsmode=driving&x-success=takearoute://&x-source=TakeARoute';
    try {
      await Linking.openURL(back);
      return;
    } catch (error) {
      // Google Maps not installed: the web link below.
    }
  }
  await Linking.openURL(navigationUrl(destination, stops));
}
