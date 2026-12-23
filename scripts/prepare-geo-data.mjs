// POLYGLOBE AI — GIS 数据预处理（离线一次性运行）
// 数据源：Natural Earth（Public Domain）
//   ne_50m_admin_0_countries        → 国家多边形（点击识别 / 聚焦范围 / 边界高亮）
//   ne_10m_admin_1_states_provinces → 一级行政区（按国家拆分，服务端按需下发）
//   ne_50m_populated_places_simple  → 主要城市标签
// 用法：bun scripts/prepare-geo-data.mjs
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const SRC = path.join(ROOT, "data", "geo-src");
const CLIENT_OUT = path.join(ROOT, "client", "src", "geo", "data");
const SERVER_OUT = path.join(ROOT, "server", "geo");
fs.mkdirSync(CLIENT_OUT, { recursive: true });
fs.mkdirSync(path.join(SERVER_OUT, "admin1"), { recursive: true });

const R_KM = 6371.0088;
const RAD = Math.PI / 180;

const round2 = (v) => Math.round(v * 100) / 100;

/** 球面多边形环面积（km²，带符号；经度差按最短弧处理，支持跨日期变更线）。 */
function ringAreaKm2(flat) {
  const n = flat.length / 2;
  if (n < 3) return 0;
  let total = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const lon1 = flat[i * 2] * RAD;
    const lat1 = flat[i * 2 + 1] * RAD;
    const lon2 = flat[j * 2] * RAD;
    const lat2 = flat[j * 2 + 1] * RAD;
    let dlon = lon2 - lon1;
    if (dlon > Math.PI) dlon -= 2 * Math.PI;
    if (dlon < -Math.PI) dlon += 2 * Math.PI;
    total += dlon * (2 + Math.sin(lat1) + Math.sin(lat2));
  }
  return (total * R_KM * R_KM) / 2;
}

/** 点到闭合折线的垂直距离（经纬度平面近似，仅用于简化）。 */
function segDistSq(px, py, ax, ay, bx, by) {
  let dx = bx - ax;
  let dy = by - ay;
  if (dx === 0 && dy === 0) return (px - ax) ** 2 + (py - ay) ** 2;
  let t = ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy);
  t = Math.max(0, Math.min(1, t));
  const x = ax + t * dx;
  const y = ay + t * dy;
  return (px - x) ** 2 + (py - y) ** 2;
}

