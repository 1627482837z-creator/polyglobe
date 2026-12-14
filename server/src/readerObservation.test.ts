import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { countReaderStates, diffVerifiedFull, getReaderObservationSummary, recordReaderObservation } from "./readerObservation";
import type { NewsItem } from "./schema";

const item = (url: string, st: NewsItem["readerState"], extra: Partial<NewsItem> = {}): NewsItem =>
  ({ rank: 1, title: "t", url, source: "s", publishedAt: null, readerState: st, ...extra });

function tempSqlite() {
  const sqlite = new Database(":memory:");
  sqlite.exec(readFileSync(join(process.cwd(), "drizzle", "0015_reader_observation.sql"), "utf-8"));
  return sqlite;
}

describe("readerObservation（阶段3.3 只读观察）", () => {
  test("五态计数闭合", () => {
    const { total, counts } = countReaderStates([{ id: "cn", items: [
      item("https://a.com/1", "verified-full"), item("https://a.com/2", "unverified"),
      item("https://a.com/3", "verified-failed")] }]);
    expect(total).toBe(3);
    expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(3);
    expect(counts["verified-full"]).toBe(1);
  });
  test("verified 进出与 TTL 原因，退出不猜", () => {
    const prev = [
      { item_key: "https://a.com/1", url: "https://a.com/1", channel_id: "cn", current_state: "verified-full", exited_at: null },
      { item_key: "https://a.com/2", url: "https://a.com/2", channel_id: "cn", current_state: "verified-full", exited_at: null },
    ];
    const ev = diffVerifiedFull(prev, [{ id: "cn", items: [
      item("https://a.com/1", "unverified", { articleVerdictExpiresAt: new Date(1000).toISOString() }),
      item("https://a.com/3", "verified-full")] }], 2000);
    expect(ev.map((e) => e.reason).sort()).toEqual(
      ["first-observed-verified-full", "unknown-left-list", "verdict-ttl-expired"]);
  });
  test("落库按 version 去重，摘要可读回", () => {
    const sqlite = tempSqlite();
    const ch = [{ id: "cn", items: [item("https://a.com/1", "verified-full")] }];
    expect(recordReaderObservation(sqlite, "v1", ch, 1000).recorded).toBe(true);
    expect(recordReaderObservation(sqlite, "v1", ch, 2000).recorded).toBe(false);
    recordReaderObservation(sqlite, "v2", [{ id: "cn", items: [] }], 3000);
    const sum = getReaderObservationSummary(sqlite);
    expect(sum.snapshots).toBe(2);
    expect(sum.latest?.total).toBe(0);
    expect(sum.recentEvents.length).toBe(2);
  });
});
