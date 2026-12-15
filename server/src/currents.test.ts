/**
 * Currents 影子源测试（2026-12-15）。
 * 纯函数直接测；带库的部分用隔离临时库（读 0010 迁移建表），
 * fetch 全 mock，不联网、不碰 data/app.db。
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCurrentsUrl,
  CURRENTS_CHANNELS,
  currentsHasImage,
  fetchCurrentsChannel,
  getCurrentsShadowComparison,
  isChineseTitle,
  parseCurrentsPublished,
  runCurrentsShadow,
  summarizeCurrentsItems,
  titlesToJson,
  type CurrentsDB,
  type CurrentsFetchFn,
} from "./currents";
import { channelSnapshots, currentsShadow } from "./schema";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), "polyglobe-currents-test-"));
  const sqlite = new Database(join(dir, "currents.db"));
  sqlite.exec(
    readFileSync(
      join(process.cwd(), "drizzle", "0018_currents_shadow.sql"),
      "utf-8",
    ),
  );
  sqlite.exec(
    `CREATE TABLE IF NOT EXISTS channel_snapshots (
      channel_id TEXT PRIMARY KEY,
      fetched_at INTEGER NOT NULL,
      items_json TEXT NOT NULL,
      has_new INTEGER NOT NULL DEFAULT 0,
      new_urls_json TEXT NOT NULL DEFAULT '[]'
    );`,
  );
  const dbLike = drizzle(sqlite, {
    schema: { currentsShadow, channelSnapshots },
  }) as unknown as CurrentsDB;
  return { dbLike, dispose() {
    sqlite.close();
    // On Windows, release Bun SQLite statement handles before unlinking.
    if (process.platform === "win32") Bun.gc(true);
    rmSync(dir, { recursive: true, force: true });
  } };
}

function article(over: Record<string, unknown> = {}) {
  return {
    id: "x",
    title: "中国经济数据公布，消费增速回升",
    description: "d",
    url: "https://example.com/a",
    author: "a",
    image: "https://example.com/img.jpg",
    language: "zh",
    category: ["general"],
    published: "2026-12-15 11:00:00 +0000",
    ...over,
  };
}

function mockFetch(
  body: unknown,
  status = 200,
): { fn: CurrentsFetchFn; calls: { url: string; auth: string }[] } {
  const calls: { url: string; auth: string }[] = [];
  const fn: CurrentsFetchFn = async (url, init) => {
    calls.push({ url, auth: init.headers.Authorization ?? "" });
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () =>
        typeof body === "string" ? body : JSON.stringify(body),
    };
  };
  return { fn, calls };
}

describe("buildCurrentsUrl", () => {
  test("三频道映射与 page_size=20，key 不进 URL", () => {
    const urls = CURRENTS_CHANNELS.map((ch) => buildCurrentsUrl(ch));
    expect(urls[0]).toContain("language=zh");
    expect(urls[1]).toContain("language=en");
    expect(urls[1]).not.toContain("category=");
    expect(urls[2]).toContain("category=technology");
    for (const u of urls) {
      expect(u).toContain("page_size=20");
      expect(u).not.toContain("apiKey");
    }
  });
});

describe("isChineseTitle", () => {
  test("中文标题判中文，英文标题不判", () => {
    expect(isChineseTitle("中国经济数据公布，消费增速回升")).toBe(true);
    expect(isChineseTitle("苹果发布 iPhone 18，售价公布")).toBe(true);
    expect(isChineseTitle("Fed holds rates steady amid inflation")).toBe(false);
    expect(isChineseTitle("Hello 你好 world this is a long English title")).toBe(
      false,
    );
    expect(isChineseTitle("")).toBe(false);
    expect(isChineseTitle("AI")).toBe(false);
  });
});

describe("parseCurrentsPublished", () => {
  test("官方格式转毫秒", () => {
    expect(parseCurrentsPublished("2026-12-15 11:00:00 +0000")).toBe(
      Date.parse("2026-12-15T11:00:00.000Z"),
    );
    expect(parseCurrentsPublished("2026-12-15 19:00:00 +0800")).toBe(
      Date.parse("2026-12-15T11:00:00.000Z"),
    );
  });
  test("非法格式返回 null", () => {
    expect(parseCurrentsPublished("2026-13-40 99:99:99 +0000")).toBeNull();
    expect(parseCurrentsPublished("yesterday")).toBeNull();
    expect(parseCurrentsPublished(undefined)).toBeNull();
    expect(parseCurrentsPublished(123)).toBeNull();
  });
});

describe("currentsHasImage", () => {
  test("http(s) 图片 URL 才算带图", () => {
    expect(currentsHasImage("https://example.com/i.jpg")).toBe(true);
    expect(currentsHasImage("None")).toBe(false);
    expect(currentsHasImage("")).toBe(false);
    expect(currentsHasImage(null)).toBe(false);
    expect(currentsHasImage(undefined)).toBe(false);
  });
});

describe("summarizeCurrentsItems", () => {
  test("条数/中文数/带图数/最新时间/平均时间差", () => {
    const s = summarizeCurrentsItems(
      {
        status: "ok",
        page: 1,
        news: [
          article(),
          article({
            title: "Markets rally on strong earnings report",
            image: "None",
            published: "2026-12-15 10:00:00 +0000",
          }),
          article({ title: "", published: "bad" }), // 无标题丢弃
          article({
            title: "湖北暴雪冻雨预警发布",
            image: "",
            published: "not-a-date", // 时间坏：不进新鲜度统计
          }),
        ],
      },
      NOW,
    );
    expect(s.itemCount).toBe(3);
    expect(s.chineseTitleCount).toBe(2);
    expect(s.imageCount).toBe(1);
    expect(s.latestPublishedAt).toBe(Date.parse("2026-12-15T11:00:00.000Z"));
    // 两条有效时间：60 分钟与 120 分钟，平均 90
    expect(s.avgAgeMinutes).toBe(90);
    expect(s.titles).toHaveLength(3);
  });
  test("空/畸形响应不崩", () => {
    expect(summarizeCurrentsItems(null, NOW).itemCount).toBe(0);
    expect(summarizeCurrentsItems({ news: "x" }, NOW).itemCount).toBe(0);
    expect(summarizeCurrentsItems({}, NOW).avgAgeMinutes).toBeNull();
  });
});

describe("titlesToJson", () => {
  test("超长截断且仍是合法 JSON", () => {
    const titles = Array.from({ length: 100 }, (_, i) => ({
      t: "长".repeat(200),
      u: `https://example.com/${i}`,
      p: null,
      img: false,
    }));
    const json = titlesToJson(titles);
    expect(json.length).toBeLessThanOrEqual(8_000);
    expect(Array.isArray(JSON.parse(json))).toBe(true);
  });
});

describe("fetchCurrentsChannel", () => {
  test("正常解析，Bearer 头带 key", async () => {
    const { fn, calls } = mockFetch({ status: "ok", news: [article()] });
    const s = await fetchCurrentsChannel(
      CURRENTS_CHANNELS[0],
      "test-key",
      fn,
      NOW,
    );
    expect(s.itemCount).toBe(1);
    expect(calls[0].auth).toBe("Bearer test-key");
    expect(calls[0].url).not.toContain("test-key");
  });
  test("HTTP 429 抛错且不带 key", async () => {
    const { fn } = mockFetch("too many", 429);
    await expect(
      fetchCurrentsChannel(CURRENTS_CHANNELS[0], "secret-key", fn, NOW),
    ).rejects.toThrow(/429/);
    await expect(
      fetchCurrentsChannel(CURRENTS_CHANNELS[0], "secret-key", fn, NOW),
    ).rejects.not.toThrow(/secret-key/);
  });
  test("非 JSON / status 非 ok 抛错", async () => {
    const bad = mockFetch("<html>oops</html>");
    await expect(
      fetchCurrentsChannel(CURRENTS_CHANNELS[0], "k", bad.fn, NOW),
    ).rejects.toThrow(/JSON/);
    const errStatus = mockFetch({ status: "error", news: [] });
    await expect(
      fetchCurrentsChannel(CURRENTS_CHANNELS[0], "k", errStatus.fn, NOW),
    ).rejects.toThrow(/status=error/);
  });
});

describe("runCurrentsShadow", () => {
  test("无 key 静默跳过，不记行不调 fetch", async () => {
    const { dispose, dbLike } = tempDb();
    try {
      const { fn, calls } = mockFetch({ status: "ok", news: [article()] });
      const r = await runCurrentsShadow(dbLike, {
        apiKey: "",
        fetchFn: fn,
        nowMs: NOW,
      });
      expect(r.skipped).toBe("no-key");
      expect(calls).toHaveLength(0);
      const rows = await dbLike.select().from(currentsShadow);
      expect(rows).toHaveLength(0);
    } finally {
      dispose();
    }
  });

  test("有 key 三频道各记一行；单频道失败记 error 行且不抛", async () => {
    const { dispose, dbLike } = tempDb();
    try {
      let n = 0;
      const fn: CurrentsFetchFn = async () => {
        n++;
        if (n === 2) throw new Error("network down");
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({ status: "ok", news: [article(), article()] }),
        };
      };
      const r = await runCurrentsShadow(dbLike, {
        apiKey: "k",
        fetchFn: fn,
        nowMs: NOW,
      });
      expect(r.skipped).toBeNull();
      expect(r.recorded).toHaveLength(3);
      const rows = await dbLike.select().from(currentsShadow);
      expect(rows).toHaveLength(3);
      const failed = rows.filter((row) => row.error);
      expect(failed).toHaveLength(1);
      expect(failed[0].channelId).toBe("global");
      const cn = rows.find((row) => row.channelId === "cn");
      expect(cn?.itemCount).toBe(2);
      expect(cn?.chineseTitleCount).toBe(2);
      expect(cn?.imageCount).toBe(2);
    } finally {
      dispose();
    }
  });

  test("当日达硬上限后不再拉", async () => {
    const { dispose, dbLike } = tempDb();
    try {
      // 预填 200 行当日记录，模拟已达上限
      const dayStart = new Date(NOW);
      dayStart.setUTCHours(0, 0, 0, 0);
      for (let i = 0; i < 200; i++) {
        await dbLike.insert(currentsShadow).values({
          channelId: "cn",
          createdAt: dayStart.getTime() + i * 1000,
        });
      }
      const { fn, calls } = mockFetch({ status: "ok", news: [article()] });
      const r = await runCurrentsShadow(dbLike, {
        apiKey: "k",
        fetchFn: fn,
        nowMs: NOW,
      });
      expect(r.skipped).toBe("daily-cap");
      expect(calls).toHaveLength(0);
    } finally {
      dispose();
    }
  });

  test("7 天前记录被剪枝", async () => {
    const { dispose, dbLike } = tempDb();
    try {
      await dbLike.insert(currentsShadow).values({
        channelId: "cn",
        createdAt: NOW - 8 * 24 * 3600_000,
      });
      const { fn } = mockFetch({ status: "ok", news: [article()] });
      await runCurrentsShadow(dbLike, { apiKey: "k", fetchFn: fn, nowMs: NOW });
      const rows = await dbLike.select().from(currentsShadow);
      expect(rows).toHaveLength(3); // 旧行没了，只剩本轮三行
      expect(rows.every((row) => row.createdAt === NOW)).toBe(true);
    } finally {
      dispose();
    }
  });
});

describe("getCurrentsShadowComparison", () => {
  test("24 小时聚合 + RSS 侧对比，tech 的 rss 为 null", async () => {
    const { dispose, dbLike } = tempDb();
    try {
      const { fn } = mockFetch({
        status: "ok",
        news: [
          article(),
          article({ title: "English headline here", image: "None" }),
        ],
      });
      await runCurrentsShadow(dbLike, { apiKey: "k", fetchFn: fn, nowMs: NOW });
      await dbLike.insert(channelSnapshots).values({
        channelId: "cn",
        fetchedAt: NOW,
        itemsJson: JSON.stringify([
          {
            rank: 1,
            title: "国内头条新闻标题",
            url: "https://example.com/rss1",
            source: "s",
            publishedAt: "2026-12-15T11:30:00.000Z",
          },
          {
            rank: 2,
            title: "Another English headline",
            url: "https://example.com/rss2",
            source: "s",
            publishedAt: "2026-12-15T10:30:00.000Z",
          },
        ]),
      });
      const cmp = await getCurrentsShadowComparison(dbLike, NOW);
      expect(cmp.windowHours).toBe(24);
      expect(cmp.callsTodayUtc).toBe(3);
      const cn = cmp.channels.find((c) => c.channelId === "cn");
      expect(cn?.currents.runs).toBe(1);
      expect(cn?.currents.avgItemCount).toBe(2);
      expect(cn?.currents.chineseRatio).toBe(0.5);
      expect(cn?.currents.imageRate).toBe(0.5);
      expect(cn?.currents.latestPublishedAt).toBe("2026-12-15T11:00:00.000Z");
      expect(cn?.rss?.itemCount).toBe(2);
      expect(cn?.rss?.chineseRatio).toBe(0.5);
      expect(cn?.rss?.imageRate).toBeNull();
      expect(cn?.rss?.latestPublishedAt).toBe("2026-12-15T11:30:00.000Z");
      const tech = cmp.channels.find((c) => c.channelId === "tech");
      expect(tech?.rss).toBeNull();
    } finally {
      dispose();
    }
  });

  test("无数据时返回空聚合不崩（无 key 样例）", async () => {
    const { dispose, dbLike } = tempDb();
    try {
      const cmp = await getCurrentsShadowComparison(dbLike, NOW);
      expect(cmp.channels).toHaveLength(3);
      expect(cmp.channels[0].currents.runs).toBe(0);
      expect(cmp.channels[0].currents.avgItemCount).toBeNull();
      expect(cmp.channels[0].rss).toBeNull();
      expect(cmp.callsTodayUtc).toBe(0);
    } finally {
      dispose();
    }
  });
});
