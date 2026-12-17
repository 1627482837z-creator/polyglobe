import { describe, expect, test } from "bun:test";
import {
  applyGoogleNewsResolution,
  buildBatchexecuteBody,
  extractSignatureParams,
  parseBatchexecuteResponse,
  parseGoogleNewsArticleId,
  resolveGoogleNewsUrl,
  validateCanonicalUrl,
  type GnCache,
  type GnCacheEntry,
  type GnFetch,
  type GnFetchResponse,
} from "./googleNews";
import { titlesMatch } from "./resolveUrl";
import type { NewsItem } from "./schema";

const GN_URL =
  "https://news.google.com/rss/articles/CBMiTestArticleId1234567890?oc=5";
const REAL_URL = "https://www.cnn.com/2026/12/11/politics/example-story";
const PAGE_HTML =
  '<html><body><div data-n-a-sg="SG_SIGNATURE" data-n-a-ts="1797000000"></div></body></html>';
const BATCH_OK = `)]}'\n\n[["wrb.fr","Fbv4je","[\\"garturlres\\",\\"${REAL_URL}\\",1]",null,null,null,"generic"]]`;

function memoryCache(): GnCache & { store: Map<string, GnCacheEntry> } {
  const store = new Map<string, GnCacheEntry>();
  return {
    store,
    async get(key) {
      return store.get(key) ?? null;
    },
    async set(key, _gn, entry) {
      store.set(key, entry);
    },
  };
}

type MockStep =
  | GnFetchResponse
  | Error
  | ((url: string, init: { method: string; body?: string }) => GnFetchResponse);

/** 按调用顺序返回预设响应的 mock fetch，记录每次调用。 */
function mockFetch(steps: MockStep[]): GnFetch & { calls: { url: string; method: string; body?: string }[] } {
  const calls: { url: string; method: string; body?: string }[] = [];
  let i = 0;
  const fn = (async (url: string, init: { method: "GET" | "POST"; body?: string }) => {
    calls.push({ url, method: init.method, body: init.body });
    const step = steps[Math.min(i++, steps.length - 1)];
    if (step instanceof Error) throw step;
    if (typeof step === "function") return step(url, init);
    return step;
  }) as GnFetch & { calls: typeof calls };
  fn.calls = calls;
  return fn;
}

const okPage: GnFetchResponse = { status: 200, text: PAGE_HTML };
const okBatch: GnFetchResponse = { status: 200, text: BATCH_OK };
const noSleep = async () => {};

describe("Google News 链接识别", () => {
  test("rss/articles 形态提取 id", () => {
    expect(parseGoogleNewsArticleId(GN_URL)).toBe("CBMiTestArticleId1234567890");
    expect(
      parseGoogleNewsArticleId("https://news.google.com/articles/ABC123_-x"),
    ).toBe("ABC123_-x");
    expect(
      parseGoogleNewsArticleId("https://news.google.com/read/ABC123"),
    ).toBe("ABC123");
  });
  test("无法识别的链接返回 null（普通 RSS/外站/垃圾输入）", () => {
    expect(parseGoogleNewsArticleId("https://www.bbc.com/news/articles/abc")).toBeNull();
    expect(parseGoogleNewsArticleId("https://news.google.com/rss?hl=en")).toBeNull();
    expect(parseGoogleNewsArticleId("not a url")).toBeNull();
    expect(parseGoogleNewsArticleId("")).toBeNull();
    expect(
      parseGoogleNewsArticleId("https://evil-news.google.com.evil.com/rss/articles/ABC"),
    ).toBeNull();
  });
});

