import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { ArticleError, fetchArticle } from "./article";
import type { ArticleVerdict } from "./articleVerdicts";
import { db, runMigrations } from "./db";
import { normalizeUrl } from "./rss";
import { articleVerdicts, feedBodies, type NewsItem } from "./schema";
import {
  buildCandidates, dispatchBudget, VerifyQueue, verifyQueueEnabled,
  type QueueCandidate, type VerifyQueueDeps,
} from "./verifyQueue";

// P0.2-2 后台验证队列测试矩阵（假时钟/假抓取，离线可测）。
const tick = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
let seq = 0;
function item(url: string, over: Partial<NewsItem> = {}): NewsItem {
  return {
    rank: 1, title: `Title ${url}`, url, source: "Src",
    publishedAt: null, publishedAtKind: "unknown",
    canonicalUrl: url, readerState: "unverified", ...over,
  };
}
function harness(over: Partial<VerifyQueueDeps> = {}) {
  let now = 1_700_000_000_000 + (seq++) * 10_000_000_000;
  const state = {
    enabled: true, refreshing: false, active: 0, waiting: 0,
    dispatched: [] as string[], persisted: [] as number[],
    verdicts: new Map<string, ArticleVerdict>(),
    inFlightUrls: new Set<string>(),
  };
  const deps: VerifyQueueDeps = {
    now: () => now,
    enabled: () => state.enabled,
    isRefreshing: () => state.refreshing,
    fetchLoad: () => ({ active: state.active, waiting: state.waiting }),
    isInFlight: (url) => state.inFlightUrls.has(url),
    fetch: async (c: QueueCandidate) => {
      state.dispatched.push(c.url);
      return { contentStatus: "SUCCESS_FULL", fetchAttempts: ["primary"], fetchOrigin: "queue" };
    },
    verdictsForKeys: async (keys) =>
      new Map(keys.filter((k) => state.verdicts.has(k)).map((k) => [k, state.verdicts.get(k)!])),
    domainStats: async () => new Map(),
    persistDispatch: async (at) => { state.persisted.push(at); },
    loadDispatch: async () => [],
    ...over,
  };
  return {
    q: new VerifyQueue(deps), state, deps,
    advance: (ms: number) => { now += ms; },
    now: () => now,
  };
}
const ch = (id: string, items: NewsItem[]) => ({ id, items });
const verdict = (key: string, over: Partial<ArticleVerdict> = {}): ArticleVerdict => ({
  urlKey: key, canonicalUrl: key, verdict: "failed", category: "blocked",
  httpStatus: 403, reason: "x", checkedAt: 0, expiresAt: Number.MAX_SAFE_INTEGER, ...over,
});

