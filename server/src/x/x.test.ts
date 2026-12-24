import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectCountriesInText } from "./countries";
import { XStore, buildXFeedPayload, X_LEGACY_ACCOUNTS, type StoredXPost } from "./store";
import { XCollector, X_MIN_POLL_INTERVAL_MS, resolveXPollIntervalMs } from "./collector";

const tempDirs: string[] = [];
function tempStore(): { store: XStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "polyglobe-x-"));
  tempDirs.push(dir);
  return { store: new XStore(join(dir, "x.db")), dir };
}
afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

const USERS = X_LEGACY_ACCOUNTS.map((a, i) => ({
  id: String(1000 + i), handle: a.handle, name: a.name, verified: true, followers: 100000 + i,
}));

function seedProfiles(store: XStore): void {
  for (const u of USERS) store.upsertAccount({ id: u.id, handle: u.handle, name: u.name, verified: true, followers: u.followers, collectedAt: "2026-12-23T11:00:00Z" });
}

function tweet(id: string, handle: string, text: string, created = "2026-12-23T11:55:00Z", collected = "2026-12-23T11:56:00Z") {
  return {
    id, text, created_at: created, collected_at: collected, lang: "en", url: `https://x.com/${handle}/status/${id}`,
    author: { id: String(USERS.find((u) => u.handle === handle)?.id ?? "1"), handle, name: handle, verified: true },
    likes: 10, retweets: 2, replies: 1, views: 1000,
  };
}

describe("X 事件地理定位（只依据正文）", () => {
  test("识别正文国家并忽略作者所在地口径", () => {
    const a = detectCountriesInText("China weighs broader rare earth export curbs in showdown over US chip bill");
    expect(a.codes).toContain("CHN");
    expect(a.codes).toContain("USA");
    const b = detectCountriesInText("Flooding hits Pakistan and Iran; analysis from Manchester");
    expect(b.codes).toEqual(["IRN", "PAK"]);
    expect(b.confidence).toBe("multiple");
    expect(detectCountriesInText("").confidence).toBe("none");
    expect(detectCountriesInText("Markets rally after central bank decision").confidence).toBe("none");
  });
});

describe("X 独立数据库 x.db", () => {
  test("建表、入库去重、48h 过滤与独立文件", () => {
    const { store, dir } = tempStore();
    expect(store.filePath).toBe(join(dir, "x.db"));
    const now = Date.parse("2026-12-23T12:00:00Z");
    const base: StoredXPost = {
      postId: "100", authorHandle: "Reuters", authorName: "Reuters", authorVerified: true,
      text: "Flooding hits Pakistan", url: "https://x.com/Reuters/status/100", lang: "en",
      createdAt: "2026-12-23T11:58:00Z", collectedAt: "2026-12-23T11:59:00Z", ingestLagMs: 60000,
      tier: 1, countryCodes: ["PAK"], countryConfidence: "single", likes: 1, retweets: 0, replies: 0, quotes: 0, views: 10,
      isRetweet: false, isReply: false, isQuote: false, firstSeenAt: "2026-12-23T11:59:00Z",
    };
    expect(store.insertPost(base)).toBe(true);
    expect(store.insertPost(base)).toBe(false);
    expect(store.insertPost({ ...base, postId: "200", createdAt: "2026-12-20T00:00:00Z", collectedAt: "2026-12-23T11:59:00Z" })).toBe(true);
    expect(store.countPosts()).toBe(2);
    expect(store.countRecentPosts(now)).toBe(1);
    const recent = store.queryRecentPosts(10, now);
    expect(recent).toHaveLength(1);
    expect(recent[0]!.countryCodes).toEqual(["PAK"]);
  });

  test("48h 窗口为每个账号保留最新动态，高频账号不再挤掉低频账号", () => {
    const { store } = tempStore();
    const now = Date.parse("2026-12-23T12:00:00Z");
    const mk = (postId: string, authorHandle: string, minutesAgo: number): StoredXPost => ({
      postId, authorHandle, authorName: authorHandle, authorVerified: true,
      text: `update ${postId}`, url: `https://x.com/${authorHandle}/status/${postId}`, lang: "en",
      createdAt: new Date(now - minutesAgo * 60_000).toISOString(),
      collectedAt: new Date(now - minutesAgo * 60_000 + 1000).toISOString(),
      ingestLagMs: 60_000, tier: 1, countryCodes: [], countryConfidence: "none",
      likes: 1, retweets: 0, replies: 0, quotes: 0, views: 5,
      isRetweet: false, isReply: false, isQuote: false,
      firstSeenAt: new Date(now - minutesAgo * 60_000 + 1000).toISOString(),
    });
    for (let i = 0; i < 30; i++) store.insertPost(mk(`r${i}`, "Reuters", i * 2 + 1));
    store.insertPost(mk("o1", "OpenAI", 300));
    store.insertPost(mk("o2", "OpenAI", 600));
    store.insertPost(mk("x1", "xAI", 3000)); // 超过 48h，不参与
    const recent = store.queryRecentPosts(10, now);
    expect(recent).toHaveLength(10);
    expect(recent.filter((p) => p.authorHandle === "OpenAI")).toHaveLength(2);
    expect(recent.filter((p) => p.authorHandle === "Reuters")).toHaveLength(8);
    expect(recent.some((p) => p.postId === "x1")).toBe(false);
    const times = recent.map((p) => Date.parse(p.createdAt));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(store.queryRecentPosts(1, now)[0]?.postId).toBe("r0");
  });
});

