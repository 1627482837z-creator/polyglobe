import { beforeAll, expect, test } from "bun:test";
import { fetchArticle } from "./article";
import { canRecheckQueuedBlock, domainCircuitOpen, getFreshVerdict, recordVerdict, retryPolicy } from "./articleVerdicts";
import { parseRetryAfterMs } from "./proxyFetch";
import { runMigrations, sqliteDb } from "./db";

beforeAll(() => runMigrations());
const H = 3600_000;

test("Retry-After 支持秒数和 HTTP 日期，忽略无效值", () => {
  const now = Date.UTC(2026, 11, 14);
  expect(parseRetryAfterMs(" 60 ")).toBe(60_000);
  expect(parseRetryAfterMs(new Date(now + H).toUTCString(), now)).toBe(H);
  for (const s of ["invalid", "", "-1", "0.3", null]) expect(parseRetryAfterMs(s)).toBeNull();
});

test("连续短时错误指数退避，有上限，成功、换类或超过一天重置", async () => {
  const url = "https://reader-retry.example.com/item";
  for (const hours of [0.5, 1, 2, 4, 8, 8]) {
    await recordVerdict([url], { verdict: "failed", category: "network" });
    const v = (await getFreshVerdict(url))!;
    expect(v.expiresAt - v.checkedAt).toBe(hours * H);
  }
  const last = (await getFreshVerdict(url))!;
  expect(retryPolicy("network", last, last.checkedAt + 25 * H).failureStreak).toBe(1);
  expect(retryPolicy("timeout", last, last.checkedAt).failureStreak).toBe(1);
  expect(retryPolicy("blocked", last, 0).expiresAt).toBe(24 * H);
  await recordVerdict([url], { verdict: "ok" });
  expect((await getFreshVerdict(url))?.failureStreak).toBe(0);
});

for (const status of [403, 429, 503]) {
  test(`HTTP ${status} 指定等待时不连发，手动和队列遵守，同域生效、其他域独立`, async () => {
    const url = `https://wait${status}.example.com/test`;
    const previous = globalThis.fetch;
    const env = process.env.RSS_PROXY_URL;
    process.env.RSS_PROXY_URL = "";
    let calls = 0;
    try {
      globalThis.fetch = (async () => {
        calls++;
        return new Response("", { status, headers: { "Retry-After": "10800" } });
      }) as unknown as typeof fetch;
      const get = (u: string, force = false) => fetchArticle(u, {}, { force, origin: force ? "user" : "queue" });
      await expect(get(url)).rejects.toThrow("等待");
      const row = (await getFreshVerdict(url))!;
      expect(row.httpStatus).toBe(status);
      expect(row.expiresAt - row.checkedAt).toBe((status === 403 ? 24 : 3) * H);
      expect(row.retryAfterUntil).toBe(row.checkedAt + 3 * H);
      await expect(get(url, true)).rejects.toThrow("等待");
      await expect(get(url + "-more")).rejects.toThrow("等待");
      await expect(get(url + "-more", true)).rejects.toThrow("等待");
      expect(calls).toBe(1);
      expect((await getFreshVerdict(url))?.failureStreak).toBe(status === 403 ? 0 : 1);
      expect((await domainCircuitOpen("independent.example.com")).open).toBe(false);
      sqliteDb.run("UPDATE article_verdicts SET retry_after_until = 0 WHERE url_key = ?", [url]);
      await expect(get(url, true)).rejects.toThrow("等待");
      expect(calls).toBe(2);
    } finally {
      globalThis.fetch = previous;
      if (env === undefined) delete process.env.RSS_PROXY_URL;
      else process.env.RSS_PROXY_URL = env;
    }
  });
}

test("仅混合成功的站点允许人工复查旧队列 403，401、同站等待、近期或人工失败不重试", async () => {
  const host = "occasional.example.org", url = "https://" + host + "/read";
  await recordVerdict([url], { verdict: "failed", category: "blocked", httpStatus: 403, origin: "queue" });
  const v = (await getFreshVerdict(url))!;
  const now = v.checkedAt + 65_000;
  expect(await canRecheckQueuedBlock(v, host, now)).toBe(false);
  await recordVerdict([url + "-ok"], { verdict: "ok", trace: { finalDomain: host } });
  expect(await canRecheckQueuedBlock(v, host, now)).toBe(true);
  expect(await canRecheckQueuedBlock(v, host, v.checkedAt + 59_999)).toBe(false);
  expect(await canRecheckQueuedBlock({ ...v, httpStatus: 401 }, host, now)).toBe(false);
  expect(await canRecheckQueuedBlock({ ...v, verdictOrigin: "user" }, host, now)).toBe(false);
  expect(await canRecheckQueuedBlock({ ...v, retryAfterUntil: now + H }, host, now)).toBe(false);
  const previous = globalThis.fetch, env = process.env.RSS_PROXY_URL;
  let calls = 0;
  try {
    process.env.RSS_PROXY_URL = "";
    globalThis.fetch = (async () => {
      calls++;
      return new Response("", { status: 403 });
    }) as unknown as typeof fetch;
    sqliteDb.run("UPDATE article_verdicts SET checked_at = checked_at - 65000 WHERE url_key = ?", [url]);
    await expect(fetchArticle(url, {}, { origin: "queue" })).rejects.toThrow();
    expect(calls).toBe(0);
    const reads = await Promise.allSettled([fetchArticle(url), fetchArticle(url)]);
    expect(reads.every(x => x.status === "rejected")).toBe(true);
    await expect(fetchArticle(url)).rejects.toThrow();
    expect(calls).toBe(1);
    expect((await getFreshVerdict(url))?.verdictOrigin).toBe("user");
  } finally {
    globalThis.fetch = previous;
    if (env === undefined) delete process.env.RSS_PROXY_URL;
    else process.env.RSS_PROXY_URL = env;
  }
});

test("无 canonical 的 403 也计入熔断，同一次请求的多键不重复计", async () => {
  const host = "circuit-check.example.com", url = "https://" + host + "/";
  await recordVerdict([url+"1", url+"alias"], { verdict: "failed", category: "blocked", canonicalUrl: url+"1" });
  await recordVerdict([url+"2"], { verdict: "failed", category: "blocked" });
  expect(await domainCircuitOpen(host)).toMatchObject({ open: false, failures: 2 });
  await recordVerdict([url+"3"], { verdict: "failed", category: "blocked" });
  expect(await domainCircuitOpen(host)).toMatchObject({ open: true, failures: 3 });
});
