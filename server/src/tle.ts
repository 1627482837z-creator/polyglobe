import * as satellite from "satellite.js";
import { eq } from "drizzle-orm";
import { db } from "./db";
import { readBodyCapped } from "./limits";
import { tleCache } from "./schema";

const TLE_SOURCES = [
  // 优先 TLE 文本格式
  "https://celestrak.org/NORAD/elements/gp.php?CATNR=25544&FORMAT=TLE",
  // 备用 JSON 格式（同一接口；实测本机网络下两者均不稳定，见 README）
  "https://celestrak.org/NORAD/elements/gp.php?CATNR=25544&FORMAT=JSON",
];
const TLE_MAX_AGE_MS = 6 * 60 * 60 * 1000; // TLE 缓存 6 小时
/** R-06：TLE 硬过期——超过 24 小时的轨道根数不再用于推算位置。 */
export const TLE_HARD_MAX_AGE_MS = 24 * 60 * 60 * 1000;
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
  | { available: false; reason: string; tleAgeMs?: number };

async function fetchWithTimeout(url: string): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // R-04：TLE 文本很小，同样限长读，不用无上限的 res.text()
    const buf = await readBodyCapped(res, "TLE 响应体");
    return buf.toString("utf8");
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

/** R-06：刷新去重锁——并发调用复用同一次拉取，不重复打 CelesTrak。 */
let tleRefreshInFlight: Promise<boolean> | null = null;

/** 尝试更新 TLE 缓存；全部源失败时返回 false（不抛错，不编造轨道数据）。 */
export async function refreshTleCache(): Promise<boolean> {
  if (tleRefreshInFlight) return tleRefreshInFlight;
  tleRefreshInFlight = refreshTleCacheInner();
  try {
    return await tleRefreshInFlight;
  } finally {
    tleRefreshInFlight = null;
  }
}

async function refreshTleCacheInner(): Promise<boolean> {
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
  const ageMs = row ? Date.now() - row.fetchedAt : Number.POSITIVE_INFINITY;
  // R-06：缓存超过 24 小时直接拒绝使用，不再拿过期轨道数据推算位置
  if (row && ageMs > TLE_HARD_MAX_AGE_MS) {
    return {
      available: false,
      reason: `TLE 缓存已超过 24 小时（最后更新于 ${new Date(row.fetchedAt).toISOString()}，约 ${Math.round(ageMs / 3600000)} 小时前），轨道数据已过期，无法推算 ISS 位置；请检查服务器出网后刷新`,
      tleAgeMs: ageMs,
    };
  }
  const stale = !row || ageMs > TLE_MAX_AGE_MS;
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
  // 刷新失败但缓存未满 24 小时：仍用缓存推算，但调用方能从 tleAgeMs
  // 看到它有多旧（前端在 ISS 悬浮提示里显示年龄）。
  const finalAgeMs = Date.now() - row.fetchedAt;
  if (finalAgeMs > TLE_HARD_MAX_AGE_MS) {
    return {
      available: false,
      reason: `TLE 缓存已超过 24 小时（最后更新于 ${new Date(row.fetchedAt).toISOString()}，约 ${Math.round(finalAgeMs / 3600000)} 小时前），轨道数据已过期，无法推算 ISS 位置；请检查服务器出网后刷新`,
      tleAgeMs: finalAgeMs,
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
