// utils/returnTrip.js
// Return trips: out to a place (an airport, say), the driver waits there, and
// everyone comes back to the pickup. On the ride: returnTrip true, the turning
// point is the LAST of `stops`, and dropoffLocation is the pickup again. The
// price is utils/fares.js priceReturnTrip; the server's side, and why it is
// stored this way, is in functions/returnTrip.js. Switched on in the dashboard
// (config/app returnTrips.enabled).
import { useEffect, useState } from 'react';
import { getAppConfig, money, waitingCharge } from './appConfig';
import { remainingStops, stopsOf } from './stops';

export function returnTripsOn(config = getAppConfig()) {
  return Number(config?.returnTrips?.enabled) === 1;
}

export function turnPoint(ride) {
  if (ride?.returnTrip !== true) return null;
  const stops = stopsOf(ride);
  return stops[stops.length - 1] || null;
}

// Still going out: the drop-off is the pickup, so being near it means nothing.
export function onWayOut(ride) {
  return ride?.returnTrip === true && remainingStops(ride).length > 0;
}

// What to show as the end of the trip: the place they are going to, not the
// pickup they come back to.
export function endAddress(ride) {
  const turn = turnPoint(ride);
  return turn ? `${turn.address || 'Your stop'}, then back` : ride?.dropoffLocation?.address;
}

const toMs = (ts) => {
  if (!ts) return null;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (typeof ts.seconds === 'number') return ts.seconds * 1000;
  const n = Number(ts);
  return Number.isFinite(n) ? n : null;
};

const policyOf = (ride) => ride?.returnWaitingPolicy || getAppConfig().returnTrips;

// The driver is waiting at the turn right now.
export function waitingAtTurn(ride) {
  return ride?.returnTrip === true && ride?.status === 'ongoing' && Boolean(ride?.returnArrivedAt) && !ride?.returnLeftAt;
}

// Waiting at the turn so far, in money (functions/returnTrip.js returnWaiting).
export function returnWaitingDue(ride, now = Date.now()) {
  if (ride?.returnTrip !== true || !ride?.returnWaitingPolicy || ride?.returnWaitCheck?.ok === false) return 0;
  const from = toMs(ride.returnArrivedAt);
  if (!from) return 0;
  return waitingCharge((toMs(ride.returnLeftAt) || now) - from, policyOf(ride));
}

// "5 minutes free, then £0.25 a minute (up to £10.00)", or null when free.
export function returnWaitingTerms(policy = getAppConfig().returnTrips, code) {
  if (!(Number(policy?.ratePerMinute) > 0) || !(Number(policy?.maxCharge) > 0)) return null;
  return `${Number(policy.freeMinutes) || 0} minutes free, then ${money(policy.ratePerMinute, code)} a minute (up to ${money(policy.maxCharge, code)})`;
}

const clock = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

// The live timer both people see while the driver waits. Null otherwise.
export function useReturnWaiting(ride) {
  const waiting = waitingAtTurn(ride);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!waiting) return undefined;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [waiting]);
  if (!waiting) return null;
  const code = ride.currency || ride.fare?.currency;
  const waitedMs = Math.max(0, now - (toMs(ride.returnArrivedAt) || now));
  const terms = returnWaitingTerms(policyOf(ride), code);
  const charge = returnWaitingDue(ride, now);
  return {
    charge,
    title: `Waiting ${clock(waitedMs)}`,
    detail: !terms ? 'No charge for waiting' : charge > 0 ? `Waiting charge so far: ${money(charge, code)}` : terms,
  };
}
