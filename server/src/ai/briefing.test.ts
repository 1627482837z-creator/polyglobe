/**
 * B4 单测：AI 国家简报只读接口（6h 缓存标记、无数据诚实降级、liveStats、非法 ISO）。
 */
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { NewsItem } from "../schema";
import { BRIEFING_CACHE_TTL_MS, buildBriefingResponse, type BriefingSnapshotChannel } from "./briefing";

const NOW = Date.parse("2026-12-23T12:00:00.000Z");

function memDb(): Database {
  const db = new Database(":memory:");
  db.exec(readFileSync(join(import.meta.dir, "../../../drizzle/0022_ai_intel.sql"), "utf-8"));
  return db;
}

function news(url: string): NewsItem {
  return { rank: 1, title: "t", url, source: "Source", publishedAt: new Date(NOW - 3600_000).toISOString() } as NewsItem;
}

function seedAnalysis(db: Database, key: string, channel: string, selected: number) {
  db.query(
    `INSERT INTO ai_analyses (item_key, url, channel_id, source, score, selected, title_zh, summary_zh, countries_json, analyzed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(key, `https://example.test/${key}`, channel, "Source", 80, selected, "标题", "摘要", JSON.stringify(["CHN"]), NOW - 3600_000);
}

describe("buildBriefingResponse：只读 ai_briefings，无数据不编造", () => {
  test("无记录 → available:false no_data + 当前快照 liveStats", () => {
    const db = memDb();
    const channels: BriefingSnapshotChannel[] = [
      { id: "cn", items: [news("https://example.test/a"), news("https://example.test/b"), news("https://example.test/c")] },
    ];
    seedAnalysis(db, "k1", "cn", 1);
    seedAnalysis(db, "k2", "cn", 0);
    db.query(
      `INSERT INTO ai_events (event_key,title_zh,summary_zh,heat,participants,item_keys_json,countries_json,window_end,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run("evt-rule-x", "", "", 12.3, 2, "[]", JSON.stringify(["CHN", "JPN"]), NOW, NOW);

    const r = buildBriefingResponse(db, "chn", { channels, now: NOW });
    expect(r.available).toBe(false);
    if (r.available) return;
    expect(r.iso).toBe("CHN");
    expect(r.reason).toBe("no_data");
    expect(r.message).toContain("不会编造");
    expect(r.cacheTtlHours).toBe(6);
    expect(r.liveStats).toEqual({ channelId: "cn", newsCount: 3, analyzedCount: 2, selectedCount: 1, eventsCount: 1 });

    const none = buildBriefingResponse(db, "DZA", { channels, now: NOW });
    expect(none.available).toBe(false);
    if (none.available) return;
    expect(none.liveStats).toEqual({ channelId: null, newsCount: 0, analyzedCount: 0, selectedCount: 0, eventsCount: 0 });
  });

  test("有记录 → available:true + 6h 缓存 TTL/stale 标记 + stats 解析", () => {
    const db = memDb();
    const updated = NOW - 3600_000;
    db.query(
      `INSERT INTO ai_briefings (iso, as_of, brief_zh, stats_json, model, prompt_version, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("USA", "2026-12-23T10:00:00.000Z", "美国国会通过临时拨款法案，避免政府停摆。", JSON.stringify({ newsCount: 8, sourceCount: 5 }), "glm-4.7-flash", "br1", updated);

    const fresh = buildBriefingResponse(db, "usa", { channels: [], now: NOW });
    expect(fresh.available).toBe(true);
    if (!fresh.available) return;
    expect(fresh.iso).toBe("USA");
    expect(fresh.briefZh).toContain("临时拨款法案");
    expect(fresh.asOf).toBe("2026-12-23T10:00:00.000Z");
    expect(fresh.stats).toEqual({ newsCount: 8, sourceCount: 5 });
    expect(fresh.model).toBe("glm-4.7-flash");
    expect(fresh.promptVersion).toBe("br1");
    expect(fresh.cached).toBe(true);
    expect(fresh.stale).toBe(false);
    expect(fresh.cacheTtlHours).toBe(6);

    const stale = buildBriefingResponse(db, "USA", { now: updated + BRIEFING_CACHE_TTL_MS + 1 });
    expect(stale.available).toBe(true);
    if (!stale.available) return;
    expect(stale.stale).toBe(true);
  });

  test("记录存在但 brief_zh 为空 → 按无数据返回；非法 ISO → invalid_iso", () => {
    const db = memDb();
    db.query(
      `INSERT INTO ai_briefings (iso, as_of, brief_zh, stats_json, model, prompt_version, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("JPN", "", "   ", "{}", "", "", NOW);
    const empty = buildBriefingResponse(db, "JPN", { now: NOW });
    expect(empty.available).toBe(false);
    if (empty.available) return;
    expect(empty.reason).toBe("no_data");

    const bad = buildBriefingResponse(db, "CH", { now: NOW });
    expect(bad.available).toBe(false);
    if (bad.available) return;
    expect(bad.reason).toBe("invalid_iso");
    expect(bad.liveStats.channelId).toBeNull();
  });
});