describe("X 预算护栏（每日 100 / 余额保护线 100 / 冻结 / 空结果）", () => {
  test("预留-结算与每日上限；空结果单独计数且 0 扣费", () => {
    const { store } = tempStore();
    const now = Date.parse("2026-12-23T12:00:00Z");
    store.recordZeroCreditCall({
      at: new Date(now).toISOString(), endpoint: "GET /v1/me", httpStatus: 200, creditsCharged: 0,
      balanceRemaining: 500, cache: null, items: 0, latencyMs: 10,
    });
    const h1 = store.reserveHold(100, "poll1", now);
    expect(h1.ok).toBe(true);
    if (!h1.ok) return;
    store.settleHold(h1.holdId, {
      at: new Date(now).toISOString(), endpoint: "POST /v1/users/tweets/batch", httpStatus: 200,
      creditsCharged: 100, balanceRemaining: 400, cache: "miss", items: 100, latencyMs: 50, emptyResult: false,
    });
    const blocked = store.reserveHold(1, "poll2", now);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.reason).toContain("daily_cap");

    const { store: s2 } = tempStore();
    s2.recordZeroCreditCall({
      at: new Date(now).toISOString(), endpoint: "GET /v1/me", httpStatus: 200, creditsCharged: 0,
      balanceRemaining: 500, cache: null, items: 0, latencyMs: 10,
    });
    const e = s2.reserveHold(50, "empty-poll", now);
    expect(e.ok).toBe(true);
    if (!e.ok) return;
    s2.settleHold(e.holdId, {
      at: new Date(now).toISOString(), endpoint: "POST /v1/users/tweets/batch", httpStatus: 200,
      creditsCharged: 0, balanceRemaining: 500, cache: "hit", items: 0, latencyMs: 20, emptyResult: true,
    });
    const sum = s2.budgetSummary(now);
    expect(sum.totalSpent).toBe(0);
    expect(sum.emptyCallsLast24h).toBe(1);
    expect(sum.heldTotal).toBe(0);
  });

  test("余额保护线 100 阻止花费；冻结预留阻止后续调用", () => {
    const { store } = tempStore();
    const now = Date.parse("2026-12-23T12:00:00Z");
    store.recordZeroCreditCall({
      at: new Date(now).toISOString(), endpoint: "GET /v1/me", httpStatus: 200, creditsCharged: 0,
      balanceRemaining: 150, cache: null, items: 0, latencyMs: 10,
    });
    expect(store.reserveHold(40, "ok", now).ok).toBe(true);
    const floor = store.reserveHold(60, "floor", now);
    expect(floor.ok).toBe(false);
    if (!floor.ok) expect(floor.reason).toContain("balance_floor");

    const { store: s2 } = tempStore();
    s2.recordZeroCreditCall({
      at: new Date(now).toISOString(), endpoint: "GET /v1/me", httpStatus: 200, creditsCharged: 0,
      balanceRemaining: 500, cache: null, items: 0, latencyMs: 10,
    });
    const hold = s2.reserveHold(40, "timeout", now);
    expect(hold.ok).toBe(true);
    if (!hold.ok) return;
    s2.freezeHold(hold.holdId, {
      at: new Date(now).toISOString(), endpoint: "POST /v1/users/tweets/batch", httpStatus: 0,
      creditsCharged: 0, balanceRemaining: null, cache: null, items: 0, latencyMs: 25000, note: "charge_unknown:timeout",
    });
    expect(s2.frozenHolds()).toHaveLength(1);
    expect(s2.heldTotal()).toBe(40);
    const blocked = s2.reserveHold(1, "next", now);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.reason).toBe("frozen_hold");
  });
});

