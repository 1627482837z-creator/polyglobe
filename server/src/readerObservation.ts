/**
 * 阶段3.3 verified-full 一周只读观察日志。
 * 只记录阅读状态分布与 verified-full 条目的首次出现/状态变化/退出，
 * 原因可证则记、不可证标 unknown；绝不改变判定、TTL 或质量门。
 * 保留 8 天（覆盖一周观察 + 余量），旧代码忽略新表。
 */
import type { Database } from "bun:sqlite";
import { normalizeUrl } from "./rss";
import type { NewsItem, ReaderState } from "./schema";

export const OBSERVATION_RETENTION_MS = 8 * 24 * 3600_000;

export type ObsChannel = { id: string; items: NewsItem[] };
export type ObsEvent = {
  itemKey: string; url: string; channelId: string;
  fromState: string | null; toState: string | null; reason: string;
};

export function observationItemKey(item: NewsItem): string {
  return normalizeUrl(item.canonicalUrl || item.originalUrl || item.url);
}

export function countReaderStates(channels: ObsChannel[]) {
  const counts: Record<ReaderState, number> = {
    "verified-full": 0, "summary-only": 0, "verified-failed": 0,
    unverified: 0, unresolvable: 0, "publisher-only": 0,
  };
  let total = 0;
  for (const c of channels) for (const it of c.items) {
    total++;
    const st = it.readerState ?? "unverified";
    if (st in counts) counts[st]++;
  }
  return { total, counts };
}

type PrevItem = { item_key: string; url: string; channel_id: string; current_state: string; exited_at: number | null };

/** 纯函数：由上一快照条目与当前条目算 verified-full 相关事件（供测试）。 */
export function diffVerifiedFull(
  prev: PrevItem[],
  channels: ObsChannel[],
  atMs: number,
): ObsEvent[] {
  const prevByKey = new Map(prev.map((p) => [p.item_key, p]));
  const currentKeys = new Set<string>();
  const events: ObsEvent[] = [];
  for (const c of channels) for (const it of c.items) {
    const key = observationItemKey(it);
    currentKeys.add(key);
    const st = it.readerState ?? "unverified";
    const p = prevByKey.get(key);
    const wasVerified = p && p.exited_at === null && p.current_state === "verified-full";
    if (st === "verified-full" && !wasVerified) {
      events.push({ itemKey: key, url: it.url, channelId: c.id,
        fromState: p && p.exited_at === null ? p.current_state : null,
        toState: st, reason: p ? "re-entered-or-reverified" : "first-observed-verified-full" });
    } else if (wasVerified && st !== "verified-full") {
      const exp = Date.parse(it.articleVerdictExpiresAt ?? "");
      events.push({ itemKey: key, url: it.url, channelId: c.id,
        fromState: "verified-full", toState: st,
        reason: Number.isFinite(exp) && exp <= atMs ? "verdict-ttl-expired" : "unknown" });
    }
  }
  for (const p of prev) {
    if (p.exited_at !== null || currentKeys.has(p.item_key)) continue;
    if (p.current_state === "verified-full") {
      // 滚出列表与 L1 去重计数变化无法从快照区分，不猜。
      events.push({ itemKey: p.item_key, url: p.url, channelId: p.channel_id,
        fromState: "verified-full", toState: null, reason: "unknown-left-list" });
    }
  }
  return events;
}

