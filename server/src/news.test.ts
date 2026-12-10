import { beforeAll, describe, expect, test } from "bun:test";
import { computeNewUrls, isNewMarkedChannel, refreshNews } from "./news";
import { runMigrations } from "./db";
import type { NewsItem } from "./schema";

// 单元测试用隔离库（DATABASE_PATH 环境变量指定）：先跑迁移建表，
// 否则 refreshNews 写快照/剪枝时会报 no such table。
beforeAll(() => {
  runMigrations();
});

function item(url: string, title = "t"): NewsItem {
  return { rank: 1, title, url, source: "s", publishedAt: new Date().toISOString() };
}

const OLD = [item("https://a.example.com/1", "旧一"), item("https://a.example.com/2", "旧二")];
const CURRENT = [
  item("https://a.example.com/1", "旧一"),
  item("https://a.example.com/2", "旧二"),
  item("https://a.example.com/3", "新三"),
];

describe("computeNewUrls（NEW 计算）", () => {
  test("首次拉取（无旧快照）不标 NEW", () => {
    expect(computeNewUrls([], [], CURRENT, false)).toEqual([]);
  });
  test("新出现的链接标 NEW，按当前顺序排", () => {
    expect(computeNewUrls([], OLD, CURRENT, true)).toEqual([
      "https://a.example.com/3",
    ]);
  });
  test("粘住未读：上次未读且仍在 Top 10 里的继续保留", () => {
    expect(
      computeNewUrls(["https://a.example.com/2"], OLD, CURRENT, true),
    ).toEqual(["https://a.example.com/2", "https://a.example.com/3"]);
  });
  test("已掉出 Top 10 的未读不再保留", () => {
    const gone = [item("https://a.example.com/1", "旧一")];
    expect(
      computeNewUrls(["https://a.example.com/2"], OLD, gone, true),
    ).toEqual([]);
  });
  test("读后（prevUnread 为空）且无新内容时 NEW 为空", () => {
    expect(computeNewUrls([], OLD, OLD, true)).toEqual([]);
  });
  test("归一化后相同的链接不重复标 NEW（追踪参数不同算同一篇）", () => {
    const dup = [
      item("https://a.example.com/1", "旧一"),
      item("https://a.example.com/3?utm_source=x", "新三"),
      item("https://a.example.com/3?fbclid=y", "新三"),
    ];
    expect(computeNewUrls([], OLD, dup, true)).toEqual([
      "https://a.example.com/3",
    ]);
  });
});

describe("NEW 只给全球新闻（2026-12-10）", () => {
  test("只有 global 频道标 NEW，其他国家频道不标", () => {
    expect(isNewMarkedChannel("global")).toBe(true);
    expect(isNewMarkedChannel("cn")).toBe(false);
    expect(isNewMarkedChannel("us")).toBe(false);
    expect(isNewMarkedChannel("jp")).toBe(false);
  });
});

describe("refreshNews 互斥锁（R-02）", () => {
  test(
    "并发两次刷新只跑一次，第二次复用同一结果（shared:true）",
    async () => {
      const [a, b] = await Promise.all([refreshNews(), refreshNews()]);
      // 两个调用返回同一批数据；至少一个标记为复用（先到的为 false，后到的为 true）
      expect(a.version).toBe(b.version);
      expect(a.updated).toEqual(b.updated);
      expect(a.shared || b.shared).toBe(true);
      expect(a.shared && b.shared).toBe(false);
    },
    120_000,
  );
});