describe("X 采集器（真实逻辑 + mock HTTP）", () => {
  test("首轮：/me → profiles → tweets 入库；次轮空结果 0 扣费且游标不倒退", async () => {
    const { store } = tempStore();
    const now = Date.parse("2026-12-23T12:00:00Z");
    let call = 0;
    const bodies: any[] = [];
    const fetchFn = (async (input: any, init?: any) => {
      call++;
      const url = new URL(String(input));
      if (init?.body) bodies.push({ path: url.pathname, body: JSON.parse(String(init.body)) });
      if (url.pathname === "/v1/me") {
        return jsonResponse({ balance: 500, rate_limit_qps: 1 });
      }
      if (url.pathname === "/v1/users/batch") {
        return jsonResponse({ data: USERS, errors: [], credits_charged: 10, balance_remaining: 490, cache: "miss", items: 10 });
      }
      if (url.pathname === "/v1/users/tweets/batch") {
        if (call === 3) {
          const rows = USERS.map((u) => ({
            user_id: u.id,
            tweets: u.handle === "Reuters" || u.handle === "NASA"
              ? [tweet(u.handle === "Reuters" ? "900001" : "900002", u.handle, `Flooding hits Pakistan and Iran — update from ${u.handle}`, "2026-12-23T11:55:00Z", "2026-12-23T11:56:00Z")]
              : [],
            reason: null,
          }));
          return jsonResponse({ data: rows, errors: [], credits_charged: 2, balance_remaining: 488, cache: "miss", items: 2 });
        }
        return jsonResponse({ data: USERS.map((u) => ({ user_id: u.id, tweets: [], reason: null })), errors: [], credits_charged: 0, balance_remaining: 488, cache: "hit", items: 0 });
      }
      return jsonResponse({ error: { code: "not_found", message: "no" } }, 404);
    }) as unknown as typeof fetch;
    const collector = new XCollector(store, { apiKey: "test-key", enabled: true, pollCount: 5, fetchFn, now: () => now, minRequestGapMs: 0 });

    const r1 = await collector.runOnce({ nowMs: now });
    expect(r1.status).toBe("ok");
    expect(r1.items).toBe(2);
    expect(r1.newPosts).toBe(2);
    expect(r1.creditsCharged).toBe(2);
    expect(r1.cursorAdvanced).toBe(true);
    expect(store.countPosts()).toBe(2);
    expect(store.getCursor()).toBe("900002");
    const p1 = store.queryRecentPosts(10, now);
    expect(p1.find((p) => p.postId === "900001")?.countryCodes).toEqual(["IRN", "PAK"]);
    const budget = store.budgetSummary(now);
    expect(budget.balance).toBe(488);
    expect(budget.dailySpent).toBe(12); // 10 profiles + 2 tweets
    expect(budget.totalSpent).toBe(12);
    expect(budget.heldTotal).toBe(0);

    const r2 = await collector.runOnce({ nowMs: now });
    expect(r2.status).toBe("ok");
    expect(r2.items).toBe(0);
    expect(r2.creditsCharged).toBe(0);
    expect(r2.cursorAdvanced).toBe(false);
    expect(store.getCursor()).toBe("900002");
    const pollBody = bodies.filter((b) => b.path === "/v1/users/tweets/batch").at(-1)!.body as any;
    expect(pollBody.since_id).toBe("900002");
    expect(pollBody.count).toBe(5);
    const b2 = store.budgetSummary(now);
    expect(b2.emptyCallsLast24h).toBe(1);
    expect(b2.balance).toBe(488);
    expect(b2.heldTotal).toBe(0);
  });

  test("401 认证失败：停止后续自动调用，不污染游标、不写负面缓存", async () => {
    const { store } = tempStore();
    seedProfiles(store);
    const now = Date.parse("2026-12-23T12:00:00Z");
    store.recordZeroCreditCall({
      at: new Date(now).toISOString(), endpoint: "GET /v1/me", httpStatus: 200, creditsCharged: 0,
      balanceRemaining: 500, cache: null, items: 0, latencyMs: 10,
    });
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      return jsonResponse({ error: { code: "invalid_api_key", message: "unauthorized" } }, 401);
    }) as unknown as typeof fetch;
    const collector = new XCollector(store, { apiKey: "wrong-key", enabled: true, pollCount: 5, fetchFn, now: () => now, minRequestGapMs: 0 });
    const r1 = await collector.runOnce({ nowMs: now });
    expect(r1.status).toBe("auth_error");
    expect(calls).toBe(1);
    expect(store.countPosts()).toBe(0);
    expect(store.getCursor()).toBeNull();
    expect(store.isAuthPaused()).toBe(true);
    expect(store.budgetSummary(now).heldTotal).toBe(0);
    const r2 = await collector.runOnce({ nowMs: now });
    expect(r2.status).toBe("paused");
    expect(calls).toBe(1); // 不再发请求
  });

  test("429：按 Retry-After 退避，不冻结、不计费", async () => {
    const { store } = tempStore();
    seedProfiles(store);
    const now = Date.parse("2026-12-23T12:00:00Z");
    store.recordZeroCreditCall({
      at: new Date(now).toISOString(), endpoint: "GET /v1/me", httpStatus: 200, creditsCharged: 0,
      balanceRemaining: 500, cache: null, items: 0, latencyMs: 10,
    });
    const fetchFn = (async () => jsonResponse({ error: { code: "rate_limited", message: "too many" } }, 429, { "retry-after": "30" })) as unknown as typeof fetch;
    const collector = new XCollector(store, { apiKey: "test-key", enabled: true, pollCount: 5, fetchFn, now: () => now, minRequestGapMs: 0 });
    const r = await collector.runOnce({ nowMs: now });
    expect(r.status).toBe("busy");
    expect(r.nextDelayMs).toBeGreaterThanOrEqual(60_000);
    expect(store.frozenHolds()).toHaveLength(0);
    expect(store.budgetSummary(now).heldTotal).toBe(0);
    expect(store.budgetSummary(now).totalSpent).toBe(0);
  });

  test("超时：冻结预留、暂停后续调用、不重试、不推进游标", async () => {
    const { store } = tempStore();
    seedProfiles(store);
    const now = Date.parse("2026-12-23T12:00:00Z");
    store.recordZeroCreditCall({
      at: new Date(now).toISOString(), endpoint: "GET /v1/me", httpStatus: 200, creditsCharged: 0,
      balanceRemaining: 500, cache: null, items: 0, latencyMs: 10,
    });
    store.setCursor("900000");
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    }) as unknown as typeof fetch;
    const collector = new XCollector(store, { apiKey: "test-key", enabled: true, pollCount: 5, fetchFn, now: () => now, minRequestGapMs: 0 });
    const r1 = await collector.runOnce({ nowMs: now });
    expect(r1.status).toBe("paused");
    expect(r1.reason).toBe("charge_unknown_frozen");
    expect(calls).toBe(1);
    expect(store.frozenHolds()).toHaveLength(1);
    expect(store.heldTotal()).toBe(50);
    expect(store.getCursor()).toBe("900000");
    const r2 = await collector.runOnce({ nowMs: now });
    expect(r2.status).toBe("paused");
    expect(r2.reason).toBe("frozen_hold");
    expect(calls).toBe(1); // 不自动重试
  });

  test("HTTP 5xx：不计费、不冻结、短退避", async () => {
    const { store } = tempStore();
    seedProfiles(store);
    const now = Date.parse("2026-12-23T12:00:00Z");
    store.recordZeroCreditCall({
      at: new Date(now).toISOString(), endpoint: "GET /v1/me", httpStatus: 200, creditsCharged: 0,
      balanceRemaining: 500, cache: null, items: 0, latencyMs: 10,
    });
    const fetchFn = (async () => jsonResponse({ error: { code: "server_error", message: "boom" } }, 503)) as unknown as typeof fetch;
    const collector = new XCollector(store, { apiKey: "test-key", enabled: true, pollCount: 5, fetchFn, now: () => now, minRequestGapMs: 0 });
    const r = await collector.runOnce({ nowMs: now });
    expect(r.status).toBe("outage");
    expect(r.nextDelayMs).toBeLessThanOrEqual(5 * 60_000);
    expect(store.frozenHolds()).toHaveLength(0);
    expect(store.budgetSummary(now).heldTotal).toBe(0);
  });
});

