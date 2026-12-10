import { describe, expect, test } from "bun:test";
import {
  buildGdeltQuery,
  delayBeforeNextCall,
  fetchGdeltTop10,
  gdeltArticlesToItems,
  parseGdeltSeendate,
  resetGdeltRateLimitForTest,
  GDELT_MIN_INTERVAL_MS,
} from "./gdelt";
import { CHANNEL_MAP } from "./channels";
import {
  deriveChannelSource,
  fetchChannelItemsWithFallback,
} from "./news";
import type { NewsItem } from "./schema";

function rawArticle(over: Record<string, unknown> = {}) {
  return {
    url: "https://example.com/a",
    title: "这是一条足够长的测试标题",
    seendate: "20261210T120000Z",
    domain: "example.com",
    ...over,
  };
}

describe("parseGdeltSeendate", () => {
  test("YYYYMMDDHHMMSSZ 转 ISO（UTC）", () => {
    expect(parseGdeltSeendate("20261210T120000Z")).toBe(
      "2026-12-10T12:00:00.000Z",
    );
  });
  test("非法格式返回 null", () => {
    expect(parseGdeltSeendate("2026-12-10")).toBeNull();
    expect(parseGdeltSeendate(20261210)).toBeNull();
    expect(parseGdeltSeendate(undefined)).toBeNull();
    expect(parseGdeltSeendate("20261340T999999Z")).toBeNull();
  });
});

describe("buildGdeltQuery", () => {
  test("edition 频道用 sourcecountry:ISO2", () => {
    expect(buildGdeltQuery(CHANNEL_MAP.cn)).toBe("sourcecountry:CN");
    expect(buildGdeltQuery(CHANNEL_MAP.us)).toBe("sourcecountry:US");
    expect(buildGdeltQuery(CHANNEL_MAP.jp)).toBe("sourcecountry:JP");
  });
  test("search 频道用英文国家名关键词", () => {
    expect(buildGdeltQuery(CHANNEL_MAP.mn)).toBe("Mongolia");
    expect(buildGdeltQuery(CHANNEL_MAP.kz)).toBe("Kazakhstan");
    expect(buildGdeltQuery(CHANNEL_MAP.ir)).toBe("Iran");
  });
  test("global 频道用通用 query", () => {
    expect(buildGdeltQuery(CHANNEL_MAP.global)).toBe("world");
  });
});