describe("签名参数与 batchexecute 载荷", () => {
  test("提取 data-n-a-sg / data-n-a-ts", () => {
    expect(extractSignatureParams(PAGE_HTML)).toEqual({
      sg: "SG_SIGNATURE",
      ts: 1797000000,
    });
  });
  test("无签名返回 null（拦截页/改版）", () => {
    expect(extractSignatureParams("<html>blocked</html>")).toBeNull();
    expect(extractSignatureParams('<div data-n-a-sg="x"></div>')).toBeNull();
  });
  test("请求体含 Fbv4je / garturlreq / id / sg / ts", () => {
    const body = buildBatchexecuteBody("CBMiABC", { sg: "SG1", ts: 123 });
    const decoded = decodeURIComponent(body.replace(/^f\.req=/, ""));
    expect(decoded).toContain("Fbv4je");
    expect(decoded).toContain("garturlreq");
    expect(decoded).toContain("CBMiABC");
    expect(decoded).toContain("SG1");
    expect(decoded).toContain("123");
  });
  test("解析 garturlres 真实 URL，垃圾响应返回 null", () => {
    expect(parseBatchexecuteResponse(BATCH_OK)).toBe(REAL_URL);
    expect(parseBatchexecuteResponse(")]}'\n\n[[\"er\",null]]")).toBeNull();
    expect(parseBatchexecuteResponse("")).toBeNull();
    expect(parseBatchexecuteResponse("not json")).toBeNull();
  });
});

describe("canonical URL 校验", () => {
  test("正常 URL 通过，域名去 www", () => {
    expect(validateCanonicalUrl(REAL_URL)).toEqual({
      ok: true,
      url: REAL_URL,
      sourceDomain: "cnn.com",
    });
  });
  test("仍是 Google News / 内网 / 非标准端口一律拒绝", () => {
    expect(validateCanonicalUrl(GN_URL).ok).toBe(false);
    expect(validateCanonicalUrl("http://127.0.0.1/admin").ok).toBe(false);
    expect(validateCanonicalUrl("http://192.168.1.1/x").ok).toBe(false);
    expect(validateCanonicalUrl("https://example.com:8443/x").ok).toBe(false);
    expect(validateCanonicalUrl("ftp://example.com/x").ok).toBe(false);
  });
});

