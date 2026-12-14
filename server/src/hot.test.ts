/**
 * 热点发现 + 推荐理由测试（2026-12-10）。
 * 纯函数直接测；带库的部分用隔离临时库（读 0008 迁移建表），
 * 不碰 data/app.db。
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildReason,
  computeBurstScore,
  countTopicViews,
  enrichHotTopics,
  type HotTopic,
  extractTopics,
  getHotTopics,
  isBurst,
  pruneHotData,
  recordSnapshotHistory,
  recordView,
} from "./hot";
import { snapshotHistory, viewEvents, type NewsItem } from "./schema";

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), "polyglobe-hot-test-"));
  const sqlite = new Database(join(dir, "hot.db"));
  const sql = readFileSync(
    join(process.cwd(), "drizzle", "0008_hot_topics_history.sql"),
    "utf-8",
  );
  sqlite.exec(sql);
  const dbLike = drizzle(sqlite, { schema: { snapshotHistory, viewEvents } });
  return { dir, sqlite, dbLike };
}

function item(url: string, title: string, channel = "cn"): NewsItem {
  return {
    rank: 1,
    title,
    url,
    source: "s",
    publishedAt: new Date().toISOString(),
  };
}

describe("computeBurstScore（突发分数）", () => {
  test("近期高、基线低：得高分", () => {
    const score = computeBurstScore(12, 2);
    expect(score).toBeGreaterThan(20);
  });
  test("累计高但近期低：不得高分", () => {
    // 基线 20 次、近期 4 次：总共 24 次比上一条多，但分数 <2，不算突发
    expect(computeBurstScore(4, 20)).toBeLessThan(2);
  });
  test("基线为 0 不崩，近期有 3 次即算高分", () => {
    expect(computeBurstScore(3, 0)).toBeGreaterThan(2);
    expect(Number.isFinite(computeBurstScore(0, 0))).toBe(true);
  });
  test("近期为 0 时分数低", () => {
    expect(computeBurstScore(0, 10)).toBeLessThan(1);
  });
});

describe("isBurst（突发门槛）", () => {
  test("近期 <3 不算突发，即使分数高", () => {
    expect(isBurst(2, 99)).toBe(false);
  });
  test("分数 <2 不算突发，即使近期多", () => {
    expect(isBurst(10, 1.5)).toBe(false);
  });
  test("近期 >=3 且分数 >=2 才算突发", () => {
    expect(isBurst(3, 2)).toBe(true);
  });
});

describe("extractTopics（关键词提取，词典优先，无 NLP 分词）", () => {
  test("命中中文词典词，类别正确", () => {
    const r = extractTopics("芯片价格上涨，半导体厂商扩产");
    expect(r.keywords).toContain("芯片");
    expect(r.keywords).toContain("半导体");
    expect(r.topics).toEqual(["科技"]);
  });
  test("英文词按词边界匹配：said 里不含 AI", () => {
    expect(extractTopics("He said that").keywords).not.toContain("AI");
    expect(extractTopics("AI 芯片新突破").keywords).toContain("AI");
  });
  test("引号内短语作候选关键词", () => {
    const r = extractTopics("会议提出“稳中求进”工作总基调");
    expect(r.keywords).toContain("稳中求进");
  });
  test("空标题不崩，返回空数组", () => {
    expect(extractTopics("")).toEqual({ keywords: [], topics: [] });
    expect(extractTopics(null as unknown as string)).toEqual({
      keywords: [],
      topics: [],
    });
  });
});

describe("buildReason（推荐理由，算出来的才写）", () => {
  test("无浏览时绝不用“你最近常看”", () => {
    const r = buildReason({
      topic: "科技",
      viewCount: 0,
      recentCount: 12,
      baselineCount: 2,
      channelCount: 2,
      channelNames: ["中国", "美国"],
    });
    expect(r.reasonKind).toBe("warming");
    expect(r.reason).not.toContain("你最近");
    expect(r.reason).toContain("12");
    expect(r.reason).toContain("2");
  });
  test("有浏览时 N 与输入一致", () => {
    const r = buildReason({
      topic: "科技",
      viewCount: 3,
      recentCount: 12,
      baselineCount: 2,
      channelCount: 2,
      channelNames: ["中国", "美国"],
    });
    expect(r.reasonKind).toBe("views");
    expect(r.reason).toBe("你最近 3 小时内看了 3 条科技类新闻");
  });
  test("无浏览且 3 个频道同时出现时用多频道理由", () => {
    const r = buildReason({
      topic: "科技",
      viewCount: 0,
      recentCount: 12,
      baselineCount: 2,
      channelCount: 3,
      channelNames: ["美国", "中国", "英国"],
    });
    expect(r.reasonKind).toBe("coverage");
    expect(r.reason).toContain("3 个频道同时出现");
  });
});

describe("getHotTopics（端到端：构造 24 小时事件）", () => {
  test("近期突增的排前面，累计高但近期冷的、近期 <3 的都不上榜", async () => {
    const { dir, sqlite, dbLike } = tempDb();
    try {
      const now = Date.now();
      const h = 3600_000;
      // 芯片：基线 2 次（10 小时前），近期 12 次（1 小时前，2 个频道）
      for (let i = 0; i < 2; i++) {
        await recordSnapshotHistory(dbLike, "cn", [item(`https://ex.com/chip-old-${i}`, "芯片厂扩产")], now - 10 * h);
      }
      for (let i = 0; i < 12; i++) {
        await recordSnapshotHistory(
          dbLike,
          i % 2 === 0 ? "cn" : "us",
          [item(`https://ex.com/chip-new-${i}`, "芯片价格大涨")],
          now - 1 * h,
        );
      }
      // 足球：累计 24 次比芯片多，但近期只有 4 次、基线 20 次 → 不突发
      for (let i = 0; i < 20; i++) {
        await recordSnapshotHistory(dbLike, "gb", [item(`https://ex.com/foot-old-${i}`, "足球联赛开赛")], now - 10 * h);
      }
      for (let i = 0; i < 4; i++) {
        await recordSnapshotHistory(dbLike, "gb", [item(`https://ex.com/foot-new-${i}`, "足球比赛结果")], now - 1 * h);
      }
      // 电影：近期 2 次，<3，不算突发
      for (let i = 0; i < 2; i++) {
        await recordSnapshotHistory(dbLike, "us", [item(`https://ex.com/movie-${i}`, "电影票房创新高")], now - 1 * h);
      }
      const topics = await getHotTopics(dbLike, now);
      expect(topics.map((t) => t.keyword)).toEqual(["芯片"]);
      expect(topics[0].recentCount).toBe(12);
      expect(topics[0].baselineCount).toBe(2);
      expect(topics[0].score).toBeGreaterThan(2);
      expect(topics[0].reasonKind).toBe("warming");
      expect(topics[0].reason).toContain("12");
    } finally {
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("有真实浏览时理由变浏览驱动，N 与浏览计数一致", async () => {
    const { dir, sqlite, dbLike } = tempDb();
    try {
      const now = Date.now();
      const h = 3600_000;
      for (let i = 0; i < 12; i++) {
        await recordSnapshotHistory(dbLike, "cn", [item(`https://ex.com/chip-${i}`, "芯片价格大涨")], now - 1 * h);
      }
      // 3 小时内看了 2 条科技类新闻（点开两篇不同的芯片文章）
      await recordView(dbLike, "cn", "https://ex.com/chip-0", "芯片价格大涨", now - 30 * 60_000);
      await recordView(dbLike, "cn", "https://ex.com/chip-1", "芯片价格大涨", now - 20 * 60_000);
      const topics = await getHotTopics(dbLike, now);
      expect(topics.length).toBe(1);
      expect(topics[0].viewCount).toBe(2);
      expect(topics[0].reasonKind).toBe("views");
      expect(topics[0].reason).toBe("你最近 3 小时内看了 2 条科技类新闻");
    } finally {
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("3.3-HF1 引号短语热点无主题类别时浏览计数按关键词聚合", async () => {
    const { dir, sqlite, dbLike } = tempDb();
    try {
      const now = Date.now();
      const h = 3600_000;
      const title = "珠海航展观察：装备突围的背后，藏着一层微米级“隐形铠甲”";
      for (let i = 0; i < 3; i++) {
        await recordSnapshotHistory(dbLike, "cn", [item(`https://ex.com/armor-${i}`, title)], now - 1 * h);
      }
      // 热点入口与全球流入口各点一次（不同 URL、同一标题关键词）
      expect((await recordView(dbLike, "cn", "https://ex.com/armor-0", title, now - 2 * 60_000)).recorded).toBe(true);
      expect((await recordView(dbLike, "global", "https://ex.com/armor-1", title, now - 60_000)).recorded).toBe(true);
      // 同 URL 5 分钟内重复点不重复记
      expect((await recordView(dbLike, "cn", "https://ex.com/armor-0", title, now)).recorded).toBe(false);
      const topics = await getHotTopics(dbLike, now);
      const t = topics.find((x) => x.keyword === "隐形铠甲");
      expect(t?.topic).toBe("");
      expect(t?.viewCount).toBe(2);
    } finally {
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("空库返回 []", async () => {
    const { dir, sqlite, dbLike } = tempDb();
    try {
      expect(await getHotTopics(dbLike, Date.now())).toEqual([]);
    } finally {
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("recordView（浏览上报去重）", () => {
  test("同一 URL 5 分钟内重复点只记一次，不同 URL 正常记", async () => {
    const { dir, sqlite, dbLike } = tempDb();
    try {
      const now = Date.now();
      expect((await recordView(dbLike, "cn", "https://ex.com/a", "芯片新闻", now)).recorded).toBe(true);
      expect((await recordView(dbLike, "cn", "https://ex.com/a", "芯片新闻", now + 60_000)).recorded).toBe(false);
      expect((await recordView(dbLike, "cn", "https://ex.com/b", "芯片新闻", now + 60_000)).recorded).toBe(true);
      expect(await countTopicViews(dbLike, "科技", now + 60_000)).toBe(2);
    } finally {
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("pruneHotData（48 小时剪枝）", () => {
  test("48 小时前的历史与浏览被删，近期的保留", async () => {
    const { dir, sqlite, dbLike } = tempDb();
    try {
      const now = Date.now();
      const h = 3600_000;
      await recordSnapshotHistory(dbLike, "cn", [item("https://ex.com/old", "芯片旧闻")], now - 49 * h);
      await recordSnapshotHistory(dbLike, "cn", [item("https://ex.com/new", "芯片新闻")], now - 1 * h);
      await recordView(dbLike, "cn", "https://ex.com/old", "芯片旧闻", now - 49 * h);
      await pruneHotData(dbLike, now);
      // 48 小时前的 1 条历史 + 1 条浏览被删，只剩 1 小时前的 1 条历史
      const rows = await dbLike.select().from(snapshotHistory);
      expect(rows.map((r) => r.url)).toEqual(["https://ex.com/new"]);
      expect(await countTopicViews(dbLike, "科技", now)).toBe(0);
    } finally {
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("enrichHotTopics（阶段3.3 代表文章回连）", () => {
  const topic = (url: string): HotTopic => ({
    keyword: "AI", topics: ["科技"], topic: "科技", score: 3, recentCount: 3,
    baselineCount: 0, channelCount: 1, channelNames: ["中国"], viewCount: 0,
    representativeTitle: "t", representativeUrl: url, channelId: "cn",
    sourceCount: 1, representative: null, reason: "r", reasonKind: "warming",
  });
  test("中转链接回连到已解析条目：direct 且 realUrl 非中转", () => {
    const gn = "https://news.google.com/rss/articles/CBMiX";
    const [t] = enrichHotTopics([topic(gn)], [{ id: "cn", items: [
      { ...item(gn, "t"), googleNewsUrl: gn, canonicalUrl: "https://example.com/a", readerState: "unverified" }] }]);
    expect(t.representative?.direct).toBe(true);
    expect(t.representative?.realUrl).toBe("https://example.com/a");
  });
  test("只有中转链接：不直达并给降级原因", () => {
    const gn = "https://news.google.com/rss/articles/CBMiY";
    const [t] = enrichHotTopics([topic(gn)], [{ id: "cn", items: [item(gn, "t")] }]);
    expect(t.representative?.direct).toBe(false);
    expect(t.representative?.realUrl).toBeNull();
    expect(t.representative?.degradeReason).toContain("尚未解析");
  });
  test("回连不到：representative 为 null 不伪造", () => {
    const [t] = enrichHotTopics([topic("https://example.com/gone")], [{ id: "cn", items: [] }]);
    expect(t.representative).toBeNull();
  });
});
