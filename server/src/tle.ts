import * as satellite from "satellite.js";
import { eq } from "drizzle-orm";
import { db } from "./db";
import { tleCache } from "./schema";

const TLE_SOURCES = [
  // 优先 TLE 文本格式
  "https://celestrak.org/NORAD/elements/gp.php?CATNR=25544&FORMAT=TLE",
  // 备用 JSON 格式（同一接口；实测本机网络下两者均不稳定，见 README）
  "https://celestrak.org/NORAD/elements/gp.php?CATNR=25544&FORMAT=JSON",
];
const TLE_MAX_AGE_MS = 6 * 60 * 60 * 1000; // TLE 缓存 6 小时
const FETCH_TIMEOUT_MS = 15_000;

export type IssPosition =
  | {
      available: true;
      lat: number;
      lon: number;
      altKm: number;
      velKmS: number;
      timestamp: string;
      tleAgeMs: number;
    }
  | { available: false; reason: string };

async function fetchWithTimeout(url: string): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

function parseTle(text: string): { line1: string; line2: string } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  // JSON 格式：[{..., "TLE_LINE1": "...", "TLE_LINE2": "..."}]
  if (trimmed.startsWith("[")) {
    try {
      const arr = JSON.parse(trimmed) as {
        TLE_LINE1?: string;
        TLE_LINE2?: string;
      }[];
      const first = arr[0];
      if (first?.TLE_LINE1 && first?.TLE_LINE2)
        return { line1: first.TLE_LINE1, line2: first.TLE_LINE2 };
    } catch {
      return null;
    }
    return null;
  }
  const lines = trimmed
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const l1 = lines.find((l) => l.startsWith("1 "));
  const l2 = lines.find((l) => l.startsWith("2 "));
  return l1 && l2 ? { line1: l1, line2: l2 } : null;
}

/** 尝试更新 TLE 缓存；全部源失败时返回 false（不抛错，不编造轨道数据）。 */
export async function refreshTleCache(): Promise<boolean> {
  for (const src of TLE_SOURCES) {
    try {
      const tle = parseTle(await fetchWithTimeout(src));
      if (!tle) continue;
      // 校验 TLE 能被 SGP4 解析
      satellite.twoline2satrec(tle.line1, tle.line2);
      const now = Date.now();
      await db
        .insert(tleCache)
        .values({ id: 1, line1: tle.line1, line2: tle.line2, fetchedAt: now })
        .onConflictDoUpdate({
          target: tleCache.id,
          set: { line1: tle.line1, line2: tle.line2, fetchedAt: now },
        });
      return true;
    } catch (err) {
      console.warn(`[tle] source failed ${src}:`, (err as Error).message);
    }
  }
  return false;
}

export async function getIssPosition(): Promise<IssPosition> {
  const rows = await db.select().from(tleCache).where(eq(tleCache.id, 1));
  let row = rows[0];
  const stale = !row || Date.now() - row.fetchedAt > TLE_MAX_AGE_MS;
  if (stale) {
    const ok = await refreshTleCache();
    if (ok) {
      const fresh = await db
        .select()
        .from(tleCache)
        .where(eq(tleCache.id, 1));
      row = fresh[0];
    }
  }
  if (!row) {
    return {
      available: false,
      reason:
        "TLE 数据源（celestrak.org）当前不可达，且本地无缓存，无法推算 ISS 位置；请检查服务器出网后重试",
    };
  }
  try {
    const satrec = satellite.twoline2satrec(row.line1, row.line2);
    const now = new Date();
    const pv = satellite.propagate(satrec, now);
    if (!pv || typeof pv.position === "boolean" || !pv.position) {
      return { available: false, reason: "SGP4 推算失败（轨道数据过期或无效）" };
    }
    const gd = satellite.eciToGeodetic(pv.position, satellite.gstime(now));
    const lat = satellite.degreesLat(gd.latitude);
    const lon = satellite.degreesLong(gd.longitude);
    const vel = pv.velocity;
    const speed =
      typeof vel === "object" && vel
        ? Math.hypot(vel.x, vel.y, vel.z)
        : NaN;
    return {
      available: true,
      lat: Number(lat.toFixed(4)),
      lon: Number(lon.toFixed(4)),
      altKm: Number(gd.height.toFixed(2)),
      velKmS: Number(speed.toFixed(3)),
      timestamp: now.toISOString(),
      tleAgeMs: Date.now() - row.fetchedAt,
    };
  } catch (err) {
    return { available: false, reason: `SGP4 推算异常：${(err as Error).message}` };
  }
}
