// Facebook (Meta) SDK, for measuring app installs from Facebook and Instagram ads.
// No Facebook login: the SDK only reports app installs and opens to Meta.
//
// The SDK does not start on its own (isAutoInitEnabled false in app.json):
// - iPhone: Apple requires asking "Allow TakeARoute to track you?" first. The
//   SDK starts either way, but only shares the advertising ID if the person
//   says yes (setAdvertiserTrackingEnabled).
// - Android: asked once in the app (UK consent rules, audit 13 Dec 2026). A
//   no means the SDK never starts on this phone; the answer is kept.
import { Alert, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Settings } from 'react-native-fbsdk-next';
import { requestTrackingPermissionsAsync } from 'expo-tracking-transparency';

const ANDROID_CHOICE = 'facebookAdsConsent';
let started = false;

function askOnAndroid() {
  return new Promise((resolve) => {
    Alert.alert(
      'Help us improve our ads?',
      'TakeARoute can tell Facebook and Instagram that the app was installed and opened, so we can see which of our ads work. Nothing about your trips is shared. You can change this by reinstalling the app.',
      [
        { text: "Don't allow", style: 'cancel', onPress: () => resolve(false) },
        { text: 'Allow', onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) }
    );
  });
}

// Called once the splash has gone, so the question shows over the app.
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
    } else {
      let choice = await AsyncStorage.getItem(ANDROID_CHOICE).catch(() => null);
      if (choice !== 'yes' && choice !== 'no') {
        choice = (await askOnAndroid()) ? 'yes' : 'no';
        await AsyncStorage.setItem(ANDROID_CHOICE, choice).catch(() => {});
      }
      if (choice !== 'yes') return;
    }
    Settings.initializeSDK();
  } catch (e) {
    // Ads measurement must never stop the app working.
    console.warn('Facebook SDK did not start', e?.message);
  }
}
