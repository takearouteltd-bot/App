/* How addresses, times and names are written on screen (Dec 2026 polish).

   One way everywhere, so a driver reads the same shape on every screen:
     St Georges Road          <- the place
     Redditch                 <- the town and postcode, quieter
     6 min · 1.8 mi           <- time, then distance
     Sarah                    <- names start with a capital

   Google gives addresses like "Saint Georges Road, St Georges Rd, Redditch,
   UK": the road twice and a country every UK driver already knows. */

const SAME = [
  [/\bsaint\b/g, 'st'], [/\broad\b/g, 'rd'], [/\bstreet\b/g, 'st'],
  [/\bavenue\b/g, 'ave'], [/\blane\b/g, 'ln'], [/\bdrive\b/g, 'dr'],
  [/\bclose\b/g, 'cl'], [/\bcrescent\b/g, 'cres'], [/\bplace\b/g, 'pl'],
  [/\bsquare\b/g, 'sq'], [/\bterrace\b/g, 'ter'], [/\bgardens\b/g, 'gdns'],
];
const COUNTRY = /^(uk|united kingdom|great britain|gb|england|scotland|wales|northern ireland)$/i;

function key(part) {
  let k = String(part).toLowerCase();
  for (const [re, to] of SAME) k = k.replace(re, to);
  return k.replace(/[^a-z0-9]/g, '');
}

/** "Saint Georges Road, St Georges Rd, Redditch, UK"
 *  -> { place: "Saint Georges Road", area: "Redditch" } */
export function splitAddress(address) {
  const raw = String(address || '').trim();
  if (!raw) return { place: '', area: '' };
  let parts = raw.split(',').map((p) => p.trim()).filter(Boolean);
  while (parts.length > 1 && COUNTRY.test(parts[parts.length - 1])) parts.pop();
  // "12, High Street" -> "12 High Street"
  if (parts.length > 1 && /^\d+[a-z]?$/i.test(parts[0])) {
    parts = [`${parts[0]} ${parts[1]}`, ...parts.slice(2)];
  }
  const seen = new Set();
  const kept = [];
  for (const p of parts) {
    const k = key(p);
    // Only repeats go: "St Georges Rd" after "Saint Georges Road".
    if (!k || seen.has(k)) continue;
    seen.add(k);
    kept.push(p);
  }
  return { place: kept[0] || raw, area: kept.slice(1).join(', ') };
}

/** One line: "Saint Georges Road, Redditch". */
export function shortAddress(address) {
  const { place, area } = splitAddress(address);
  return area ? `${place}, ${area}` : place;
}

/** "6 min · 1.8 mi". distanceText comes from utils/routes. */
export function minutesText(minutes) {
  const m = Math.max(1, Math.ceil(Number(minutes) || 0));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest ? `${h} hr ${rest} min` : `${h} hr`;
}

/** "sarah khan" -> "Sarah Khan"; leaves "McDonald" and "DJ" alone. */
export function personName(name) {
  return String(name || '')
    .trim()
    .split(/\s+/)
    .map((w) => (w && w === w.toLowerCase() ? w.charAt(0).toUpperCase() + w.slice(1) : w))
    .join(' ');
}
