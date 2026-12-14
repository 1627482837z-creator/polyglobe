import { describe, expect, test } from "bun:test";
import {
  DEFAULT_NEWS_FILTER,
  filterNews,
  relativeTime,
  sanitizeNewsFilter,
  sourceCounts,
  type NewsFilter,
} from "../../client/src/newsFilter";
import type { NewsItem } from "../../client/src/api";

const NOW = Date.parse("2026-12-14T12:00:00Z");
const iso = (minsAgo: number) => new Date(NOW - minsAgo * 60000).toISOString();

function item(p: Partial<NewsItem>): NewsItem {
  return {
    rank: 1,
    title: "t",
    url: `https://example.com/${Math.random()}`,
    source: "A",
    publishedAt: iso(30),
    publishedAtKind: "exact",
    readerState: "unverified",
    linkKind: "resolved",
    ...p,
  };
}

const f = (p: Partial<NewsFilter>): NewsFilter => ({ ...DEFAULT_NEWS_FILTER, ...p });

describe("阶段3.1 时间筛选口径", () => {
  const items = [
    item({ rank: 1, publishedAt: iso(30) }),
    item({ rank: 2, publishedAt: iso(180) }),
    item({ rank: 3, publishedAt: iso(60 * 30) }),
    item({ rank: 4, publishedAtKind: "date-only", publishedAt: iso(10) }),
    item({ rank: 5, publishedAtKind: "estimated", publishedAt: iso(10) }),
    item({ rank: 6, publishedAtKind: "unknown", publishedAt: null }),
    item({ rank: 7, publishedAtKind: "seen", publishedAt: iso(10) }),
  ];

  test("近1h只算exact，date-only不进小时筛选，不确定组明示排除数", () => {
    const r = filterNews(items, f({ time: "1h" }), NOW);
    expect(r.items.map((i) => i.rank)).toEqual([1]);
    expect(r.dateOnlyExcluded).toBe(1);
    expect(r.uncertainExcluded).toBe(3);
    expect(r.total).toBe(7);
  });

  test("主动包含不确定时 estimated/unknown/seen 进入，date-only 仍不进", () => {
    const r = filterNews(items, f({ time: "1h", includeUncertain: true }), NOW);
    expect(r.items.map((i) => i.rank).sort()).toEqual([1, 5, 6, 7]);
    expect(r.uncertainExcluded).toBe(0);
  });

  test("仅有日期/时间不确定分组各自准确", () => {
    expect(filterNews(items, f({ time: "date-only" }), NOW).items.map((i) => i.rank)).toEqual([4]);
    expect(filterNews(items, f({ time: "uncertain" }), NOW).items.map((i) => i.rank)).toEqual([5, 6, 7]);
  });

  test("近24h exact 边界与未来时间不冒充新鲜", () => {
    const r = filterNews(
      [item({ rank: 1, publishedAt: iso(60 * 24) }), item({ rank: 2, publishedAt: iso(-5) })],
      f({ time: "24h" }),
      NOW,
    );
    expect(r.items.map((i) => i.rank)).toEqual([1]);
  });
});

describe("阶段3.1 来源/类型/五态筛选与计数", () => {
  const items = [
    item({ rank: 1, source: "A", readerState: "verified-full", linkKind: "verified" }),
    item({ rank: 2, source: "A", readerState: "unverified", linkKind: "resolved" }),
    item({ rank: 3, source: "B", readerState: "verified-failed", linkKind: "direct-unverified" }),
    item({ rank: 4, source: "C", readerState: "summary-only", linkKind: "title-matched" }),
  ];

  test("来源多选与来源计数", () => {
    expect(sourceCounts(items)).toEqual([
      { source: "A", count: 2 },
      { source: "B", count: 1 },
      { source: "C", count: 1 },
    ]);
    const r = filterNews(items, f({ sources: ["A", "C"] }), NOW);
    expect(r.items).toHaveLength(3);
    expect(r.total).toBe(4);
  });

  test("五态筛选和=总数口径，摘要不计全文", () => {
    const all = ["verified-full", "summary-only", "verified-failed", "unverified", "unresolvable"] as const;
    const sum = all.reduce(
      (n, s) => n + filterNews(items, f({ states: [s] }), NOW).items.length,
      0,
    );
    expect(sum).toBe(items.length);
    expect(filterNews(items, f({ states: ["verified-full"] }), NOW).items[0].rank).toBe(1);
  });

  test("链接类型筛选按 linkKind，不新造口径", () => {
    expect(filterNews(items, f({ linkKind: "title-matched" }), NOW).items.map((i) => i.rank)).toEqual([4]);
  });

  test("组合筛选计数准确", () => {
    const r = filterNews(items, f({ sources: ["A"], states: ["unverified"] }), NOW);
    expect(r.items.map((i) => i.rank)).toEqual([2]);
  });
});

describe("阶段3.1 排序/相对时间/偏好兼容", () => {
  test("最新排序 exact 降序、非 exact 沉底", () => {
    const items = [
      item({ rank: 1, publishedAt: iso(300) }),
      item({ rank: 2, publishedAtKind: "unknown", publishedAt: null }),
      item({ rank: 3, publishedAt: iso(10) }),
    ];
    expect(filterNews(items, f({ sort: "latest" }), NOW).items.map((i) => i.rank)).toEqual([3, 1, 2]);
  });

  test("相对时间仅 exact", () => {
    expect(relativeTime(item({ publishedAt: iso(5) }), NOW)).toBe("5 分钟前");
    expect(relativeTime(item({ publishedAtKind: "date-only" }), NOW)).toBe("");
    expect(relativeTime(item({ publishedAtKind: "estimated" }), NOW)).toBe("");
  });

  test("旧偏好/损坏偏好落回默认", () => {
    expect(sanitizeNewsFilter(undefined)).toEqual(DEFAULT_NEWS_FILTER);
    expect(sanitizeNewsFilter({ time: "bogus", sort: "x", sources: [1, "A", "A"] })).toEqual({
      ...DEFAULT_NEWS_FILTER,
      sources: ["A"],
    });
    expect(sanitizeNewsFilter({ time: "6h", states: ["verified-full", "nope"] }).states).toEqual([
      "verified-full",
    ]);
  });

  test("筛选是纯函数：不修改输入数组（不影响翻译/未读/上报的展示隔离基础）", () => {
    const items = [item({ rank: 2 }), item({ rank: 1 })];
    const before = items.map((i) => i.rank);
    filterNews(items, f({ sort: "rank" }), NOW);
    expect(items.map((i) => i.rank)).toEqual(before);
  });
});
