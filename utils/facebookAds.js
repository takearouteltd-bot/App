// Facebook (Meta) SDK, for measuring app installs from Facebook and Instagram ads.
// No Facebook login: the SDK only reports app installs and opens to Meta.
//
// The SDK does not start on its own (isAutoInitEnabled false in app.json):
// - iPhone: Apple requires asking "Allow TakeARoute to track you?" first. The
//   SDK starts either way, but only shares the advertising ID if the person
//   says yes (setAdvertiserTrackingEnabled).
// - Android: starts straight away.
import { Platform } from 'react-native';
import { Settings } from 'react-native-fbsdk-next';
import { requestTrackingPermissionsAsync } from 'expo-tracking-transparency';

let started = false;

// Called once the splash has gone, so Apple's question shows over the app.
// Apple only shows it once per install; later calls return the saved answer.
export async function startFacebookAds() {
  if (started) return;
  started = true;
  try {
    if (Platform.OS === 'ios') {
      let allowed = false;
      try {
        const { granted } = await requestTrackingPermissionsAsync();
        allowed = !!granted;
      } catch {}
      await Settings.setAdvertiserTrackingEnabled(allowed);
    }
    Settings.initializeSDK();
  } catch (e) {
    // Ads measurement must never stop the app working.
    console.warn('Facebook SDK did not start', e?.message);
  }
}