describe("X 后台采集节奏（跨重启）", () => {
  test("旧的 15 分钟变量也不能突破 30 分钟下限", () => {
    expect(resolveXPollIntervalMs("900000")).toBe(1800000);
    expect(resolveXPollIntervalMs("1800000")).toBe(1800000);
    expect(resolveXPollIntervalMs("3600000")).toBe(3600000);
    expect(resolveXPollIntervalMs("bad")).toBe(1800000);
  });

  test("已有旧版运行记录时重启不触发首轮，30 分钟到期才采集", async () => {
    const { store } = tempStore();
    let now = Date.parse("2026-12-23T12:00:00Z");
    store.recordRun({
      startedAt: new Date(now - 60_000).toISOString(), finishedAt: new Date(now).toISOString(),
      ok: true, status: "ok", reason: null, items: 0, newPosts: 0, creditsCharged: 0,
      balanceRemaining: 500, httpStatus: 200, latencyMs: 1, cache: null, errorCode: null, errorMessage: null,
    });
    seedProfiles(store);
    store.recordZeroCreditCall({ at: new Date(now).toISOString(), endpoint: "GET /v1/me", httpStatus: 200, creditsCharged: 0, balanceRemaining: 500, cache: null, items: 0, latencyMs: 1 });
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      return jsonResponse({ data: USERS.map(u => ({ user_id: u.id, tweets: [], reason: null })), errors: [], credits_charged: 0, balance_remaining: 500, items: 0 });
    }) as unknown as typeof fetch;
    const due = now + X_MIN_POLL_INTERVAL_MS;
    const first = new XCollector(store, { apiKey: "test-key", intervalMs: 900000, minRequestGapMs: 0, now: () => now, fetchFn });
    first.start();
    expect(first.nextPollAt).toBe(new Date(due).toISOString());
    await first.tick();
    expect(calls).toBe(0);
    first.stop();
    now += 10 * 60_000;
    const second = new XCollector(store, { apiKey: "test-key", minRequestGapMs: 0, now: () => now, fetchFn });
    await second.tick();
    expect(calls).toBe(0);
    now = due;
    await second.tick();
    expect(calls).toBe(1);
    expect(second.nextPollAt).toBe(new Date(due + X_MIN_POLL_INTERVAL_MS).toISOString());
    await second.tick();
    expect(calls).toBe(1);
    expect(store.budgetSummary(now).dailySpent).toBe(0);
    second.stop();
  });

  test("429 较长 Retry-After 和 5xx 均不会被重启或短间隔绕过", async () => {
    const { store, dir } = tempStore();
    let now = Date.parse("2026-12-23T12:00:00Z");
    seedProfiles(store);
    store.recordZeroCreditCall({ at: new Date(now).toISOString(), endpoint: "GET /v1/me", httpStatus: 200, creditsCharged: 0, balanceRemaining: 500, cache: null, items: 0, latencyMs: 1 });
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      return calls === 1
        ? jsonResponse({ error: { code: "rate_limited" } }, 429, { "retry-after": "2400" })
        : jsonResponse({ error: { code: "server_error" } }, 503);
    }) as unknown as typeof fetch;
    const first = new XCollector(store, { apiKey: "test-key", minRequestGapMs: 0, now: () => now, fetchFn });
    await first.tick();
    const due = now + 40 * 60_000;
    expect(first.nextPollAt).toBe(new Date(due).toISOString());
    first.stop();
    store.close();
    const reopened = new XStore(join(dir, "x.db"));
    now += 30 * 60_000;
    const second = new XCollector(reopened, { apiKey: "test-key", minRequestGapMs: 0, now: () => now, fetchFn });
    await second.tick();
    expect(calls).toBe(1);
    expect(second.nextPollAt).toBe(new Date(due).toISOString());
    now = due;
    await second.tick();
    expect(calls).toBe(2);
    expect(second.nextPollAt).toBe(new Date(now + X_MIN_POLL_INTERVAL_MS).toISOString());
    second.stop();
    reopened.close();
  });
});