function dp(flat, tol) {
  const n = flat.length / 2;
  if (n <= 4) return flat;
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  const tolSq = tol * tol;
  while (stack.length) {
    const [s, e] = stack.pop();
    let maxD = -1;
    let idx = -1;
    const ax = flat[s * 2], ay = flat[s * 2 + 1], bx = flat[e * 2], by = flat[e * 2 + 1];
    for (let i = s + 1; i < e; i++) {
      const d = segDistSq(flat[i * 2], flat[i * 2 + 1], ax, ay, bx, by);
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > tolSq && idx > 0) {
      keep[idx] = 1;
      stack.push([s, idx], [idx, e]);
    }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(flat[i * 2], flat[i * 2 + 1]);
  return out;
}

/** 圆整 + 去重 + DP 简化 + 去闭合重复点。 */
function cleanRing(ring, tol) {
  let flat = [];
  let lastX = NaN, lastY = NaN;
  let prevX = null, prevY = null;
  for (const [x, y] of ring) {
    const rx = round2(x), ry = round2(y);
    if (rx === lastX && ry === lastY) continue;
    flat.push(rx, ry);
    lastX = rx; lastY = ry;
  }
  // 去掉首尾重复闭合点
  const n = flat.length / 2;
  if (n > 2 && flat[0] === flat[(n - 1) * 2] && flat[1] === flat[(n - 1) * 2 + 1]) {
    flat = flat.slice(0, (n - 1) * 2);
  }
  if (flat.length < 6) return null;
  if (tol > 0) flat = dp(flat, tol);
  if (flat.length < 6) return null;
  // 清理经度越界（个别数据存在 180.00000001）
  for (let i = 0; i < flat.length; i += 2) {
    if (flat[i] > 180) flat[i] = 180;
    if (flat[i] < -180) flat[i] = -180;
  }
  return flat;
}

function polygonParts(geometry) {
  if (!geometry) return [];
  if (geometry.type === "Polygon") return [geometry.coordinates];
  if (geometry.type === "MultiPolygon") return geometry.coordinates;
  return [];
}

function ringBBox(ring) {
  let minX = 180, minY = 90, maxX = -180, maxY = -90;
  for (let i = 0; i < ring.length; i += 2) {
    const x = ring[i], y = ring[i + 1];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX, maxY];
}

function gcDeg(lat1, lon1, lat2, lon2) {
  const p1 = lat1 * RAD, p2 = lat2 * RAD;
  const dp = (lat2 - lat1) * RAD;
  let dl = (lon2 - lon1) * RAD;
  if (dl > Math.PI) dl -= 2 * Math.PI;
  if (dl < -Math.PI) dl += 2 * Math.PI;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return (2 * Math.asin(Math.min(1, Math.sqrt(a)))) / RAD;
}

// ───────────────────────── 1. 国家多边形 ─────────────────────────
const countriesSrc = JSON.parse(fs.readFileSync(path.join(SRC, "ne_50m_admin_0_countries.geojson"), "utf8"));
const countries = [];
const seenIds = new Map();
for (const f of countriesSrc.features) {
  const p = f.properties;
  const id = String(p.ADM0_A3 || p.ISO_A3_EH || p.ISO_A3 || "").trim();
  if (!id || id === "-99") continue;
  if (seenIds.has(id)) { console.warn("duplicate ADM0_A3 skipped:", id, p.NAME); continue; }
  const polys = [];
  for (const poly of polygonParts(f.geometry)) {
    const outer = cleanRing(poly[0], 0.008);
    if (!outer) continue;
    const outerArea = Math.abs(ringAreaKm2(outer));
    const rings = [outer];
    for (let k = 1; k < poly.length; k++) {
      const hole = cleanRing(poly[k], 0.008);
      if (!hole) continue;
      if (Math.abs(ringAreaKm2(hole)) < 0.004) continue; // 忽略极小洞
      rings.push(hole);
    }
    polys.push({ rings, area: outerArea });
  }
  if (!polys.length) continue;
  polys.sort((a, b) => b.area - a.area);
  const largest = polys[0].area;
  // 多岛/多主体：面积 ≥ 最大块 25% 的块参与聚焦跨度（排除海外飞地，如阿拉斯加 21%）
  const mainPolys = polys.filter((p) => p.area >= largest * 0.25);
  let areaKm2 = 0;
  for (const p of polys) {
    areaKm2 += Math.abs(ringAreaKm2(p.rings[0]));
    for (let k = 1; k < p.rings.length; k++) areaKm2 -= Math.abs(ringAreaKm2(p.rings[k]));
  }
  const label = [round2(p.LABEL_X ?? p.LONGITUDE ?? 0), round2(p.LABEL_Y ?? p.LATITUDE ?? 0)];
  // 计算主块包围盒与聚焦角半径（自标注点至主块任意顶点的最大大圆角距）
  let bbox = [180, 90, -180, -90];
  let spanDeg = 0;
  for (const p of mainPolys) {
    const b = ringBBox(p.rings[0]);
    bbox = [Math.min(bbox[0], b[0]), Math.min(bbox[1], b[1]), Math.max(bbox[2], b[2]), Math.max(bbox[3], b[3])];
    for (let i = 0; i < p.rings[0].length; i += 2) {
      const d = gcDeg(label[1], label[0], p.rings[0][i + 1], p.rings[0][i]);
      if (d > spanDeg) spanDeg = d;
    }
  }
  // 跨日期变更线（如俄罗斯楚科奇、斐济）：标注点与主块经度差超过 180 时用主块中心兜底
  if (spanDeg > 120) spanDeg = 120;
  countries.push({
    id,
    name: p.NAME_ZH || p.NAME || id,
    nameEn: p.NAME_EN || p.NAME || id,
    continent: p.CONTINENT || "",
    label,
    bbox,
    area: Math.round(areaKm2),
    span: Math.round(spanDeg * 10) / 10,
    polys: polys.map((p) => p.rings.map((r) => r.map((v) => Math.round(v * 100) / 100))),
  });
  seenIds.set(id, true);
}

const countriesOut = {
  meta: {
    source: "Natural Earth 1:50m Admin 0 Countries (ne_50m_admin_0_countries)",
    license: "Public Domain",
    url: "https://www.naturalearthdata.com/",
    builtAt: new Date().toISOString(),
    note: "坐标保留 2 位小数，线简化容差 0.008°；仅作新闻地理示意，不代表任何边界立场。",
  },
  countries,
};
fs.writeFileSync(path.join(CLIENT_OUT, "countries.json"), JSON.stringify(countriesOut));
fs.writeFileSync(path.join(SERVER_OUT, "countries.json"), JSON.stringify(countriesOut));
console.log(`[countries] ${countries.length} features, client json ${(fs.statSync(path.join(CLIENT_OUT, "countries.json")).size / 1024).toFixed(0)} KB`);

// 特殊国家抽查
const spot = ["CHN", "JPN", "USA", "RUS", "SGP", "IDN", "FRA"];
for (const id of spot) {
  const c = countries.find((x) => x.id === id);
  console.log(`  ${id} ${c?.name} label=${c?.label} bbox=${c?.bbox?.map((v) => Math.round(v))} area=${c?.area} span=${c?.span}° polys=${c?.polys.length}`);
}

// ───────────────────────── 2. 一级行政区 ─────────────────────────
const adminSrc = JSON.parse(fs.readFileSync(path.join(SRC, "ne_10m_admin_1_states_provinces.geojson"), "utf8"));
const byCountry = new Map();
for (const f of adminSrc.features) {
  const p = f.properties;
  const cc = String(p.adm0_a3 || "").trim();
  if (!cc || cc === "-99") continue;
  const polys = [];
  for (const poly of polygonParts(f.geometry)) {
    const outer = cleanRing(poly[0], 0.012);
    if (!outer) continue;
    if (Math.abs(ringAreaKm2(outer)) < 0.0015) continue; // 10m 碎岛过滤（约 15 km² 以下）
    const rings = [outer];
    for (let k = 1; k < poly.length; k++) {
      const hole = cleanRing(poly[k], 0.012);
      if (hole && Math.abs(ringAreaKm2(hole)) >= 0.01) rings.push(hole);
    }
    polys.push(rings);
  }
  if (!polys.length) continue;
  if (!byCountry.has(cc)) byCountry.set(cc, []);
  byCountry.get(cc).push({
    id: p.adm1_code || `${cc}-${byCountry.get(cc).length + 1}`,
    name: p.name_zh || p.name || p.name_en || "未命名",
    nameEn: p.name_en || p.name || "",
    type: p.type_en || p.type || "",
    c: [round2(p.longitude ?? 0), round2(p.latitude ?? 0)],
    polys,
  });
}
const adminIndex = {};
let adminTotalBytes = 0;
for (const [cc, provinces] of byCountry) {
  const out = {
    code: cc,
    source: "Natural Earth 1:10m Admin 1 States/Provinces (ne_10m_admin_1_states_provinces)",
    license: "Public Domain",
    provinces,
  };
  const file = path.join(SERVER_OUT, "admin1", `${cc}.json`);
  const text = JSON.stringify(out);
  fs.writeFileSync(file, text);
  adminIndex[cc] = provinces.length;
  adminTotalBytes += text.length;
}
fs.writeFileSync(path.join(SERVER_OUT, "admin1", "index.json"), JSON.stringify(adminIndex));
console.log(`[admin1] ${byCountry.size} countries, ${Object.values(adminIndex).reduce((a, b) => a + b, 0)} provinces, total ${(adminTotalBytes / 1024 / 1024).toFixed(1)} MB`);

// ───────────────────────── 3. 主要城市 ─────────────────────────
const placesSrc = JSON.parse(fs.readFileSync(path.join(SRC, "ne_50m_populated_places_simple.geojson"), "utf8"));
const cities = [];
for (const f of placesSrc.features) {
  const p = f.properties;
  const pop = Number(p.pop_max) || 0;
  const cap = Number(p.adm0cap) === 1;
  if (!(cap || pop >= 100000 || Number(p.worldcity) === 1)) continue;
  cities.push({
    n: p.nameascii || p.name,
    c: [round2(p.longitude), round2(p.latitude)],
    cc: p.adm0_a3 || "",
    cap: cap ? 1 : 0,
    pop: Math.round(pop / 1000) / 10, // 千人单位 → 万？存千，前端格式化
    r: p.rank_max ?? 0,
  });
}
fs.writeFileSync(path.join(CLIENT_OUT, "cities.json"), JSON.stringify({
  meta: { source: "Natural Earth 1:50m Populated Places (ne_50m_populated_places_simple)", license: "Public Domain" },
  cities,
}));
console.log(`[cities] ${cities.length} cities, ${(fs.statSync(path.join(CLIENT_OUT, "cities.json")).size / 1024).toFixed(0)} KB`);