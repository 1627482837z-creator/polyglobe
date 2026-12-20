import { wrapLongitude } from "./solar";

const rad = Math.PI/180;
// Greenwich mean sidereal angle in degrees. UTC approximates UT1 for this view.
export function siderealDegrees(time: number) {
  return wrapLongitude(280.46061837 + 360.98564736629 * (time / 86400000 - 10957.5));
}
// Truncated lunar series (Meeus, Astronomical Algorithms, ch. 47).
// Contemporary TT for the orbit, UTC ≈ UT1 for terrestrial longitude.
// This visual model is not a navigation ephemeris.
export function sublunarPoint(time: number) {
  const d = (time + 69184) / 86400000 - 10957.5;
  const l = 218.31645 + 13.17639648*d;
  const m = (134.9634 + 13.06499295*d)*rad;
  const f = (93.2721 + 13.22935024*d)*rad;
  const elong = (297.8502 + 12.19074912*d)*rad;
  const solarM = (357.5291 + .98560028*d)*rad;
  const lon = (l + 6.289*Math.sin(m) + 1.274*Math.sin(2*elong-m)
    + .658*Math.sin(2*elong) + .214*Math.sin(2*m)
    - .185*Math.sin(solarM) - .114*Math.sin(2*f)
    + .059*Math.sin(2*elong-2*m) + .057*Math.sin(2*elong-solarM-m)
    + .053*Math.sin(2*elong+m) + .046*Math.sin(2*elong-solarM)
    - .041*Math.sin(solarM-m) - .035*Math.sin(elong)
    - .030*Math.sin(solarM+m) + .015*Math.sin(2*elong-2*f)
    - .0125*Math.sin(m+2*f) + .011*Math.sin(m-2*f)
    + .0107*Math.sin(4*elong-m) + .010*Math.sin(3*m))*rad;
  const lat = (5.128*Math.sin(f) + .280*Math.sin(m+f)
    + .277*Math.sin(m-f) + .173*Math.sin(2*elong-f)
    + .0554*Math.sin(2*elong-m+f) + .0463*Math.sin(2*elong-m-f)
    + .0326*Math.sin(2*elong+f) + .0172*Math.sin(2*m+f)
    + .0093*Math.sin(2*elong+m-f) + .0088*Math.sin(2*m-f)
    + .0082*Math.sin(2*elong-solarM-f))*rad;
  const ob = (23.43929 - .000000356*d)*rad;
  const ra = Math.atan2(Math.sin(lon)*Math.cos(ob)-Math.tan(lat)*Math.sin(ob),Math.cos(lon));
  const dec = Math.asin(Math.sin(lat)*Math.cos(ob)+Math.cos(lat)*Math.sin(ob)*Math.sin(lon));
  const sidereal = siderealDegrees(time);
  const km = 385001 - 20905*Math.cos(m) - 3699*Math.cos(2*elong-m)
    - 2956*Math.cos(2*elong) - 570*Math.cos(2*m)
    + 246*Math.cos(2*m-2*elong) - 205*Math.cos(2*elong-solarM-m)
    - 171*Math.cos(2*elong+m) - 152*Math.cos(2*elong-solarM)
    - 130*Math.cos(solarM-m) + 109*Math.cos(elong) + 105*Math.cos(solarM+m);
  return {lon:wrapLongitude(ra/rad-sidereal),lat:dec/rad,km};
}

export type AuroraGrid = { pixels: Uint8Array; forecast: number; expires: number };
export function parseOvation(data: unknown, now: number): AuroraGrid | null {
  if (!data || typeof data !== "object") return null;
  const obj = data as Record<string,unknown>;
  const parseUTC = (s:unknown) => typeof s==="string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(s)
    ? Date.parse(s) : NaN;
  const observed = parseUTC(obj["Observation Time"]);
  const forecast = parseUTC(obj["Forecast Time"]);
  const hour = 3600000;
  const expires = Math.min(observed+3*hour,forecast+hour);
  if (!Number.isFinite(now) || !Number.isFinite(expires) || now>=expires || observed>now+300000 ||
      forecast<observed || forecast>now+2*hour) return null;
  const rows = obj.coordinates;
  if (!Array.isArray(rows) || rows.length !== 360*181) return null;
  // Grid rows run from the south pole to the north pole. Reject duplicate cells.
  const pixels = new Uint8Array(360*181);
  const seen = new Uint8Array(pixels.length);
  for (const row of rows) {
    if (!Array.isArray(row) || row.length!==3) return null;
    const [lon,lat,p] = row;
    if (!Number.isInteger(lon) || lon<0 || lon>359 || !Number.isInteger(lat) ||
        Math.abs(lat)>90 || !Number.isFinite(p) || p<0 || p>100) return null;
    const i = (lat+90)*360+lon;
    if (seen[i]) return null;
    seen[i]=1;
    pixels[i]=Math.round(p*255/100);
  }
  return {pixels,forecast,expires};
}

// Share a single in-flight request, including across StrictMode remounts.
// Expired entries are never presented as a current forecast. No network timer.
let active: Promise<AuroraGrid|null> | undefined;
let retryAfter = 0;
let cached: AuroraGrid|null = null;
export function getOvation() {
  const now = Date.now();
  if (cached && now<cached.expires) return Promise.resolve(cached);
  if (active) return active;
  if (now<retryAfter) return Promise.resolve(null);
  retryAfter = now+10*60000;
  const controller = new AbortController();
  const timeout = window.setTimeout(()=>controller.abort(),6500);
  active = fetch("https://services.swpc.noaa.gov/json/ovation_aurora_latest.json", {
    signal:controller.signal, credentials:"omit", referrerPolicy:"no-referrer"
  }).then(async r => r.ok ? parseOvation(await r.json(),Date.now()) : null)
    .catch(()=>null).then(grid => (cached=grid))
    .finally(()=>{window.clearTimeout(timeout); active=undefined;});
  return active;
}
