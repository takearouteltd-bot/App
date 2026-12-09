// utils/haptics.js
// Small taps you feel rather than see (Dec 2026 polish, phase 3). Used
// sparingly, so each one means something:
//
//   tap()      a light tick when a main button is pressed
//   select()   choosing an option: a car type, a fare chip, a tab
//   success()  something important went through: job accepted, booked,
//              arrived, trip complete, payment taken
//   warning()  needs attention: a job is about to expire, not at pickup
//   error()    it did not work
//
// Never throws: a phone without a vibration motor, or an app build from
// before expo-haptics was added, simply feels nothing.
import { Platform } from 'react-native';

let H = null;
try {
  // eslint-disable-next-line global-require
  H = require('expo-haptics');
} catch (e) {
  H = null;
}

const run = (fn) => {
  if (!H || Platform.OS === 'web') return;
  try {
    const p = fn(H);
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch (e) {
    // No haptics on this phone: nothing to do.
  }
};

export const haptics = {
  tap: () => run((h) => h.impactAsync(h.ImpactFeedbackStyle.Light)),
  select: () => run((h) => h.selectionAsync()),
  success: () => run((h) => h.notificationAsync(h.NotificationFeedbackType.Success)),
  warning: () => run((h) => h.notificationAsync(h.NotificationFeedbackType.Warning)),
  error: () => run((h) => h.notificationAsync(h.NotificationFeedbackType.Error)),
};

export default haptics;