describe("gdeltArticlesToItems（去重 / 取前 10 / 丢弃无效）", () => {
  test("正常条目转字段约定：originalUrl=原文，readable=false", () => {
    const items = gdeltArticlesToItems({ articles: [rawArticle()] });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      rank: 1,
      title: "这是一条足够长的测试标题",
      url: "https://example.com/a",
      originalUrl: "https://example.com/a",
      source: "example.com",
      publishedAt: "2026-12-10T12:00:00.000Z",
      urlSource: "gdelt",
      urlStatus: "direct",
      readable: false,
      readerStatus: "unknown",
      articleReadable: false,
    });
    expect(items[0].canonicalUrl).toBeUndefined();
  });
  test("标题短于 6 字、无 http(s) URL 的丢弃", () => {
    const items = gdeltArticlesToItems({
      articles: [
        rawArticle({ title: "太短" }),
        rawArticle({ url: "ftp://example.com/x", title: "这条链接协议不对丢弃" }),
        rawArticle({ url: "not-a-url", title: "这条链接非法丢弃" }),
        rawArticle({ url: "https://example.com/b", title: "这条是有效保留的" }),
      ],
    });
    expect(items.map((i) => i.url)).toEqual(["https://example.com/b"]);
  });
  test("归一化链接 + 标题去重，只取前 10，rank 顺延", () => {
    const articles = Array.from({ length: 12 }, (_, i) =>
      rawArticle({
        url: `https://example.com/${i}`,
        title: `第 ${i} 条足够长的测试标题`,
      }),
    );
    // 两条重复：同一链接换追踪参数、同一标题换链接大小写 host
    articles.push(
      rawArticle({
        url: "https://example.com/0?utm_source=x",
        title: "第 0 条足够长的测试标题",
      }),
      rawArticle({
        url: "https://WWW.example.com/1",
        title: "第 1 条足够长的测试标题",
      }),
    );
    const items = gdeltArticlesToItems({ articles });
    expect(items).toHaveLength(10);
    expect(items.map((i) => i.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
  test("无 articles 字段 / 非对象时返回空数组，不抛错", () => {
    expect(gdeltArticlesToItems({})).toEqual([]);
    expect(gdeltArticlesToItems(null)).toEqual([]);
    expect(gdeltArticlesToItems("not json")).toEqual([]);
  });
});

describe("限流间隔", () => {
  test("5 秒内再次调用需等待剩余时间，5 秒后为 0", () => {
    expect(delayBeforeNextCall(1000, 1000)).toBe(GDELT_MIN_INTERVAL_MS);
    expect(delayBeforeNextCall(1000, 4000)).toBe(2000);
    expect(delayBeforeNextCall(1000, 6000)).toBe(0);
    expect(delayBeforeNextCall(1000, 99999)).toBe(0);
  });
  test("fetchGdeltTop10 串行：第二次调用等第一次完成 + 间隔才发请求", async () => {
    resetGdeltRateLimitForTest();
    const started: number[] = [];
    const mockFetch = async () => {
      started.push(Date.now());
      return JSON.stringify({ articles: [rawArticle()] });
    };
    const t0 = Date.now();
    const [a, b] = await Promise.all([
      fetchGdeltTop10(CHANNEL_MAP.us, mockFetch),
      fetchGdeltTop10(CHANNEL_MAP.cn, mockFetch),
    ]);
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    // 第二次请求的发起时间距第一次发起至少 5 秒
    expect(started[1] - started[0]).toBeGreaterThanOrEqual(4900);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(4900);
    resetGdeltRateLimitForTest();
  }, 15_000);
  test("限流文本 / HTTP 429 抛错，不返回空数组冒充成功", async () => {
    resetGdeltRateLimitForTest();
    await expect(
      fetchGdeltTop10(CHANNEL_MAP.us, async () => "Please limit requests to one every 5 seconds"),
    ).rejects.toThrow("限流");
    resetGdeltRateLimitForTest();
    await expect(
      fetchGdeltTop10(CHANNEL_MAP.us, async () => {
        throw new Error("HTTP 429");
      }),
    ).rejects.toThrow("限流");
    resetGdeltRateLimitForTest();
  }, 15_000);
});

describe("deriveChannelSource", () => {
  const gn = (url: string): NewsItem => ({
    rank: 1,
    title: "标题标题标题",
    url,
    source: "s",
    publishedAt: new Date().toISOString(),
    urlSource: "google-news",
  });
  const gd = (url: string): NewsItem => ({
    rank: 1,
    title: "标题标题标题",
    url,
    source: "s",
    publishedAt: new Date().toISOString(),
    urlSource: "gdelt",
  });
  test("第一条是 gdelt 即备用源", () => {
    expect(deriveChannelSource([gd("https://a.example/1")])).toBe("gdelt");
  });
  test("第一条是 google-news 即主源；直连补充在后不影响", () => {
    expect(
      deriveChannelSource([
        gn("https://news.google.com/rss/articles/x"),
        { ...gd("https://a.example/1"), urlSource: "bbc-rss" },
      ]),
    ).toBe("google-news");
  });
  test("无快照（空数组）默认主源", () => {
    expect(deriveChannelSource([])).toBe("google-news");
  });
});

describe("fetchChannelItemsWithFallback（主备切换）", () => {
  const ch = CHANNEL_MAP.us;
  const deadline = Date.now() + 60_000;
  const gnItem = (url: string): NewsItem => ({
    rank: 1,
    title: "主源标题标题",
    url,
    source: "s",
    publishedAt: new Date().toISOString(),
  });
  const gdItem = (url: string): NewsItem => ({
    rank: 1,
    title: "备用标题标题",
    url,
    source: "s",
    publishedAt: new Date().toISOString(),
    urlSource: "gdelt",
  });

  test("主源正常时只用主源，备用不被调用", async () => {
    let backupCalled = false;
    const r = await fetchChannelItemsWithFallback(
      ch,
      deadline,
      {
        fetchPrimary: async () => [gnItem("https://news.google.com/rss/articles/abc")],
        fetchBackup: async () => {
          backupCalled = true;
          return [gdItem("https://example.com/1")];
        },
      },
    );
    expect(r.source).toBe("google-news");
    expect(r.items[0].urlSource).toBe("google-news");
    expect(r.items[0].readerStatus).toBe("google-news-unresolvable");
    expect(backupCalled).toBe(false);
  });
  test("主源抛错时走备用，备用成功则用备用", async () => {
    const r = await fetchChannelItemsWithFallback(
      ch,
      deadline,
      {
        fetchPrimary: async () => {
          throw new Error("HTTP 500");
        },
        fetchBackup: async () => [gdItem("https://example.com/1")],
      },
    );
    expect(r.source).toBe("gdelt");
    expect(r.items[0].url).toBe("https://example.com/1");
  });
  test("主源返回 0 条时走备用", async () => {
    const r = await fetchChannelItemsWithFallback(
      ch,
      deadline,
      {
        fetchPrimary: async () => [],
        fetchBackup: async () => [gdItem("https://example.com/1")],
      },
    );
    expect(r.source).toBe("gdelt");
  });
  test("主备都失败时抛错（调用方记 failed、保留旧快照）", async () => {
    await expect(
      fetchChannelItemsWithFallback(
        ch,
        deadline,
        {
          fetchPrimary: async () => {
            throw new Error("HTTP 500");
          },
          fetchBackup: async () => {
            throw new Error("GDELT 限流（429）");
          },
        },
      ),
    ).rejects.toThrow("备用");
  });
  test("主备都 0 条时抛错", async () => {
    await expect(
      fetchChannelItemsWithFallback(
        ch,
        deadline,
        {
          fetchPrimary: async () => [],
          fetchBackup: async () => [],
        },
      ),
    ).rejects.toThrow("备用 GDELT 返回 0 条");
  });
  test("预算已用完时不调备用，直接抛错", async () => {
    let backupCalled = false;
    await expect(
      fetchChannelItemsWithFallback(
        ch,
        Date.now() - 1000,
        {
          fetchPrimary: async () => {
            throw new Error("HTTP 500");
          },
          fetchBackup: async () => {
            backupCalled = true;
            return [gdItem("https://example.com/1")];
          },
        },
      ),
    ).rejects.toThrow("预算已用完");
    expect(backupCalled).toBe(false);
  });
});