describe("P0.2-2 验证队列", () => {
  test("点击优先仅调整已入队项目，仍遵守刷新让行和域名限速",async()=>{
    const {q,state}=harness();
    const first="https://demo.example.com/first", second="https://demo.example.com/second";
    state.refreshing=true;
    await q.scan([ch("global",[
      {...item(first),fingerprint:"one"} as NewsItem,
      {...item(second),fingerprint:"two"} as NewsItem,
    ])],[]);
    expect(q.prioritize("unknown")).toBe(false);
    expect(q.prioritize("two")).toBe(true);
    await tick();
    expect(state.dispatched).toEqual([]);
    state.refreshing=false;
    await q.pump();
    await tick();
    expect(state.dispatched).toEqual([second]);
  });
  test("持续积压两天，滚动上限不突破且每小时都有派发", () => {
    const hour = 3600_000;
    const counts = Array(48).fill(0);
    let stamps: number[] = [];
    let now = 0;
    let maxHour = 0, maxDay = 0;
    while (now < 48 * hour) {
      stamps = stamps.filter(t => t > now - 24 * hour);
      const b = dispatchBudget(stamps, now);
      if (b.next > now) { now = b.next; continue; }
      stamps.push(now);
      counts[Math.floor(now / hour)]++;
      maxHour = Math.max(maxHour, b.hour + 1);
      maxDay = Math.max(maxDay, b.day + 1);
    }
    expect(maxHour).toBeLessThanOrEqual(150);
    expect(maxDay).toBeLessThanOrEqual(1500);
    expect(counts.every(n => n > 0)).toBe(true);
    expect(counts.reduce((n, c) => n + c, 0)).toBeGreaterThan(2600);
  });
  test("开关：默认关，1/true 开；关时扫描零入队零派发", async () => {
    expect(verifyQueueEnabled({})).toBe(false);
    expect(verifyQueueEnabled({ VERIFY_QUEUE_ENABLED: "1" })).toBe(true);
    expect(verifyQueueEnabled({ VERIFY_QUEUE_ENABLED: "true" })).toBe(true);
    expect(verifyQueueEnabled({ VERIFY_QUEUE_ENABLED: "0" })).toBe(false);
    const h = harness(); h.state.enabled = false;
    await h.q.scan([ch("us", [item("https://a.example.com/1")])], []);
    await tick();
    expect(h.state.dispatched).toEqual([]);
    const st = await h.q.status();
    expect(st.enabled).toBe(false);
    expect(st.queueLength).toBe(0);
  });

  test("预算：滚动小时 150 封顶，窗口滑动恢复；日 1500 封顶", async () => {
    const base = 1_700_000_000_000;
    const stamps = Array.from({ length: 150 }, (_, i) => base - i * 1000);
    const h = harness({ loadDispatch: async () => stamps.map((t) => t + (h.now() - base)) });
    await h.q.scan([ch("us", [item("https://a.example.com/b1")])], []);
    await tick();
    expect(h.state.dispatched).toEqual([]);
    h.advance(61 * 60_000);
    await h.q.pump(); await tick();
    expect(h.state.dispatched.length).toBe(1);

    const h2 = harness({
      loadDispatch: async () =>
        Array.from({ length: 1500 }, () => h2.now() - 2 * 60 * 60_000),
    });
    await h2.q.scan([ch("us", [item("https://a.example.com/b2")])], []);
    await tick();
    expect(h2.state.dispatched).toEqual([]);
    expect((await h2.q.status()).budget.dayUsed).toBe(1500);
  });

  test("预算退还：cache/负缓存/熔断不消耗不落派发事件，分类计数", async () => {
    const attempts: Record<string, string[]> = {
      c: ["cache"], n: ["negative-cache"], k: ["circuit-open"],
    };
    const h = harness({
      fetch: async (c) => {
        h.state.dispatched.push(c.url);
        const kind = c.url.slice(-1);
        return { contentStatus: "SUCCESS_SUMMARY", fetchAttempts: attempts[kind], fetchOrigin: "queue" };
      },
    });
    await h.q.scan([ch("us", [
      item("https://a.example.com/c"), item("https://b.example.com/n"),
      item("https://c.example.com/k"),
    ])], []);
    await tick(10);
    const st = await h.q.status();
    expect(st.budget.hourUsed).toBe(0);
    expect(h.state.persisted).toEqual([]);
    expect(st.counters.budgetRefunded).toEqual({ cache: 1, negativeCache: 1, circuit: 1 });
  });

  test("域名限速：同域名并发1+间隔20s，不同域名不阻塞，队首被占跳过", async () => {
    const resolvers: (() => void)[] = [];
    const h = harness({
      fetch: (c) => {
        h.state.dispatched.push(c.url);
        return new Promise((res) => resolvers.push(() =>
          res({ contentStatus: "SUCCESS_FULL", fetchAttempts: ["primary"], fetchOrigin: "queue" })));
      },
    });
    await h.q.scan([ch("global", [
      item("https://same.example.com/1"), item("https://same.example.com/2"),
      item("https://other.example.com/1"),
    ])], []);
    await tick();
    expect(h.state.dispatched).toEqual([
      "https://same.example.com/1", "https://other.example.com/1"]);
    resolvers.forEach((r) => r()); await tick();
    h.advance(10_000); await h.q.pump(); await tick();
    expect(h.state.dispatched.length).toBe(2);
    h.advance(10_001); await h.q.pump(); await tick();
    expect(h.state.dispatched.length).toBe(3);
    resolvers.forEach((r) => r()); await tick();
  });

  test("并发上限 2，完成后补位", async () => {
    const resolvers: (() => void)[] = [];
    const h = harness({
      fetch: (c) => {
        h.state.dispatched.push(c.url);
        return new Promise((res) => resolvers.push(() =>
          res({ contentStatus: "SUCCESS_FULL", fetchAttempts: ["primary"], fetchOrigin: "queue" })));
      },
    });
    await h.q.scan([ch("global",
      [1, 2, 3, 4, 5].map((i) => item(`https://d${i}.example.com/x`)))], []);
    await tick();
    expect(h.state.dispatched.length).toBe(2);
    resolvers[0](); await tick();
    expect(h.state.dispatched.length).toBe(3);
    resolvers.forEach((r) => r()); await tick();
  });

  test("优先级：P1热点/global > P2轮转 > P3；降权只排后；aging 升档", async () => {
    const items = (prefix: string, n: number) =>
      Array.from({ length: n }, (_, i) => item(`https://${prefix}${i}.example.com/x`));
    const { candidates } = buildCandidates(
      [ch("us", items("us", 7)), ch("gb", items("gb", 7)),
       ch("global", items("gl", 2))],
      [normalizeUrl("https://us6.example.com/x")], new Map(), 0);
    const tierOf = (u: string) => candidates.find((c) => c.url === u)!.tier;
    expect(tierOf("https://us6.example.com/x")).toBe(1);
    expect(tierOf("https://gl0.example.com/x")).toBe(1);
    expect(tierOf("https://us4.example.com/x")).toBe(2);
    expect(tierOf("https://us5.example.com/x")).toBe(3);
    const p2 = candidates.filter((c) => c.tier === 2).sort((a, b) => a.sortKey - b.sortKey);
    expect(p2.slice(0, 4).map((c) => c.url)).toEqual([
      "https://us0.example.com/x", "https://gb0.example.com/x",
      "https://us1.example.com/x", "https://gb1.example.com/x"]);
    // 降权：失败率高的域名同档排后但仍在队
    const demoted = buildCandidates(
      [ch("global", [item("https://bad.example.com/x"), item("https://good.example.com/x")])],
      [], new Map([["bad.example.com", { failed: 3, total: 4 }]]), 0).candidates;
    expect(demoted.find((c) => c.url.includes("bad"))!.demoted).toBe(true);
    // aging：P3 等待 >2h 升档，先于新 P2 派发
    const h = harness();
    h.state.active = 3;
    const filler = Array.from({ length: 6 }, (_, i) =>
      item(`https://f${i}.example.com/x`, { readerState: "verified-full" }));
    await h.q.scan([ch("us", [...filler, item("https://old.example.com/x")])], []);
    await tick();
    expect(h.state.dispatched).toEqual([]);
    h.advance(2 * 60 * 60_000 + 1);
    await h.q.scan([ch("gb", [item("https://new.example.com/x")]),
      ch("us", [...filler, item("https://old.example.com/x")])], []);
    h.state.active = 0;
    await h.q.pump(); await tick();
    expect(h.state.dispatched[0]).toBe("https://old.example.com/x");
  });

  test("去重合并：同键取最高档、channelIds 并集、标题冲突计数；在途跳过不占预算", async () => {
    const url = "https://dup.example.com/x";
    const { candidates, mergedTitleConflict } = buildCandidates(
      [ch("us", [item(url, { title: "A" })]),
       ch("global", [item(url, { title: "B" })])], [], new Map(), 0);
    expect(candidates.length).toBe(1);
    expect(candidates[0].tier).toBe(1);
    expect(candidates[0].channelIds.sort()).toEqual(["global", "us"]);
    expect(mergedTitleConflict).toBe(1);

    const h = harness();
    h.state.inFlightUrls.add(url);
    await h.q.scan([ch("global", [item(url)])], []);
    await tick();
    expect(h.state.dispatched).toEqual([]);
    const st = await h.q.status();
    expect(st.counters.skippedInFlight).toBe(1);
    expect(st.budget.hourUsed).toBe(0);
  });

  test("TTL 复用：新鲜判定不入队；短TTL类 2h 内不重验、2h 后可", async () => {
    const h = harness();
    const fresh = "https://fresh.example.com/x";
    const short = "https://short.example.com/x";
    h.state.verdicts.set(normalizeUrl(fresh), verdict(normalizeUrl(fresh),
      { checkedAt: h.now(), expiresAt: h.now() + 60_000 }));
    h.state.verdicts.set(normalizeUrl(short), verdict(normalizeUrl(short),
      { category: "timeout", checkedAt: h.now() - 60 * 60_000, expiresAt: h.now() - 1 }));
    await h.q.scan([ch("global", [item(fresh), item(short)])], []);
    await tick();
    expect(h.state.dispatched).toEqual([]);
    h.advance(61 * 60_000);
    await h.q.scan([ch("global", [item(short)])], []);
    await tick();
    expect(h.state.dispatched).toEqual([short]);
  });

  test("stale 剔除不占预算；刷新中零派发恢复后派发", async () => {
    const h = harness();
    h.state.active = 3;
    await h.q.scan([ch("global", [item("https://gone.example.com/x")])], []);
    await h.q.scan([ch("global", [item("https://stay.example.com/x",
      { readerState: "verified-full" })])], []);
    h.state.active = 0;
    await h.q.pump(); await tick();
    expect(h.state.dispatched).toEqual([]);
    expect((await h.q.status()).counters.droppedStale).toBe(1);

    const h2 = harness();
    h2.state.refreshing = true;
    await h2.q.scan([ch("global", [item("https://r.example.com/x")])], []);
    await tick();
    expect(h2.state.dispatched).toEqual([]);
    h2.state.refreshing = false;
    await h2.q.pump(); await tick();
    expect(h2.state.dispatched.length).toBe(1);
  });

  test("异常隔离：非 ArticleError 计数+冷却，调度不中断", async () => {
    const h = harness({
      fetch: async (c) => {
        h.state.dispatched.push(c.url);
        if (c.url.includes("boom")) throw new Error("bug");
        return { contentStatus: "SUCCESS_FULL", fetchAttempts: ["primary"], fetchOrigin: "queue" };
      },
    });
    await h.q.scan([ch("global", [
      item("https://boom.example.com/x"), item("https://ok.example.com/x")])], []);
    await tick(10);
    expect((await h.q.status()).counters.queueErrors).toBe(1);
    expect((await h.q.status()).counters.verifiedFull).toBe(1);
    await h.q.scan([ch("global", [item("https://boom.example.com/x")])], []);
    await tick();
    expect(h.state.dispatched.filter((u) => u.includes("boom")).length).toBe(1);
  });

  test("信号量让行 active>=3 零派发；user 来源合并退还不落事件", async () => {
    const h = harness();
    h.state.active = 3;
    await h.q.scan([ch("global", [item("https://y.example.com/x")])], []);
    await tick();
    expect(h.state.dispatched).toEqual([]);
    h.state.active = 2;
    await h.q.pump(); await tick();
    expect(h.state.dispatched.length).toBe(1);

    const h2 = harness({
      fetch: async (c) => {
        h2.state.dispatched.push(c.url);
        return { contentStatus: "SUCCESS_FULL", fetchAttempts: ["primary"], fetchOrigin: "user" };
      },
    });
    await h2.q.scan([ch("global", [item("https://u.example.com/x")])], []);
    await tick(10);
    const st = await h2.q.status();
    expect(st.budget.hourUsed).toBe(0);
    expect(h2.state.persisted).toEqual([]);
    expect(st.counters.verifiedFull).toBe(0);
    expect(st.counters.skippedInFlight).toBe(1);
  });

  test("重启预算恢复 + 覆盖率四统计：离开快照不计已验证", async () => {
    const persisted: number[] = [];
    const h = harness({
      persistDispatch: async (at) => { persisted.push(at); },
    });
    const a = "https://a1.example.com/x", b = "https://b1.example.com/x",
      c = "https://c1.example.com/x";
    await h.q.scan([ch("global", [item(a), item(b), item(c)])], []);
    await tick(10);
    expect(persisted.length).toBe(3);
    // 重启：新队列以持久化事件重建
    const h2 = harness({ loadDispatch: async () => persisted.map(() => h2.now() - 1000) });
    await h2.q.restoreBudget();
    expect((await h2.q.status()).budget.hourUsed).toBe(3);
    // 四统计：基线 3 条，1 条已验证、1 条离开、新增 1 条 unverified
    h.state.verdicts.set(normalizeUrl(a), verdict(normalizeUrl(a),
      { verdict: "ok", category: null, checkedAt: h.now(), expiresAt: h.now() + 60_000 }));
    const d = "https://d1.example.com/x";
    h.state.active = 3;
    await h.q.scan([ch("global", [
      item(a, { readerState: "verified-full" }), item(c), item(d)])], []);
    const cov = (await h.q.status()).coverage as {
      baselineSample: { total: number; verified: number; leftSnapshot: number; stillUnverified: number };
      newUnverified: number;
    };
    expect(cov.baselineSample).toEqual(
      { total: 3, verified: 1, leftSnapshot: 1, stillUnverified: 1 });
    expect(cov.newUnverified).toBe(1);
  });

  test("失败计数分类：ArticleError 记 verifiedFailed 与类别", async () => {
    const h = harness({
      fetch: async () => {
        throw new ArticleError(502, "blocked", "blocked",
          { httpStatus: 403, fetchAttempts: ["primary"], fetchOrigin: "queue" });
      },
    });
    await h.q.scan([ch("global", [item("https://f.example.com/x")])], []);
    await tick(10);
    const st = await h.q.status();
    expect(st.counters.verifiedFailed).toBe(1);
    expect(st.counters.failedByCategory).toEqual({ blocked: 1 });
    expect(st.budget.hourUsed).toBe(1);
    expect(h.state.persisted.length).toBe(1);
  });
});

