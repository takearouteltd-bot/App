// utils/fareSoFar.js
// The fare for a trip that ends before the drop-off: the agreed fare times the
// share of the journey done, measured in straight lines through its stops.
// Never below the minimum fare, never above the agreed
// fare. Same rule as functions/earlyEnd.js endedEarlyFare, which is what the
// passenger is actually charged; this is so the driver sees the cash to collect.
export function km(a, b) {
  if (!a || !b || typeof a.latitude !== 'number' || typeof b.latitude !== 'number') {
    return Infinity;
  }
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

const point = (p) =>
  p && Number.isFinite(Number(p.latitude)) && Number.isFinite(Number(p.longitude))
    ? { latitude: Number(p.latitude), longitude: Number(p.longitude) }
    : null;

// leftKm: straight-line distance still to go to the drop-off. car: where the
// car is, when known; then the journey is measured along its stops, as the
// server does, so a trip with stops shows the fare that is really charged.
export function fareSoFar(ride, leftKm, minimumFare, car = null) {
  const full = Number(ride?.fare?.total) || 0;
  const stops = (Array.isArray(ride?.stops) ? ride.stops : []).map(point).filter(Boolean);
  const way = [point(ride?.pickupLocation), ...stops, point(ride?.dropoffLocation)];
  const legs = way.slice(1).map((p, i) => km(way[i], p));
  const whole = legs.reduce((a, b) => a + b, 0);
  const done = Math.min(stops.length, Math.max(0, Math.floor(Number(ride?.stopsCompleted) || 0)));
  const at = point(car);
  const left = at ? km(at, way[done + 1]) + legs.slice(done + 1).reduce((a, b) => a + b, 0) : leftKm;
  let share = 1;
  if (Number.isFinite(whole) && whole > 0.05 && Number.isFinite(left)) {
    share = Math.min(1, Math.max(0, 1 - left / whole));
  }
  // A return trip: the way out and the way back cost different amounts
  // (functions/returnTrip.js farePart).
  const back = Number(ride?.fare?.returnShare);
  const outPart = whole > 0 ? 1 - legs[legs.length - 1] / whole : 0;
  if (ride?.returnTrip === true && back >= 0 && back < 1 && outPart > 0 && outPart < 1) {
    share = share <= outPart
      ? ((1 - back) * share) / outPart
      : 1 - back + (back * (share - outPart)) / (1 - outPart);
  }
  const floor = Math.min(Number(minimumFare) || 0, full);
  return Math.round(Math.min(full, Math.max(floor, full * share)) * 100) / 100;
}