describe("resolveGoogleNewsUrl（mock）", () => {
  test("成功：中转页签名 → batchexecute → 真实 URL，写缓存", async () => {
    const fetch = mockFetch([okPage, okBatch]);
    const cache = memoryCache();
    const r = await resolveGoogleNewsUrl(GN_URL, { fetch, cache, sleep: noSleep });
    expect(r.status).toBe("resolved");
    if (r.status === "resolved") {
      expect(r.canonicalUrl).toBe(REAL_URL);
      expect(r.sourceDomain).toBe("cnn.com");
      expect(r.googleNewsUrl).toBe(GN_URL);
      expect(r.fromCache).toBe(false);
    }
    expect(fetch.calls.length).toBe(2);
    expect(fetch.calls[0].method).toBe("GET");
    expect(fetch.calls[1].method).toBe("POST");
    expect(fetch.calls[1].url).toContain("batchexecute");
    expect(cache.store.size).toBe(1);
  });

  test("重复解析走缓存，不再请求 Google", async () => {
    const fetch = mockFetch([okPage, okBatch]);
    const cache = memoryCache();
    await resolveGoogleNewsUrl(GN_URL, { fetch, cache, sleep: noSleep });
    const r2 = await resolveGoogleNewsUrl(GN_URL, { fetch, cache, sleep: noSleep });
    expect(r2.status).toBe("resolved");
    expect(r2.fromCache).toBe(true);
    expect(fetch.calls.length).toBe(2);
  });

  test("并发解析同一链接只发一次请求（in-flight 去重）", async () => {
    const fetch = mockFetch([okPage, okBatch]);
    const cache = memoryCache();
    const [a, b] = await Promise.all([
      resolveGoogleNewsUrl(GN_URL, { fetch, cache, sleep: noSleep }),
      resolveGoogleNewsUrl(GN_URL, { fetch, cache, sleep: noSleep }),
    ]);
    expect(a.status).toBe("resolved");
    expect(b.status).toBe("resolved");
    expect(fetch.calls.length).toBe(2);
  });

  test("不是 Google News 链接：不发请求，明确失败", async () => {
    const fetch = mockFetch([okPage]);
    const r = await resolveGoogleNewsUrl("https://www.bbc.com/news/articles/abc", {
      fetch,
      cache: memoryCache(),
      sleep: noSleep,
    });
    expect(r.status).toBe("failed");
    if (r.status === "failed") expect(r.errorCode).toBe("not-google-news");
    expect(fetch.calls.length).toBe(0);
  });

  test("无签名：失败降级并缓存失败（TTL 内不重试打 Google）", async () => {
    const fetch = mockFetch([{ status: 200, text: "<html>consent</html>" }]);
    const cache = memoryCache();
    const r = await resolveGoogleNewsUrl(GN_URL, { fetch, cache, sleep: noSleep });
    expect(r.status).toBe("failed");
    if (r.status === "failed") expect(r.errorCode).toBe("no-signature");
    const r2 = await resolveGoogleNewsUrl(GN_URL, { fetch, cache, sleep: noSleep });
    expect(r2.fromCache).toBe(true);
    expect(fetch.calls.length).toBe(1);
  });

  test("503 自动查询限制不重试，长 Retry-After 跨负缓存生效", async () => {
    for (const status of [503, 429]) {
      const cache = memoryCache();
      const fetch = mockFetch([
        { status, text: "network may be sending automated queries", retryAfterMs: 3600_000 },
        okPage, okBatch,
      ]);
      let time = 1_800_000_000_000;
      const deps = { cache, fetch, sleep: noSleep, now: () => time };
      const first = await resolveGoogleNewsUrl(GN_URL, deps);
      expect(first.status === "failed" && first.errorCode).toBe("rate-limited");
      time += 20 * 60_000;
      expect((await resolveGoogleNewsUrl(GN_URL, deps)).fromCache).toBe(true);
      expect(fetch.calls).toHaveLength(1);
      time += 40 * 60_000;
      expect((await resolveGoogleNewsUrl(GN_URL, deps)).status).toBe("resolved");
    }
  });

  test("429 后退避重试成功；退避时长尊重 Retry-After", async () => {
    const sleeps: number[] = [];
    const fetch = mockFetch([
      { status: 429, text: "", retryAfterMs: 2000 },
      okPage,
      okBatch,
    ]);
    const r = await resolveGoogleNewsUrl(GN_URL, {
      fetch,
      cache: memoryCache(),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(r.status).toBe("resolved");
    expect(sleeps.length).toBe(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(2000);
  });

  test("持续 429：有限重试后 rate-limited 失败", async () => {
    const fetch = mockFetch([{ status: 429, text: "" }]);
    const r = await resolveGoogleNewsUrl(GN_URL, {
      fetch,
      cache: memoryCache(),
      sleep: noSleep,
    });
    expect(r.status).toBe("failed");
    if (r.status === "failed") expect(r.errorCode).toBe("rate-limited");
    expect(fetch.calls.length).toBe(3);
  });

  test("超时后重试成功；持续超时报 timeout", async () => {
    const abort = new Error("The operation was aborted");
    abort.name = "AbortError";
    const fetch = mockFetch([abort, okPage, okBatch]);
    const r = await resolveGoogleNewsUrl(GN_URL, {
      fetch,
      cache: memoryCache(),
      sleep: noSleep,
    });
    expect(r.status).toBe("resolved");

    const fetch2 = mockFetch([abort]);
    const r2 = await resolveGoogleNewsUrl(GN_URL, {
      fetch: fetch2,
      cache: memoryCache(),
      sleep: noSleep,
    });
    expect(r2.status).toBe("failed");
    if (r2.status === "failed") expect(r2.errorCode).toBe("timeout");
    expect(fetch2.calls.length).toBe(3);
  });

  test("5xx 可重试，404 不重试", async () => {
    const fetch = mockFetch([{ status: 503, text: "" }, okPage, okBatch]);
    const r = await resolveGoogleNewsUrl(GN_URL, {
      fetch,
      cache: memoryCache(),
      sleep: noSleep,
    });
    expect(r.status).toBe("resolved");

    const fetch2 = mockFetch([{ status: 404, text: "" }]);
    const r2 = await resolveGoogleNewsUrl(GN_URL, {
      fetch: fetch2,
      cache: memoryCache(),
      sleep: noSleep,
    });
    expect(r2.status).toBe("failed");
    if (r2.status === "failed") expect(r2.errorCode).toBe("http-error");
    expect(fetch2.calls.length).toBe(1);
  });

  test("batchexecute 返回 Google News 自身地址：invalid-canonical，不标成功", async () => {
    const badBatch: GnFetchResponse = {
      status: 200,
      text: `)]}'\n\n[["wrb.fr","Fbv4je","[\\"garturlres\\",\\"${GN_URL}\\",1]",null]]`,
    };
    const fetch = mockFetch([okPage, badBatch]);
    const r = await resolveGoogleNewsUrl(GN_URL, {
      fetch,
      cache: memoryCache(),
      sleep: noSleep,
    });
    expect(r.status).toBe("failed");
    if (r.status === "failed") expect(r.errorCode).toBe("invalid-canonical");
  });

  test("缓存过期（成功 7 天）后重新解析", async () => {
    const cache = memoryCache();
    const fetch = mockFetch([okPage, okBatch, okPage, okBatch]);
    const t0 = 1_800_000_000_000;
    await resolveGoogleNewsUrl(GN_URL, {
      fetch,
      cache,
      sleep: noSleep,
      now: () => t0,
    });
    const r = await resolveGoogleNewsUrl(GN_URL, {
      fetch,
      cache,
      sleep: noSleep,
      now: () => t0 + 8 * 24 * 60 * 60 * 1000,
    });
    expect(r.status).toBe("resolved");
    expect(r.fromCache).toBe(false);
    expect(fetch.calls.length).toBe(4);
  });

  test("刷新预算已用完：deadline 失败且不写缓存", async () => {
    const cache = memoryCache();
    const fetch = mockFetch([okPage, okBatch]);
    const r = await resolveGoogleNewsUrl(GN_URL, {
      fetch,
      cache,
      sleep: noSleep,
      deadlineMs: Date.now() - 1,
    });
    expect(r.status).toBe("failed");
    if (r.status === "failed") expect(r.errorCode).toBe("deadline");
    expect(cache.store.size).toBe(0);
  });
});

function gnItem(rank: number, id: string, title = "标题"): NewsItem {
  const url = `https://news.google.com/rss/articles/${id}?oc=5`;
  return {
    rank,
    title,
    url,
    source: "CNN",
    publishedAt: new Date().toISOString(),
    googleNewsUrl: url,
    urlResolveStatus: "pending",
    urlSource: "google-news",
    urlStatus: "google-news-unresolvable",
    readable: false,
    readerStatus: "google-news-unresolvable",
    articleReadable: false,
  };
}

describe("applyGoogleNewsResolution（批量应用到频道条目）", () => {
  test("成功条目补 canonicalUrl 并标可读，原始 url/googleNewsUrl 不动", async () => {
    const fetch = mockFetch([okPage, okBatch]);
    const item = gnItem(1, "CBMiAAA111");
    const { items, stats } = await applyGoogleNewsResolution([item], {
      fetch,
      cache: memoryCache(),
      sleep: noSleep,
    });
    expect(stats).toEqual({ attempted: 1, resolved: 1, failed: 0, cacheHits: 0, skipped: 0 });
    expect(items[0].canonicalUrl).toBe(REAL_URL);
    expect(items[0].originalUrl).toBe(REAL_URL);
    expect(items[0].sourceDomain).toBe("cnn.com");
    expect(items[0].urlResolveStatus).toBe("resolved");
    expect(items[0].urlStatus).toBe("resolved");
    expect(items[0].readable).toBe(true);
    expect(items[0].readerStatus).toBe("readable");
    // 字段分离：原始 RSS 链接保留
    expect(items[0].url).toBe(item.url);
    expect(items[0].googleNewsUrl).toBe(item.url);
  });

  test("失败条目保留原链接、写失败原因、绝不标可读", async () => {
    const fetch = mockFetch([{ status: 200, text: "<html>blocked</html>" }]);
    const { items, stats } = await applyGoogleNewsResolution([gnItem(1, "CBMiBBB222")], {
      fetch,
      cache: memoryCache(),
      sleep: noSleep,
    });
    expect(stats.failed).toBe(1);
    expect(items[0].readable).toBe(false);
    expect(items[0].canonicalUrl).toBeUndefined();
    expect(items[0].urlResolveStatus).toBe("failed");
    expect(items[0].urlResolveError).toContain("签名");
    expect(items[0].url).toContain("news.google.com");
  });

  test("普通 RSS 直连条目与已补链条目不解析（不浪费请求）", async () => {
    const fetch = mockFetch([okPage, okBatch]);
    const direct: NewsItem = {
      rank: 1,
      title: "BBC 直连",
      url: "https://www.bbc.com/news/articles/xyz",
      source: "BBC",
      publishedAt: new Date().toISOString(),
      originalUrl: "https://www.bbc.com/news/articles/xyz",
      canonicalUrl: "https://www.bbc.com/news/articles/xyz",
      urlSource: "bbc-rss",
      urlStatus: "direct",
      readable: true,
      readerStatus: "readable",
      articleReadable: true,
    };
    const matched: NewsItem = {
      ...gnItem(2, "CBMiCCC333"),
      originalUrl: "https://example.com/a",
      canonicalUrl: "https://example.com/a",
      urlStatus: "title-matched",
      readable: true,
      readerStatus: "readable",
      articleReadable: true,
    };
    const { items, stats } = await applyGoogleNewsResolution([direct, matched], {
      fetch,
      cache: memoryCache(),
      sleep: noSleep,
    });
    expect(stats.attempted).toBe(0);
    expect(stats.skipped).toBe(2);
    expect(fetch.calls.length).toBe(0);
    expect(items[0]).toBe(direct);
    expect(items[1]).toBe(matched);
  });

  test("解析后与已有直连条目同 URL：去重保留先出现者并重排 rank", async () => {
    const fetch: GnFetch = async (_url, init) =>
      init.method === "GET" ? okPage : okBatch;
    const direct: NewsItem = {
      rank: 1,
      title: "同一篇 CNN",
      url: REAL_URL,
      source: "CNN",
      publishedAt: new Date().toISOString(),
      originalUrl: REAL_URL,
      canonicalUrl: REAL_URL,
      urlSource: "direct-rss",
      urlStatus: "direct",
      readable: true,
      readerStatus: "readable",
      articleReadable: true,
    };
    const { items } = await applyGoogleNewsResolution(
      [direct, gnItem(2, "CBMiDDD444"), gnItem(3, "CBMiEEE555")],
      { fetch, cache: memoryCache(), sleep: noSleep },
    );
    // 两条 GN 都解到 REAL_URL，与直连重复，全部去重后只剩直连条目
    expect(items.length).toBe(1);
    expect(items[0].urlStatus).toBe("direct");
    expect(items[0].rank).toBe(1);
  });

  test("全局并发上限 4：10 条同时解析，峰值并发不超过 4", async () => {
    let active = 0;
    let peak = 0;
    const fetch: GnFetch = async (_url, init) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 15));
      active--;
      return init.method === "GET" ? okPage : okBatch;
    };
    const items = Array.from({ length: 10 }, (_, i) => gnItem(i + 1, `CBMiCONC${i}`));
    const { stats } = await applyGoogleNewsResolution(items, {
      fetch,
      cache: memoryCache(),
      sleep: noSleep,
    });
    expect(stats.resolved).toBe(10);
    expect(peak).toBeLessThanOrEqual(4);
  });
});

describe("正文真实标题匹配（CNN/Reuters/BBC 形态）", () => {
  test("RSS 标题与原站页标题匹配（去站点后缀）", () => {
    expect(
      titlesMatch(
        "US Senate passes bill to avert government shutdown, sending it to Trump",
        "US Senate passes bill to avert government shutdown, sending it to Trump | Reuters",
      ),
    ).toBe(true);
    expect(
      titlesMatch(
        "How Canada's Carney and India's Modi are mending ruptured ties",
        "How Canada's Carney and India's Modi are mending ruptured ties - BBC News",
      ),
    ).toBe(true);
    expect(
      titlesMatch(
        "Democrats learn an early lesson from government shutdown talks",
        "Democrats learn an early lesson from government shutdown talks | CNN Politics",
      ),
    ).toBe(true);
  });
  test("不同文章标题不匹配（防张冠李戴）", () => {
    expect(
      titlesMatch(
        "US Senate passes bill to avert government shutdown",
        "Stock markets rally as tech shares surge",
      ),
    ).toBe(false);
  });
});