describe("P0.2-2 真路径集成与迁移", () => {
  runMigrations();
  const TITLE = "Queue origin verification story headline for testing";
  const HTML = `<html><head><title>${TITLE}</title></head><body><article>
<p>Officials confirmed the development on Monday morning, prompting a detailed review by the department and a public statement from the minister responsible for the programme.</p>
<p>The review will examine records from the past year and publish its findings, while local residents said they welcomed the additional transparency and oversight.</p>
</article></body></html>`;
  function mockFetch(handler: (url: string) => unknown) {
    const real = globalThis.fetch;
    process.env.RSS_PROXY_URL = "";
    globalThis.fetch = (async (input: unknown) =>
      handler(String(input))) as unknown as typeof fetch;
    return () => { globalThis.fetch = real; };
  }
  const html200 = new Response(HTML,
    { status: 200, headers: { "content-type": "text/html" } });

  test("origin 归因：queue 触发记 queue，默认记 user；响应透传 fetchOrigin", async () => {
    const restore = mockFetch(() => html200.clone());
    try {
      const u1 = "https://origin.example.com/queue";
      const r1 = await fetchArticle(u1, { title: TITLE, source: "Src" },
        { force: true, origin: "queue" });
      expect(r1.fetchOrigin).toBe("queue");
      const row1 = (await db.select().from(articleVerdicts)
        .where(eq(articleVerdicts.urlKey, normalizeUrl(u1))))[0];
      expect(row1.verdictOrigin).toBe("queue");
      const u2 = "https://origin.example.com/user";
      const r2 = await fetchArticle(u2, { title: TITLE, source: "Src" },
        { force: true });
      expect(r2.fetchOrigin).toBe("user");
      const row2 = (await db.select().from(articleVerdicts)
        .where(eq(articleVerdicts.urlKey, normalizeUrl(u2))))[0];
      expect(row2.verdictOrigin).toBe("user");
    } finally { restore(); }
  });

  test("摘要降级：403+合格摘要 summary-only 不计全文，origin=queue", async () => {
    const url = "https://www.jornada.com.mx/noticia/2026/12/14/p022-summary";
    const title = "Titulo de prueba para la cola de verificacion";
    await db.insert(feedBodies).values({
      urlKey: normalizeUrl(url), title, source: "La Jornada",
      paragraphsJson: JSON.stringify([
        "Officials confirmed the measure on Monday and said a full review would follow, with residents welcoming the additional transparency."]),
      imagesJson: "[]", fetchedAt: Date.now(), summaryKind: "rss-description",
    }).onConflictDoUpdate({
      target: feedBodies.urlKey,
      set: { title, source: "La Jornada" },
    });
    const restore = mockFetch(() => new Response("blocked", { status: 403 }));
    try {
      const r = await fetchArticle(url, { title, source: "La Jornada" },
        { force: true, origin: "queue" });
      expect(r.contentStatus).toBe("SUCCESS_SUMMARY");
      expect(r.summaryOnly).toBe(true);
      expect(r.fetchOrigin).toBe("queue");
      const row = (await db.select().from(articleVerdicts)
        .where(eq(articleVerdicts.urlKey, normalizeUrl(url))))[0];
      expect(row.verdict).toBe("failed");
      expect(row.summaryQualified).toBe(1);
      expect(row.verdictOrigin).toBe("queue");
    } finally { restore(); }
  });

  test("迁移兼容：0017 加法列+派发事件表，旧行 origin 为 null", () => {
    const mem = new Database(":memory:");
    mem.exec(`CREATE TABLE article_verdicts (
      url_key TEXT PRIMARY KEY, canonical_url TEXT, verdict TEXT NOT NULL,
      category TEXT, http_status INTEGER, reason TEXT,
      checked_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      parser_version INTEGER, extraction_strategy TEXT, paragraphs INTEGER,
      chars INTEGER, title_score REAL, final_domain TEXT,
      summary_qualified INTEGER, summary_kind TEXT, fetch_attempts_json TEXT);`);
    mem.exec(`INSERT INTO article_verdicts (url_key, verdict, checked_at, expires_at)
      VALUES ('https://old.example.com/a', 'failed', 1, 9999999999999);`);
    mem.exec(readFileSync(join(process.cwd(), "drizzle", "0017_verify_queue.sql"), "utf-8"));
    const old = mem.query(
      "SELECT verdict_origin FROM article_verdicts WHERE url_key = ?",
    ).get("https://old.example.com/a") as { verdict_origin: string | null };
    expect(old.verdict_origin).toBeNull();
    mem.exec(`INSERT INTO verify_dispatch_events (dispatched_at, task_key)
      VALUES (123, 'https://x.example.com/a');`);
    const n = mem.query("SELECT COUNT(*) AS n FROM verify_dispatch_events")
      .get() as { n: number };
    expect(n.n).toBe(1);
    mem.close();
  });
});

