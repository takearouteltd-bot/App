// utils/fares.js
// Mile pricing: each job category has a price for the first mile (the
// least a trip costs), its own price for each of miles 2 to 10, and one
// price for every mile after the 10th, charged by the tenth of a mile. No
// base fare. A mile 2-10 left blank costs the per-mile price. Example,
// Normal at 5.00, miles 2-5 at 1.00, mile 6 at 5.00, after that 1.00:
// 1 mi 5.00, 3 mi 7.00, 3.2 mi 7.20, 6 mi 14.00, 12 mi 20.00.
//
// The server works the same fare out again before a driver can take the job
// (functions/fleet.js fareFor), and the dashboard shows it on the Fares
// settings page (OperationsSettings estimateFare). Change all three together.
// Each stop between pickup and drop-off adds the category's per-stop price.

// rideType -> the settings prefix its prices are saved under in config/app
// fares. Old Plus and Eco bookings are priced as Normal.
export const PRICE_KEY = {
  RouteMini: 'normal',
  RoutePriority: 'priority',
  RouteUrgent: 'urgent',
  RouteXL: 'xl',
  RouteExecutive: 'executive',
  RouteWheelchair: 'wheelchair',
  RoutePlus: 'normal',
  RouteEco: 'normal',
};

// Distance is shown and charged to one decimal place, like Google: 2.45 -> 2.5.
export function milesFromKm(km) {
  const miles = (Number(km) || 0) * 0.621371;
  return Math.round(miles * 10) / 10;
}

// The prices for a category, from the live settings. perStop is charged
// for each stop between pickup and drop-off (0 = stops cost only their
// extra miles and minutes).
export function classPrices(fares, rideType) {
  const key = PRICE_KEY[rideType] || 'normal';
  const perMile = Number(fares[`${key}PerMile`]) || 0;
  return {
    firstMile: Number(fares[`${key}FirstMile`]) || 0,
    perMile,
    mileRates: mileRatesOf(fares, key, perMile),
    perStop: Math.max(0, Number(fares[`${key}PerStop`]) || 0),
  };
}

// The prices of miles 2 to 10: the mile's own price, else the per-mile
// price. Same as functions/fleet.js mileRatesOf.
export function mileRatesOf(fares, key, perMile) {
  const out = [];
  for (let n = 2; n <= 10; n++) {
    const raw = fares ? fares[`${key}Mile${n}`] : undefined;
    const v = raw === null || raw === undefined || raw === '' ? NaN : Number(raw);
    out.push(Number.isFinite(v) && v >= 0 ? v : perMile);
  }
  return out;
}

// The miles after the first, each at its own price, part miles by the
// tenth: 3.2 mi = mile 2 + mile 3 + 0.2 of mile 4. Same as fleet.js milesFare.
export function milesFare(miles, rates, after) {
  let sum = 0;
  for (let n = 2; n <= 10; n++) {
    sum += rates[n - 2] * Math.min(1, Math.max(0, miles - (n - 1)));
  }
  return sum + Math.max(0, miles - 10) * after;
}

/**
 * The fare for one category before any promo.
 * @param {Object} fares appConfig.fares
 * @param {string} rideType job category id
 * @param {number} distanceKm route distance
 * @param {number} durationMinutes route time
 * @param {number} surge busy-time multiplier (1 normal)
 * @param {number} stopCount stops between pickup and drop-off
 * @return {Object} fare fields stored on the ride. baseFare holds the first
 *   mile and distanceFare the miles after it, so receipts written for the old
 *   pricing still add up. The stop charge is added after the busy-time
 *   multiplier (a stop costs the same at any time) and counts towards the
 *   minimum fare.
 */
export function priceTrip(fares, rideType, distanceKm, durationMinutes, surge = 1, stopCount = 0) {
  const { firstMile, perMile, mileRates, perStop } = classPrices(fares, rideType);
  const miles = milesFromKm(distanceKm);
  const distanceFare = milesFare(miles, mileRates, perMile);
  const timeFare = (Number(durationMinutes) || 0) * (Number(fares.ratePerMinute) || 0);
  const stops = Math.max(0, Math.floor(Number(stopCount) || 0));
  const stopCharge = stops * perStop;
  const subtotal = (firstMile + distanceFare + timeFare) * surge + stopCharge;
  const beforeVat = Math.max(subtotal, Number(fares.minimumFare) || 0);
  return {
    pricing: 'first_mile',
    firstMile,
    perMile,
    mileRates,
    baseFare: firstMile,
    distanceFare,
    timeFare,
    stops,
    perStop,
    stopCharge,
    surgeMultiplier: surge,
    rideMultiplier: 1,
    distanceInMiles: miles,
    minimumApplied: subtotal < beforeVat,
    beforeVat,
  };
}

/**
 * A return trip: out to the turning point, wait, and back to the pickup. The
 * way out is an ordinary trip (the turn is one of its stops); the way back is
 * a trip of its own at `percent` of the normal price, with no stop charge and
 * no minimum. Same as functions/returnTrip.js withReturn.
 * @param {Object} fares appConfig.fares
 * @param {string} rideType job category id
 * @param {Object} out { distanceKm, minutes } pickup to the turn
 * @param {Object} back { distanceKm, minutes } the turn to the pickup
 * @param {number} surge busy-time multiplier
 * @param {number} stopCount stops, the turn included
 * @param {number} percent appConfig.returnTrips.pricePercent
 * @return {Object} priceTrip's fields for the way out, with the way back added
 *   to beforeVat and distanceInMiles, plus returnFare, returnMiles,
 *   returnPercent and returnShare (its part of the price).
 */
export function priceReturnTrip(fares, rideType, out, back, surge, stopCount, percent) {
  const there = priceTrip(fares, rideType, out.distanceKm, out.minutes, surge, stopCount);
  const home = priceTrip(fares, rideType, back.distanceKm, back.minutes, surge, 0);
  const returnFare = ((home.baseFare + home.distanceFare + home.timeFare) * surge * percent) / 100;
  const beforeVat = there.beforeVat + returnFare;
  return {
    ...there,
    returnFare,
    returnMiles: home.distanceInMiles,
    returnPercent: percent,
    returnShare: beforeVat > 0 ? Math.round((returnFare / beforeVat) * 10000) / 10000 : 0,
    distanceInMiles: Math.round((there.distanceInMiles + home.distanceInMiles) * 10) / 10,
    beforeVat,
  };
}

// TakeARoute's platform fee taken from the driver for this job
// (functions/platformFee.js writes ride.platformFee once the job is done).
// 0 when there is none, or when it went to the driver's fleet instead.
export function driverFeeOn(ride) {
  const f = ride?.platformFee;
  if (!f || f.chargedTo !== 'driver_wallet') return 0;
  return Math.max(0, Number(f.amount) || 0);
}
