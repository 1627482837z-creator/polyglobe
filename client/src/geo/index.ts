/**
 * POLYGLOBE AI — 地理工具（前端）
 * 数据：Natural Earth（Public Domain）经 scripts/prepare-geo-data.mjs 预处理。
 * 纯函数 + 模块级索引，无第三方依赖。
 */
import countriesJson from "./data/countries.json";
import citiesJson from "./data/cities.json";

export type CountryFeature = {
  id: string;
  name: string;
  nameEn: string;
  continent: string;
  /** [lon, lat] 标注点 */
  label: [number, number];
  /** 主块包围盒 [minLon, minLat, maxLon, maxLat] */
  bbox: [number, number, number, number];
  /** 球面面积 km² */
  area: number;
  /** 标注点到主块最远顶点的大圆角距（度） */
  span: number;
  /** MultiPolygon: polys[polyIdx][ringIdx] = [lon, lat, lon, lat, ...] (ring 0 外环，其余洞) */
  polys: number[][][];
};

type Prepared = CountryFeature & { polyBoxes: [number, number, number, number][] };

const countriesRaw = (countriesJson as unknown as { countries: CountryFeature[] }).countries;

function ringBox(ring: number[]): [number, number, number, number] {
  let minX = 180, minY = 90, maxX = -180, maxY = -90;
  for (let i = 0; i < ring.length; i += 2) {
    const x = ring[i], y = ring[i + 1];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX, maxY];
}

const prepared: Prepared[] = countriesRaw.map((c) => ({
  ...c,
  polyBoxes: c.polys.map((p) => ringBox(p[0])),
}));

const byId = new Map(prepared.map((c) => [c.id, c]));

export function allCountries(): CountryFeature[] {
  return prepared;
}

export function getCountry(code: string | null | undefined): CountryFeature | null {
  if (!code) return null;
  return byId.get(code) ?? null;
}

