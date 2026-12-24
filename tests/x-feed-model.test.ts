import { describe, expect, test } from "bun:test";
import {
  DEFAULT_X_FILTER,
  X_CATEGORY_RULES,
  X_TIME_OPTIONS,
  categoryForHandle,
  countActiveFilters,
  filterXItems,
  formatCardDateTime,
  formatFullDateTime,
  formatLag,
  formatMetricCount,
  groupXItemsByDate,
  initialFor,
} from "../client/src/x/xModel";
import type { XFeedItem } from "../client/src/x/types";

function item(id: string, overrides: Partial<XFeedItem> = {}): XFeedItem {
  return {
    postId: id,
    handle: "Reuters",
    authorName: "Reuters",
    authorVerified: true,
    text: `Real post ${id}`,
    url: `https://x.com/Reuters/status/${id}`,
    lang: "en",
    createdAt: "2026-12-24T02:00:00Z",
    collectedAt: "2026-12-24T02:01:00Z",
    ingestLagMs: 60000,
    tier: 1,
    tierLabel: "T1 权威机构/通讯社",
    countries: [],
    countryConfidence: "none",
    metrics: { likes: 1, retweets: 2, replies: 3, views: 4000 },
    flags: { isRetweet: false, isReply: false, isQuote: false },
    ...overrides,
  };
}

const NOW = Date.parse("2026-12-24T03:15:00Z"); // 11:15 Asia/Shanghai

describe("X Feed 2.0 前端模型（分类、筛选、日期分组）", () => {
  test("分类只依据显式账号规则，未知账号落入其他", () => {
    expect(categoryForHandle("Reuters")).toBe("international");
    expect(categoryForHandle("AFP")).toBe("international");
    expect(categoryForHandle("OpenAI")).toBe("ai");
    expect(categoryForHandle("NVIDIA")).toBe("tech");
    expect(categoryForHandle("NASA")).toBe("tech");
    expect(categoryForHandle("some_new_account")).toBe("other");
    expect(new Set(Object.values(X_CATEGORY_RULES).flat()).size).toBe(20);
  });

  test("筛选保持原始顺序，支持账号、分类、时间、未读与搜索组合", () => {
    const items = [
      item("100", { handle: "OpenAI", authorName: "OpenAI", text: "New model release", createdAt: "2026-12-24T03:00:00Z" }),
      item("200", { handle: "Reuters", text: "Flooding hits Pakistan", createdAt: "2026-12-24T01:00:00Z" }),
      item("300", { handle: "AFP", text: "Older report", createdAt: "2026-12-23T15:00:00Z" }),
      item("400", { handle: "unknown_source", text: "Other source update", createdAt: "2026-12-24T02:30:00Z" }),
    ];
    const read = new Set(["100"]);
    const ids = (filter: Partial<typeof DEFAULT_X_FILTER>) =>
      filterXItems(items, { ...DEFAULT_X_FILTER, ...filter }, read, NOW).map((it) => it.postId);

    expect(ids({})).toEqual(["100", "200", "300", "400"]);
    expect(ids({ category: "international" })).toEqual(["200", "300"]);
    expect(ids({ category: "ai" })).toEqual(["100"]);
    expect(ids({ category: "other" })).toEqual(["400"]);
    expect(ids({ handle: "afp" })).toEqual(["300"]);
    expect(ids({ time: "1h" })).toEqual(["100", "400"]);
    expect(ids({ time: "6h" })).toEqual(["100", "200", "400"]);
    expect(ids({ unreadOnly: true })).toEqual(["200", "300", "400"]);
    expect(ids({ query: "pakistan" })).toEqual(["200"]);
    expect(ids({ query: "@openai" })).toEqual([]); // 搜索正文/账号名/handle，不把 @ 前缀当必匹配
    expect(ids({ query: "openai" })).toEqual(["100"]);
    expect(ids({ category: "international", time: "6h", unreadOnly: true })).toEqual(["200"]);
    expect(countActiveFilters({ ...DEFAULT_X_FILTER, handle: "AFP", time: "24h", unreadOnly: true, query: "report" })).toBe(4);
    expect(X_TIME_OPTIONS.map((o) => o.id)).toEqual(["all", "1h", "6h", "24h"]);
  });

  test("按本地自然日分组并保留组内原顺序", () => {
    const items = [
      item("1", { createdAt: "2026-12-24T03:00:00Z" }),
      item("2", { createdAt: "2026-12-24T01:00:00Z" }),
      item("3", { createdAt: "2026-12-23T15:00:00Z" }), // 上海时间 12-23 23:00
      item("4", { createdAt: "2026-12-23T01:00:00Z" }),
    ];
    const groups = groupXItemsByDate(items, NOW);
    expect(groups.map((g) => g.key)).toEqual(["2026-12-24", "2026-12-23"]);
    expect(groups[0]!.title).toBe("今天");
    expect(groups[0]!.items.map((it) => it.postId)).toEqual(["1", "2"]);
    expect(groups[1]!.title).toBe("昨天");
    expect(groups[1]!.items.map((it) => it.postId)).toEqual(["3", "4"]);
    expect(formatCardDateTime("2026-12-24T03:00:00Z")).toMatch(/^12-24 \d{2}:00$/);
    expect(formatFullDateTime("bad")).toBe("—");
    expect(formatLag(90_000)).toBe("采集延迟 2 分钟");
    expect(formatMetricCount(null)).toBe("—");
    expect(formatMetricCount(12345)).toBe("12.3k");
    expect(initialFor("Reuters", "Reuters")).toBe("R");
    expect(initialFor(null, "")).toBe("?");
  });
});