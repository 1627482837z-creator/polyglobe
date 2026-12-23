/**
 * POLYGLOBE AI — 国家简报（B4）
 *
 * GET /api/ai/briefing/:iso 只读 ai_briefings（6h 缓存表），绝不在请求路径调用模型。
 * 没有记录或 brief_zh 为空时诚实返回 available:false + 数据不足说明，绝不编造；
 * 同时附带当前快照的 liveStats（相关新闻/已分析/已入选/事件数），供界面说明"为什么暂无简报"。
 */
import type { Database } from "bun:sqlite";
import type { NewsItem } from "../schema";
import { iso3ToChannel } from "./iso";

export const BRIEFING_CACHE_TTL_HOURS = 6;
export const BRIEFING_CACHE_TTL_MS = BRIEFING_CACHE_TTL_HOURS * 3600_000;
export const BRIEFING_PROMPT_VERSION = "br1";

export type BriefingLiveStats = {
  channelId: string | null;
  newsCount: number;
  analyzedCount: number;
  selectedCount: number;
  eventsCount: number;
};

export type BriefingSnapshotChannel = { id: string; items: NewsItem[] };

export type AiBriefingResponse =
  | {
      available: true;
      iso: string;
      asOf: string;
      briefZh: string;
      stats: Record<string, unknown>;
      liveStats: BriefingLiveStats;
      model: string;
      promptVersion: string;
      updatedAt: string;
      cached: true;
      stale: boolean;
      cacheTtlHours: 6;
    }
  | {
      available: false;
      iso: string;
      reason: "no_data" | "invalid_iso";
      message: string;
      liveStats: BriefingLiveStats;
      cacheTtlHours: 6;
    };

type BriefingRow = {
  iso: string;
  as_of: string;
  brief_zh: string;
  stats_json: string;
  model: string;
  prompt_version: string;
  updated_at: number;
};

function parseObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function parseArray(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function countOne(sqlite: Database, sql: string, args: (string | number)[]): number {
  try {
    const r = sqlite.query(sql).get(...args) as { n?: number } | null;
    return Number(r?.n ?? 0);
  } catch {
    return 0;
  }
}

export function liveStatsFor(
  sqlite: Database,
  isoInput: string,
  channels: BriefingSnapshotChannel[] | undefined,
): BriefingLiveStats {
  const iso = isoInput.trim().toUpperCase();
  const channelId = iso3ToChannel(iso);
  const channel = channelId ? channels?.find((c) => c.id === channelId) : undefined;
  const newsCount = channel?.items?.length ?? 0;
  const analyzedCount = channelId
    ? countOne(sqlite, "SELECT COUNT(*) AS n FROM ai_analyses WHERE channel_id = ?", [channelId])
    : 0;
  const selectedCount = channelId
    ? countOne(sqlite, "SELECT COUNT(*) AS n FROM ai_analyses WHERE channel_id = ? AND selected = 1", [channelId])
    : 0;
  let eventsCount = 0;
  try {
    const rows = sqlite.query("SELECT countries_json FROM ai_events").all() as { countries_json: string }[];
    for (const r of rows) {
      if (parseArray(r.countries_json).some((c) => c.toUpperCase() === iso)) eventsCount += 1;
    }
  } catch {
    /* 事件表尚未写入时按 0 计 */
  }
  return { channelId, newsCount, analyzedCount, selectedCount, eventsCount };
}

export function buildBriefingResponse(
  sqlite: Database,
  isoInput: string,
  opts: { channels?: BriefingSnapshotChannel[]; now?: number } = {},
): AiBriefingResponse {
  const iso = isoInput.trim().toUpperCase();
  const now = opts.now ?? Date.now();
  if (!/^[A-Z]{3}$/.test(iso)) {
    return {
      available: false,
      iso,
      reason: "invalid_iso",
      message: "国家代码无效：需要 3 位 ISO3 字母代码（例如 CHN / USA / JPN）。",
      liveStats: { channelId: null, newsCount: 0, analyzedCount: 0, selectedCount: 0, eventsCount: 0 },
      cacheTtlHours: 6,
    };
  }
  const liveStats = liveStatsFor(sqlite, iso, opts.channels);
  let row: BriefingRow | null = null;
  try {
    row = (sqlite.query("SELECT * FROM ai_briefings WHERE iso = ?").get(iso) as BriefingRow | null) ?? null;
  } catch {
    row = null;
  }
  const briefZh = row?.brief_zh?.trim() ?? "";
  if (!row || !briefZh) {
    return {
      available: false,
      iso,
      reason: "no_data",
      message: "AI 国家简报暂不可用：该国家当前新闻样本不足，或简报尚未生成。简报只基于已抓取的新闻内容，不会编造。",
      liveStats,
      cacheTtlHours: 6,
    };
  }
  const updatedMs = Number(row.updated_at) || 0;
  const updatedAt = new Date(updatedMs || now).toISOString();
  return {
    available: true,
    iso,
    asOf: row.as_of?.trim() || updatedAt,
    briefZh,
    stats: parseObject(row.stats_json),
    liveStats,
    model: row.model ?? "",
    promptVersion: row.prompt_version ?? "",
    updatedAt,
    cached: true,
    stale: updatedMs > 0 ? now - updatedMs > BRIEFING_CACHE_TTL_MS : true,
    cacheTtlHours: 6,
  };
}