/** 射线法：点是否在环内（环为扁平经纬度数组，不要求首尾闭合）。 */
export function pointInRing(lon: number, lat: number, ring: number[]): boolean {
  let inside = false;
  const n = ring.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = ring[i * 2], yi = ring[i * 2 + 1];
    const xj = ring[j * 2], yj = ring[j * 2 + 1];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/** 经纬度 → 国家（含洞与多面体判断；点在海/湖/无数据处返回 null）。 */
export function lookupCountryAt(lat: number, lon: number): CountryFeature | null {
  for (const c of prepared) {
    for (let pi = 0; pi < c.polys.length; pi++) {
      const b = c.polyBoxes[pi];
      if (lon < b[0] || lon > b[2] || lat < b[1] || lat > b[3]) continue;
      const poly = c.polys[pi];
      if (!pointInRing(lon, lat, poly[0])) continue;
      let inHole = false;
      for (let h = 1; h < poly.length; h++) {
        if (pointInRing(lon, lat, poly[h])) { inHole = true; break; }
      }
      if (!inHole) return c;
    }
  }
  return null;
}

/** 频道 id ↔ Natural Earth ADM0_A3 映射（33 个国家频道）。 */
export const CHANNEL_TO_ISO: Record<string, string> = {
  cn: "CHN", mn: "MNG", kz: "KAZ", ru: "RUS", jp: "JPN", kr: "KOR", in: "IND",
  pk: "PAK", th: "THA", vn: "VNM", id: "IDN", au: "AUS", nz: "NZL", ir: "IRN",
  tr: "TUR", sa: "SAU", eg: "EGY", ng: "NGA", za: "ZAF", ke: "KEN", gb: "GBR",
  fr: "FRA", de: "DEU", es: "ESP", it: "ITA", pl: "POL", ua: "UKR", us: "USA",
  ca: "CAN", mx: "MEX", br: "BRA", ar: "ARG", cl: "CHL",
};

export const ISO_TO_CHANNEL: Record<string, string> = Object.fromEntries(
  Object.entries(CHANNEL_TO_ISO).map(([ch, iso]) => [iso, ch]),
);

/** 国家中文短名（Natural Earth NAME_ZH 为正式全称时用于界面标题）。 */
const SHORT_NAME: Record<string, string> = {
  CHN: "中国", USA: "美国", GBR: "英国", RUS: "俄罗斯", KOR: "韩国",
  PRK: "朝鲜", CZE: "捷克", NLD: "荷兰", ARE: "阿联酋", COD: "刚果（金）",
  COG: "刚果（布）", CAF: "中非", SSD: "南苏丹", BIH: "波黑", MKD: "北马其顿",
  LAO: "老挝", SYR: "叙利亚", IRN: "伊朗", VNM: "越南", TUR: "土耳其",
};

export function shortCountryName(c: Pick<CountryFeature, "id" | "name">): string {
  return SHORT_NAME[c.id] ?? c.name.replace(/^中华人民共和国$/, "中国");
}

/**
 * 自适应聚焦距离：使国家主块角半径 span 投影到屏幕约 fill 比例（半高/半宽的较小者）。
 * 相机在 z 轴俯视，点 (R sinθ, R cosθ) 投影 y = R sinθ / (d - R cosθ)，
 * 令 |y| / ((d-R)·tan(fov/2)) = fill 解得 d。窄屏按水平视场收窄。
 */
export function focusDistanceFor(
  country: Pick<CountryFeature, "span" | "area">,
  aspect: number,
  opts: { fill?: number; fov?: number; min?: number; max?: number; radius?: number } = {},
): number {
  const fill = opts.fill ?? 0.72;
  const fov = ((opts.fov ?? 42) * Math.PI) / 180;
  const R = opts.radius ?? 2;
  const min = opts.min ?? 2.1;
  const max = opts.max ?? 12;
  // 极小国家（新加坡等）：用等效半径兜底，避免 span≈0 时距离贴到最近处
  const eqDeg = (Math.sqrt(Math.max(country.area, 1) / Math.PI) / 111.32);
  const thetaDeg = Math.min(88, Math.max(country.span, eqDeg));
  const theta = (thetaDeg * Math.PI) / 180;
  const k = Math.tan(fov / 2) * Math.max(0.35, Math.min(1, aspect));
  const d = R * Math.cos(theta) + (R * Math.sin(theta)) / (fill * k);
  return Math.max(min, Math.min(max, Math.round(d * 100) / 100));
}

/** 两点大圆角距（度）。 */
export function greatCircleDeg(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = Math.PI / 180;
  const p1 = lat1 * R, p2 = lat2 * R;
  const dp = (lat2 - lat1) * R;
  let dl = (lon2 - lon1) * R;
  if (dl > Math.PI) dl -= 2 * Math.PI;
  if (dl < -Math.PI) dl += 2 * Math.PI;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return (2 * Math.asin(Math.min(1, Math.sqrt(a)))) / R;
}

/** 国家弦长（度）：用于「省级/城市级」判断，按当前相机距离推算可视范围（角半径）。 */
export function visibleCapDeg(distance: number, radius = 2): number {
  const c = Math.max(-1, Math.min(1, radius / distance));
  return (Math.acos(c) * 180) / Math.PI;
}

// ───────────────────────── 城市 ─────────────────────────
export type CityFeature = { n: string; c: [number, number]; cc: string; cap: number; pop: number; r: number };
const citiesAll = (citiesJson as unknown as { cities: CityFeature[] }).cities;
const citiesByIso = new Map<string, CityFeature[]>();
for (const city of citiesAll) {
  const list = citiesByIso.get(city.cc);
  if (list) list.push(city);
  else citiesByIso.set(city.cc, [city]);
}
for (const list of citiesByIso.values()) {
  list.sort((a, b) => b.cap - a.cap || b.pop - a.pop);
}

export function citiesOfCountry(iso: string, limit = 14): CityFeature[] {
  return (citiesByIso.get(iso) ?? []).slice(0, limit);
}

// ───────────────────────── 一级行政区（按需从服务端加载，模块级缓存） ─────────────────────────
export type ProvinceFeature = {
  id: string;
  name: string;
  nameEn: string;
  type: string;
  c: [number, number];
  polys: number[][][];
};
export type Admin1Payload = { code: string; provinces: ProvinceFeature[] };

const admin1Cache = new Map<string, Promise<Admin1Payload | null>>();

export function loadAdmin1(code: string): Promise<Admin1Payload | null> {
  const cached = admin1Cache.get(code);
  if (cached) return cached;
  const p = fetch(`/api/geo/admin1/${encodeURIComponent(code)}`)
    .then(async (res) => {
      if (!res.ok) return null;
      const data = (await res.json()) as Admin1Payload;
      return Array.isArray(data?.provinces) ? data : null;
    })
    .catch(() => null);
  admin1Cache.set(code, p);
  return p;
}

/** 在已加载的行政区中查找点所属省份。 */
export function lookupProvinceAt(payload: Admin1Payload | null, lat: number, lon: number): ProvinceFeature | null {
  if (!payload) return null;
  for (const prov of payload.provinces) {
    for (const poly of prov.polys) {
      const box = ringBox(poly[0]);
      if (lon < box[0] || lon > box[2] || lat < box[1] || lat > box[3]) continue;
      if (!pointInRing(lon, lat, poly[0])) continue;
      let inHole = false;
      for (let h = 1; h < poly.length; h++) if (pointInRing(lon, lat, poly[h])) { inHole = true; break; }
      if (!inHole) return prov;
    }
  }
  return null;
}

export type { Prepared as PreparedCountry };