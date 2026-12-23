/**
 * POLYGLOBE AI — 服务端地理数据服务
 * 数据：Natural Earth（Public Domain），由 scripts/prepare-geo-data.mjs 预生成到 server/geo。
 * 局部高清瓦片：NASA GIBS Blue Marble Shaded Relief & Bathymetry（Public Domain），磁盘缓存。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const GEO_DIR = resolve(import.meta.dir, "..", "geo");
const ADMIN_DIR = join(GEO_DIR, "admin1");
const TILE_DIR = resolve(import.meta.dir, "..", "..", "data", "geo-tiles");
const GIBS_BASE = "https://gibs.earthdata.nasa.gov/wmts/epsg4326/best/BlueMarble_ShadedRelief_Bathymetry/default/500m";

export type GeoCountry = {
  id: string;
  name: string;
  nameEn: string;
  continent: string;
  label: [number, number];
  bbox: [number, number, number, number];
  area: number;
  span: number;
  polys: number[][][];
};

export type GeoProvince = {
  id: string;
  name: string;
  nameEn: string;
  type: string;
  c: [number, number];
  polys: number[][][];
};

let countriesCache: GeoCountry[] | null = null;
let countryBoxes: [number, number, number, number][] | null = null;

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

export function geoCountries(): GeoCountry[] {
  if (!countriesCache) {
    const raw = JSON.parse(readFileSync(join(GEO_DIR, "countries.json"), "utf8")) as { countries: GeoCountry[] };
    countriesCache = raw.countries;
  }
  return countriesCache;
}

export function geoCountry(id: string): GeoCountry | null {
  return geoCountries().find((c) => c.id === id) ?? null;
}

function pointInRing(lon: number, lat: number, ring: number[]): boolean {
  let inside = false;
  const n = ring.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = ring[i * 2], yi = ring[i * 2 + 1];
    const xj = ring[j * 2], yj = ring[j * 2 + 1];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function geoCountryAt(lat: number, lon: number): GeoCountry | null {
  const list = geoCountries();
  if (!countryBoxes) {
    countryBoxes = list.map((c) => {
      let b: [number, number, number, number] = [180, 90, -180, -90];
      for (const poly of c.polys) {
        const pb = ringBox(poly[0]);
        b = [Math.min(b[0], pb[0]), Math.min(b[1], pb[1]), Math.max(b[2], pb[2]), Math.max(b[3], pb[3])];
      }
      return b;
    });
  }
  for (let ci = 0; ci < list.length; ci++) {
    const b = countryBoxes[ci];
    if (lon < b[0] || lon > b[2] || lat < b[1] || lat > b[3]) continue;
    for (const poly of list[ci].polys) {
      const pb = ringBox(poly[0]);
      if (lon < pb[0] || lon > pb[2] || lat < pb[1] || lat > pb[3]) continue;
      if (!pointInRing(lon, lat, poly[0])) continue;
      let hole = false;
      for (let h = 1; h < poly.length; h++) if (pointInRing(lon, lat, poly[h])) { hole = true; break; }
      if (!hole) return list[ci];
    }
  }
  return null;
}

export function admin1Index(): Record<string, number> {
  try {
    return JSON.parse(readFileSync(join(ADMIN_DIR, "index.json"), "utf8")) as Record<string, number>;
  } catch {
    return {};
  }
}

export function admin1Text(iso: string): string | null {
  if (!/^[A-Z]{3}$/.test(iso)) return null;
  const file = join(ADMIN_DIR, `${iso}.json`);
  if (!existsSync(file)) return null;
  return readFileSync(file, "utf8");
}

export function admin1Provinces(iso: string): GeoProvince[] {
  const text = admin1Text(iso);
  if (!text) return [];
  try {
    const data = JSON.parse(text) as { provinces?: GeoProvince[] };
    return Array.isArray(data.provinces) ? data.provinces : [];
  } catch {
    return [];
  }
}

/** 按名称（中文 / 英文 / 拼音式前缀）在国家级行政区中模糊查找。 */
export function findProvince(iso: string, query: string): GeoProvince | null {
  const q = query.trim().toLowerCase().replace(/\s+/g, " ");
  if (!q) return null;
  const list = admin1Provinces(iso);
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ");
  let exact = list.find((p) => norm(p.name) === q || norm(p.nameEn) === q || norm(p.id) === q);
  if (exact) return exact;
  exact = list.find((p) => norm(p.name).includes(q) || norm(p.nameEn).includes(q));
  return exact ?? null;
}

// ───────────────────────── NASA GIBS 局部高清瓦片代理 ─────────────────────────
// GIBS EPSG:4326 "500m" 瓦片矩阵（来自 WMTSCapabilities.xml，非 2^n 规则）：
// L0 2×1, L1 3×2, L2 5×3, L3 10×5, L4 20×10, L5 40×20, L6 80×40, L7 160×80（512px/瓦片）
export const GIBS_500M_MATRIX: ReadonlyArray<readonly [number, number]> = [
  [2, 1], [3, 2], [5, 3], [10, 5], [20, 10], [40, 20], [80, 40], [160, 80],
];
const tileInflight = new Map<string, Promise<{ body: ArrayBuffer; type: string } | null>>();

export function validTileCoords(z: number, row: number, col: number): boolean {
  if (![z, row, col].every(Number.isInteger)) return false;
  const dims = GIBS_500M_MATRIX[z];
  if (!dims) return false;
  const [cols, rows] = dims;
  return row >= 0 && row < rows && col >= 0 && col < cols;
}

export async function geoDetailTile(z: number, row: number, col: number): Promise<{ body: ArrayBuffer; type: string } | null> {
  if (!validTileCoords(z, row, col)) return null;
  const file = join(TILE_DIR, `${z}-${row}-${col}.jpg`);
  if (existsSync(file)) {
    try {
      const buf = readFileSync(file);
      return { body: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer, type: "image/jpeg" };
    } catch { /* fallthrough to network */ }
  }
  const key = `${z}/${row}/${col}`;
  const existing = tileInflight.get(key);
  if (existing) return existing;
  const task = (async (): Promise<{ body: ArrayBuffer; type: string } | null> => {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 25_000);
      const res = await fetch(`${GIBS_BASE}/${z}/${row}/${col}.jpeg`, { signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) return null;
      const type = res.headers.get("content-type") ?? "image/jpeg";
      if (!type.startsWith("image/")) return null;
      const body = await res.arrayBuffer();
      if (body.byteLength < 512) return null; // 空图/占位图不落盘
      try {
        mkdirSync(TILE_DIR, { recursive: true });
        writeFileSync(file, Buffer.from(body));
      } catch { /* 缓存写失败不影响返回 */ }
      return { body, type };
    } catch {
      return null;
    } finally {
      tileInflight.delete(key);
    }
  })();
  tileInflight.set(key, task);
  return task;
}

/** 供 AI 工具与测试使用：国家 JSON 源信息 */
export function geoMeta() {
  return {
    countries: geoCountries().length,
    admin1Countries: Object.keys(admin1Index()).length,
    sources: [
      { name: "Natural Earth 1:50m Admin 0 Countries", license: "Public Domain", url: "https://www.naturalearthdata.com/" },
      { name: "Natural Earth 1:10m Admin 1 States/Provinces", license: "Public Domain", url: "https://www.naturalearthdata.com/" },
      { name: "NASA GIBS Blue Marble Shaded Relief & Bathymetry (500m)", license: "Public Domain (NASA)", url: "https://earthdata.nasa.gov/gibs" },
    ],
    note: "边界仅作新闻地理示意，不代表任何立场。",
  };
}