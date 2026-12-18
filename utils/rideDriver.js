// The passenger's view of their driver.
//
// During the trip the app follows the driver's record for the car on the
// map. Since 1.0.52 the rules allow that only while the driver is on this
// passenger's trip (audit 13 Dec 2026, M13): the driver's phone marks the
// trip on their record a moment after taking it, so a refused first read is
// tried again rather than giving up.
//
// After the trip (and for name, photo and car at any time) the ride's
// driverCard, written by the server when the driver took it, is used; older
// rides without one fall back to the record while the rules still allow it.
import { doc, getDoc, onSnapshot } from 'firebase/firestore';
import { db } from '../config/firebase';

const RETRY_MS = 4000;

/** Follows drivers/{id}; onData(driver) on every change. Returns a stop function. */
export function watchDriver(driverId, onData) {
  let stopped = false;
  let unsub = null;
  let timer = null;
  const start = () => {
    if (stopped) return;
    unsub = onSnapshot(
      doc(db, 'drivers', driverId),
      (snap) => {
        if (snap.exists()) onData(snap.data());
      },
      () => {
        unsub = null;
        if (!stopped) timer = setTimeout(start, RETRY_MS);
      }
    );
  };
  start();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    if (unsub) unsub();
  };
}

/** The card in the shape the screens use: name, image, car, registration, rating. */
export function cardView(card) {
  if (!card) return null;
  return {
    name: card.name || 'Driver',
    image: card.photo || null,
    car: card.car || '',
    registration: card.registration || '',
    rating: typeof card.rating === 'number' ? card.rating : null,
    vehicleType: card.vehicleType || null,
  };
}

/** The ride's driver card, or (older rides) the same from the driver's record; null if neither. */
export async function loadDriverCard(ride) {
  if (ride?.driverCard) return cardView(ride.driverCard);
  if (!ride?.driverId) return null;
  try {
    const snap = await getDoc(doc(db, 'drivers', ride.driverId));
    if (!snap.exists()) return null;
    const d = snap.data();
    return cardView({
      name: d.displayName || d.firstName || String(d.fullName || d.name || '').split(' ')[0] || 'Driver',
      photo: d.profileImage || d.selfieUrl || null,
      car: [d.vehicleColor, d.makeModel].filter(Boolean).join(' '),
      registration: d.registrationNumber ? String(d.registrationNumber).toUpperCase() : '',
      rating: typeof d.rating === 'number' ? d.rating : null,
      vehicleType: d.vehicleType || null,
    });
  } catch {
    return null;
  }
}
