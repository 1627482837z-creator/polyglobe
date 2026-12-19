const DEG = Math.PI / 180;
const J2000_MS = Date.UTC(2000, 0, 1, 12);
const DAY_MS = 86_400_000;

export function wrapLongitude(deg: number): number {
  return ((deg + 180) % 360 + 360) % 360 - 180;
}

/**
 * Geocentric apparent subsolar point, with UTC treated as UT1 for rendering.
 * Meeus, Astronomical Algorithms, ch. 25 (apparent declination) and 28 (EoT).
 * Not a navigation ephemeris; no network or user's timezone dependency.
 */
export function subsolarPoint(date: Date) {
  const timestamp = date.getTime();
  const t = (timestamp - J2000_MS) / (36_525 * DAY_MS);
  const meanLon = wrapLongitude(280.46646 + t * (36000.76983 + 0.0003032 * t));
  const meanAnomaly = wrapLongitude(357.52911 + t * (35999.05029 - 0.0001537 * t)) * DEG;
  const eccentricity = 0.016708634 - t * (0.000042037 + 0.0000001267 * t);

  const meanObliquity = 23 + 26 / 60
    + (21.448 - t * (46.815 + t * (0.00059 - 0.001813 * t))) / 3600;
  const node = (125.04 - 1934.136 * t) * DEG;
  const obliquity = (meanObliquity + 0.00256 * Math.cos(node)) * DEG;
  const center = (1.914602 - t * (0.004817 + 0.000014 * t)) * Math.sin(meanAnomaly)
    + (0.019993 - 0.000101 * t) * Math.sin(2 * meanAnomaly)
    + 0.000289 * Math.sin(3 * meanAnomaly);
  const apparentLon = (meanLon + center - 0.00569 - 0.00478 * Math.sin(node)) * DEG;
  const lat = Math.asin(Math.sin(obliquity) * Math.sin(apparentLon)) / DEG;

  const meanLonRad = meanLon * DEG;
  const y = Math.tan(obliquity / 2) ** 2;
  const eSinM = eccentricity * Math.sin(meanAnomaly);
  const equation = y * Math.sin(2 * meanLonRad) - 2 * eSinM
    + 4 * y * eSinM * Math.cos(2 * meanLonRad)
    - 0.5 * y * y * Math.sin(4 * meanLonRad)
    - 1.25 * eccentricity ** 2 * Math.sin(2 * meanAnomaly);
  const utcFraction = ((timestamp % DAY_MS) + DAY_MS) % DAY_MS / DAY_MS;
  const distanceAU = 1.000001018 * (1 - eccentricity ** 2)
    / (1 + eccentricity * Math.cos(meanAnomaly + center * DEG));
  return { lat, lon: wrapLongitude(180 - 360 * utcFraction - equation / DEG), km: distanceAU * 149597870.7 };
}