describe("X 只读响应", () => {
  test("未配置 Key 诚实返回 not_configured；已配置返回原帖与免责声明", () => {
    const { store } = tempStore();
    const now = Date.parse("2026-12-23T12:00:00Z");
    const unconfigured = buildXFeedPayload(store, { configured: false, intervalMs: 900000, nextPollAt: null, nowMs: now });
    expect(unconfigured.status).toBe("not_configured");
    expect(unconfigured.items).toEqual([]);
    store.insertPost({
      postId: "1", authorHandle: "Reuters", authorName: "Reuters", authorVerified: true, text: "Flooding hits Pakistan",
      url: "https://x.com/Reuters/status/1", lang: "en", createdAt: "2026-12-23T11:50:00Z", collectedAt: "2026-12-23T11:51:00Z",
      ingestLagMs: 60000, tier: 1, countryCodes: ["PAK"], countryConfidence: "single",
      likes: 1, retweets: 0, replies: 0, quotes: 0, views: 5, isRetweet: false, isReply: false, isQuote: false, firstSeenAt: "2026-12-23T11:51:00Z",
    });
    const configured = buildXFeedPayload(store, { configured: true, intervalMs: 900000, nextPollAt: null, nowMs: now });
    expect(configured.status).toBe("ok");
    expect(configured.items).toHaveLength(1);
    expect(configured.items[0]!.countries[0]).toEqual({ code: "PAK", name: "巴基斯坦" });
    expect(configured.disclaimer).toContain("未经 POLYGLOBE 新闻核验");
    expect(configured.accounts).toHaveLength(10);
  });
});