/** 记录一次观察快照（按 version 去重）；表不存在时静默跳过不拖垮主链。 */
export function recordReaderObservation(
  sqlite: Database, version: string, channels: ObsChannel[], atMs: number = Date.now(),
): { recorded: boolean; total: number; counts: Record<ReaderState, number> } {
  const { total, counts } = countReaderStates(channels);
  try {
    const exists = sqlite.query("SELECT version FROM reader_observation_snapshots WHERE version=?").get(version);
    if (exists) return { recorded: false, total, counts };
    const prev = sqlite.query(
      "SELECT item_key,url,channel_id,current_state,exited_at FROM reader_observation_items",
    ).all() as PrevItem[];
    const events = diffVerifiedFull(prev, channels, atMs);
    const tx = sqlite.transaction(() => {
      sqlite.query("INSERT INTO reader_observation_snapshots(version,snapshot_at,total,counts_json) VALUES(?,?,?,?)")
        .run(version, atMs, total, JSON.stringify(counts));
      const currentKeys = new Set<string>();
      for (const c of channels) for (const it of c.items) {
        const key = observationItemKey(it);
        currentKeys.add(key);
        const st = it.readerState ?? "unverified";
        const p = prev.find((x) => x.item_key === key);
        const changed = !p || p.current_state !== st || p.exited_at !== null;
        sqlite.query(`INSERT INTO reader_observation_items
          (item_key,url,channel_id,title,source,current_state,first_seen_at,last_seen_at,last_change_at,exited_at,change_reason)
          VALUES(?,?,?,?,?,?,?,?,?,NULL,?)
          ON CONFLICT(item_key) DO UPDATE SET url=excluded.url,channel_id=excluded.channel_id,
            title=excluded.title,source=excluded.source,current_state=excluded.current_state,
            last_seen_at=excluded.last_seen_at,
            last_change_at=CASE WHEN reader_observation_items.current_state<>excluded.current_state
              OR reader_observation_items.exited_at IS NOT NULL THEN excluded.last_change_at
              ELSE reader_observation_items.last_change_at END,
            exited_at=NULL,change_reason=excluded.change_reason`)
          .run(key, it.url, c.id, (it.title ?? "").slice(0, 200), (it.source ?? "").slice(0, 80),
            st, atMs, atMs, atMs, changed ? "observed" : "unchanged");
      }
      for (const p of prev) {
        if (p.exited_at === null && !currentKeys.has(p.item_key)) {
          sqlite.query("UPDATE reader_observation_items SET exited_at=?,last_change_at=?,change_reason='unknown-left-list' WHERE item_key=?")
            .run(atMs, atMs, p.item_key);
        }
      }
      for (const e of events) {
        sqlite.query("INSERT INTO reader_observation_events(at,item_key,url,channel_id,from_state,to_state,reason) VALUES(?,?,?,?,?,?,?)")
          .run(atMs, e.itemKey, e.url, e.channelId, e.fromState, e.toState, e.reason);
      }
      const cutoff = atMs - OBSERVATION_RETENTION_MS;
      sqlite.query("DELETE FROM reader_observation_snapshots WHERE snapshot_at<?").run(cutoff);
      sqlite.query("DELETE FROM reader_observation_events WHERE at<?").run(cutoff);
      sqlite.query("DELETE FROM reader_observation_items WHERE exited_at IS NOT NULL AND exited_at<?").run(cutoff);
    });
    tx();
    return { recorded: true, total, counts };
  } catch (err) {
    console.warn("[observation] 记录失败（不影响主链）：", (err as Error).message);
    return { recorded: false, total, counts };
  }
}

export function getReaderObservationSummary(sqlite: Database) {
  try {
    const latest = sqlite.query(
      "SELECT version,snapshot_at,total,counts_json FROM reader_observation_snapshots ORDER BY snapshot_at DESC LIMIT 1",
    ).get() as { version: string; snapshot_at: number; total: number; counts_json: string } | null;
    if (!latest) return { snapshots: 0, latest: null, verifiedFullItems: [], recentEvents: [] };
    const snapCount = (sqlite.query("SELECT COUNT(*) AS n FROM reader_observation_snapshots").get() as { n: number }).n;
    const verifiedFullItems = sqlite.query(
      `SELECT item_key,url,channel_id,title,source,first_seen_at,last_seen_at,last_change_at
       FROM reader_observation_items WHERE current_state='verified-full' AND exited_at IS NULL ORDER BY last_change_at DESC`,
    ).all();
    const recentEvents = sqlite.query(
      "SELECT at,item_key,url,channel_id,from_state,to_state,reason FROM reader_observation_events ORDER BY at DESC,id DESC LIMIT 50",
    ).all();
    return {
      snapshots: snapCount,
      latest: { version: latest.version, snapshotAt: new Date(latest.snapshot_at).toISOString(),
        total: latest.total, counts: JSON.parse(latest.counts_json) },
      verifiedFullItems, recentEvents,
    };
  } catch {
    return { snapshots: 0, latest: null, verifiedFullItems: [], recentEvents: [] };
  }
}