describe("频道公平分配（2026-12-18 Ethan 拍板）", () => {
  test("零已验证频道优先于高覆盖 global，同档频道轮转不独占", async () => {
    const h = harness();
    const mk = (chId: string, n: number) =>
      Array.from({ length: n }, (_, i) => item(`https://${chId}${i}.example.com/a`));
    const globalItems = [
      ...Array.from({ length: 5 }, (_, i) =>
        item(`https://gv${i}.example.com/a`, { readerState: "verified-full" })),
      ...mk("g", 5),
    ];
    await h.q.scan([
      ch("global", globalItems),
      ch("aa", mk("aa", 5)),
      ch("bb", mk("bb", 5)),
    ], []);
    await tick(30);
    const first10 = h.state.dispatched.slice(0, 10);
    // 前 10 个派发全来自零已验证频道 aa/bb，global 一个不占
    expect(first10.every((u) => u.includes("aa") || u.includes("bb"))).toBe(true);
    expect(first10.filter((u) => u.includes("aa")).length).toBe(5);
    expect(first10.filter((u) => u.includes("bb")).length).toBe(5);
    // 轮转：前 4 个里两频道都出现，不是 aa 连派 5 个
    expect(new Set(first10.slice(0, 4).map((u) => u.slice(8, 10))).size).toBe(2);
    // 之后才轮到 global
    expect(h.state.dispatched.slice(10).every((u) => u.includes("://g"))).toBe(true);
  });

  test("buildCandidates 带主频道 verified-full 占比", () => {
    const { candidates } = buildCandidates([
      ch("global", [
        item("https://gv.example.com/a", { readerState: "verified-full" }),
        item("https://g1.example.com/a"),
      ]),
      ch("aa", [item("https://aa1.example.com/a")]),
    ], [], new Map(), Date.now());
    const g = candidates.find((c) => c.url.includes("g1"))!;
    const a = candidates.find((c) => c.url.includes("aa1"))!;
    expect(g.channelVerifiedRatio).toBe(0.5);
    expect(g.primaryChannelId).toBe("global");
    expect(a.channelVerifiedRatio).toBe(0);
    expect(a.primaryChannelId).toBe("aa");
  });
});
