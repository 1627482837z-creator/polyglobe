/**
 * Google News URL Resolver（2026-12-12 加，推翻 resolveUrl.ts 旧结论）。
 *
 * 旧结论说 CBMi 令牌解不出原站地址——令牌本身确实是加密不透明数据，
 * 但 Google 自己的中转页会把签名参数下发给浏览器，再由页面 JS 调内部
 * batchexecute 接口换真实 URL。服务端复刻这条链即可纯 HTTP 解析：
 *   1. GET https://news.google.com/rss/articles/<id>
 *      中转页 HTML 里有 data-n-a-sg（签名）与 data-n-a-ts（时间戳）；
 *   2. POST https://news.google.com/_/DotsSplashUi/data/batchexecute
 *      rpc id "Fbv4je"，garturlreq 载荷带 id + ts + sg；
 *   3. 响应（`)]}'` 守卫行之后）含 ["garturlres","https://真实URL",1]。
 * 机制参考 dariandanciu/google-news-url-decoder（MIT License，
 * https://github.com/dariandanciu/google-news-url-decoder），本文件为
 * 独立实现，未引入其代码/依赖；2026-12-12 已用线上真实条目
 * （CNN/Reuters/BBC 等）实测验证机制可用。
 *
 * 这是未公开接口，Google 改版随时可能失效：失效时明确失败降级
 *（保留原始 Google News 链接 + 打开原文入口），绝不靠标题搜索猜 URL、
 * 绝不把解析失败标成可读、绝不绕付费墙（解析只拿 URL，正文抓取与
 * 标题校验仍走 resolveUrl.ts / article.ts 原链路）。
 *
 * 约束：SQLite 缓存优先（url_resolutions 表，成功 7 天、失败 1 小时、
 * 429 失败 15 分钟）；全局并发上限 4；单请求超时 10 秒；429/5xx/超时/
 * 网络错误有限重试（共 3 次尝试）+ 指数退避（尊重 Retry-After）；
 * 同一链接并发解析只发一次请求（in-flight 去重）；字段分离——
 * googleNewsUrl 保留原始 RSS 链接，canonicalUrl 才是真实原文地址。
 */
import { and, eq, isNotNull, lt } from "drizzle-orm";
import { db } from "./db";
import { readBodyCapped, readStreamCapped } from "./limits";
import {
  ProxyHttpError,
  parseRetryAfterMs,
  ProxyTunnelError,
  fetchTextViaProxy,
  invalidateProxyCache,
  resolveProxyConfig,
} from "./proxyFetch";
import { normalizeUrl } from "./rss";
import { urlResolutions, type NewsItem } from "./schema";

export type GnResolveErrorCode =
  | "not-google-news"
  | "no-signature"
  | "no-url-returned"
  | "rate-limited"
  | "timeout"
  | "http-error"
  | "network-error"
  | "invalid-canonical"
  | "deadline";

export type GnResolution =
  | {
      status: "resolved";
      googleNewsUrl: string;
      canonicalUrl: string;
      sourceDomain: string;
      fromCache: boolean;
    }
  | {
      status: "failed";
      googleNewsUrl: string;
      errorCode: GnResolveErrorCode;
      error: string;
      fromCache: boolean;
    };

export type GnFetchResponse = {
  status: number;
  text: string;
  /** 跟随重定向后的最终 URL（直连路径才有；代理路径不暴露） */
  finalUrl?: string;
  retryAfterMs?: number;
};

/** 可注入的抓取函数（测试用 mock 覆盖 429/超时等，生产走 defaultGnFetch）。 */
export type GnFetch = (
  url: string,
  init: {
    method: "GET" | "POST";
    body?: string;
    headers?: Record<string, string>;
    timeoutMs: number;
  },
) => Promise<GnFetchResponse>;

export type GnCacheEntry = {
  status: "resolved" | "failed";
  canonicalUrl: string | null;
  sourceDomain: string | null;
  errorCode: string | null;
  error: string | null;
  resolvedAt: number;
};

export type GnCache = {
  get: (key: string) => Promise<GnCacheEntry | null>;
  set: (
    key: string,
    googleNewsUrl: string,
    entry: GnCacheEntry,
  ) => Promise<void>;
};

export type GnDeps = {
  fetch?: GnFetch;
  cache?: GnCache | null;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** 单请求超时（默认 10 秒） */
  timeoutMs?: number;
  /** 总尝试次数上限（默认 3，含首次） */
  maxAttempts?: number;
  /** 绝对截止时间（毫秒）；超了不再重试/不再开新解析 */
  deadlineMs?: number;
};

const BATCHEXECUTE_URL =
  "https://news.google.com/_/DotsSplashUi/data/batchexecute";
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const MAX_CONCURRENT = 4;
const RESOLVED_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const FAILED_CACHE_TTL_MS = 60 * 60 * 1000;
const RATE_LIMITED_CACHE_TTL_MS = 15 * 60 * 1000;

/**
 * 从 Google News 链接提取文章 id。只认 news.google.com 域名下
 * /(rss/)?(articles|read)/<id> 形态；其他链接返回 null（无法识别）。
 */
export function parseGoogleNewsArticleId(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase();
  if (host !== "news.google.com" && !host.endsWith(".news.google.com")) {
    return null;
  }
  return u.pathname.match(/\/(?:rss\/)?(?:articles|read)\/([\w-]+)/)?.[1] ?? null;
}

export function isGoogleNewsArticleUrl(raw: string): boolean {
  return parseGoogleNewsArticleId(raw) !== null;
}

/** 从中转页 HTML 提取签名参数 data-n-a-sg / data-n-a-ts。 */
export function extractSignatureParams(
  html: string,
): { sg: string; ts: number } | null {
  const sg = html.match(/data-n-a-sg="([^"]+)"/)?.[1];
  const tsRaw = html.match(/data-n-a-ts="([^"]+)"/)?.[1];
  if (!sg || !tsRaw) return null;
  const ts = Number(tsRaw);
  if (!Number.isFinite(ts)) return null;
  return { sg, ts };
}

/** batchexecute 请求体：Fbv4je rpc + garturlreq 载荷（X 为 Google 页面同款占位）。 */
export function buildBatchexecuteBody(
  articleId: string,
  params: { sg: string; ts: number },
): string {
  const inner = JSON.stringify([
    "garturlreq",
    [
      [
        "X",
        "X",
        ["X", "X"],
        null,
        null,
        1,
        1,
        "US:en",
        null,
        1,
        null,
        null,
        null,
        null,
        null,
        0,
        1,
      ],
      "X",
      "X",
      1,
      [1, 1, 1],
      1,
      1,
      null,
      0,
      0,
      null,
      0,
    ],
    articleId,
    params.ts,
    params.sg,
  ]);
  return `f.req=${encodeURIComponent(
    JSON.stringify([[["Fbv4je", inner, null, "generic"]]]),
  )}`;
}

/** 从 batchexecute 响应提取 garturlres 的真实 URL；没有则 null。 */
export function parseBatchexecuteResponse(text: string): string | null {
  for (const line of text.split("\n")) {
    if (!line.startsWith("[[")) continue;
    let rows: unknown;
    try {
      rows = JSON.parse(line);
    } catch {
      continue;
    }
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!Array.isArray(row) || row[1] !== "Fbv4je" || typeof row[2] !== "string") {
        continue;
      }
      try {
        const url = (JSON.parse(row[2]) as unknown[])?.[1];
        if (typeof url === "string" && /^https?:\/\//i.test(url)) return url;
      } catch {
        /* 该行不是预期结构，继续找 */
      }
    }
  }
  return null;
}

/**
 * 校验解出的真实 URL：http/https、非 Google News 本身、非内网/本机。
 * 抓正文前 resolveUrl.validateArticleUrl 还会再做完整 SSRF 校验，
 * 这里先挡住明显不该标可读的地址。
 */
export function validateCanonicalUrl(
  raw: string,
): { ok: true; url: string; sourceDomain: string } | { ok: false; error: string } {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return { ok: false, error: `解出的地址不是合法 URL：${raw.slice(0, 80)}` };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, error: `解出的地址协议不支持：${u.protocol}` };
  }
  if (u.port !== "" && u.port !== "80" && u.port !== "443") {
    return { ok: false, error: "解出的地址带非标准端口，拒绝" };
  }
  const host = u.hostname.toLowerCase();
  if (host === "news.google.com" || host.endsWith(".news.google.com")) {
    return { ok: false, error: "解出的地址仍是 Google News 中转链接" };
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    /^(10\.|127\.|0\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) ||
    host === "::1" ||
    host === "::"
  ) {
    return { ok: false, error: "解出的地址指向内网/本机，拒绝" };
  }
  return { ok: true, url: u.toString(), sourceDomain: host.replace(/^www\./, "") };
}

// ---- 默认抓取：有本地代理走代理（国内直连 news.google.com 会挂起），否则直连 ----

async function defaultGnFetch(
  url: string,
  init: {
    method: "GET" | "POST";
    body?: string;
    headers?: Record<string, string>;
    timeoutMs: number;
  },
): Promise<GnFetchResponse> {
  const proxy = await resolveProxyConfig();
  if (proxy) {
    try {
      const text = await fetchTextViaProxy(url, proxy, init.timeoutMs, {
        method: init.method,
        body: init.body,
        headers: init.headers,
      });
      return { status: 200, text };
    } catch (err) {
      if (err instanceof ProxyTunnelError) {
        invalidateProxyCache();
        console.warn(`[google-news] 代理不可用（${err.message}），回退直连`);
      } else if (err instanceof ProxyHttpError) {
        return {
          status: err.status,
          text: err.responsePrefix,
          retryAfterMs: err.retryAfterMs ?? undefined,
        };
      } else {
        throw err;
      }
    }
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), init.timeoutMs);
  try {
    const res = await fetch(url, {
      method: init.method,
      body: init.body,
      signal: ctrl.signal,
      // GET 中转页跟随重定向（偶尔直接跳原站，最终 URL 即真实地址）；
      // POST batchexecute 不跟随，3xx 按错误处理。
      redirect: init.method === "GET" ? "follow" : "manual",
      headers: {
        "User-Agent": BROWSER_UA,
        "Accept-Language": "en-US,en;q=0.9",
        ...init.headers,
      },
    });
    const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after")) ?? undefined;
    if (!res.ok) {
      // Google also uses 503 for automated-query restrictions. Read at most 4 KiB.
      if (res.status === 503 && res.body) {
        const { buf } = await readStreamCapped(res.body, { maxBytes: 4096, allowTruncate: true });
        return { status: 503, text: buf.toString("utf8"), retryAfterMs };
      }
      await res.body?.cancel().catch(() => {});
      return { status: res.status, text: "", retryAfterMs };
    }
    const buf = await readBodyCapped(res, "Google News 响应体");
    return { status: res.status, text: buf.toString("utf8"), finalUrl: res.url, retryAfterMs };
  } finally {
    clearTimeout(timer);
  }
}

// ---- SQLite 缓存（url_resolutions 表；google_news_url 非空的行才是 GN 缓存） ----

const sqliteCache: GnCache = {
  async get(key) {
    const rows = await db
      .select()
      .from(urlResolutions)
      .where(eq(urlResolutions.urlKey, key));
    const row = rows[0];
    if (!row || !row.googleNewsUrl) return null;
    return {
      status: row.status === "resolved" ? "resolved" : "failed",
      canonicalUrl: row.canonicalUrl,
      sourceDomain: row.sourceDomain,
      errorCode: row.failureCode,
      error: row.urlResolveError,
      resolvedAt: row.resolvedAt,
    };
  },
  async set(key, googleNewsUrl, entry) {
    const values = {
      urlKey: key,
      canonicalUrl: entry.canonicalUrl,
      source: null,
      status: entry.status,
      failureCode: entry.errorCode,
      resolvedAt: entry.resolvedAt,
      googleNewsUrl,
      sourceDomain: entry.sourceDomain,
      urlResolveError: entry.error,
    };
    await db
      .insert(urlResolutions)
      .values(values)
      .onConflictDoUpdate({ target: urlResolutions.urlKey, set: values });
  },
};

/** 剪枝：删 7 天前的 GN 解析缓存行，避免表无限增长（失败行 TTL 更短，一并清掉）。 */
export async function pruneGoogleNewsCache(nowMs: number): Promise<void> {
  try {
    await db
      .delete(urlResolutions)
      .where(
        and(
          isNotNull(urlResolutions.googleNewsUrl),
          lt(urlResolutions.resolvedAt, nowMs - RESOLVED_CACHE_TTL_MS),
        ),
      );
  } catch (err) {
    console.warn("[google-news] 缓存剪枝失败（不阻塞解析）：", (err as Error).message);
  }
}

// ---- 全局并发上限 + in-flight 去重 ----

let activeCount = 0;
const waitQueue: Array<() => void> = [];

async function acquireSlot(deadlineMs: number | undefined, now: () => number): Promise<boolean> {
  if (activeCount < MAX_CONCURRENT) {
    activeCount++;
    return true;
  }
  const granted = await new Promise<boolean>((resolve) => {
    const grant = () => resolve(true);
    waitQueue.push(grant);
    if (deadlineMs !== undefined) {
      const remain = deadlineMs - now();
      if (remain <= 0) {
        const i = waitQueue.indexOf(grant);
        if (i >= 0) waitQueue.splice(i, 1);
        resolve(false);
        return;
      }
      setTimeout(() => {
        const i = waitQueue.indexOf(grant);
        if (i >= 0) {
          waitQueue.splice(i, 1);
          resolve(false);
        }
      }, remain);
    }
  });
  if (granted) activeCount++;
  return granted;
}

function releaseSlot(): void {
  activeCount = Math.max(0, activeCount - 1);
  const next = waitQueue.shift();
  if (next) next();
}

const inFlight = new Map<string, Promise<GnResolution>>();

class GnFailure extends Error {
  code: GnResolveErrorCode;
  retryable: boolean;
  retryAfterMs?: number;
  constructor(
    code: GnResolveErrorCode,
    message: string,
    opts: { retryable?: boolean; retryAfterMs?: number } = {},
  ) {
    super(message);
    this.code = code;
    this.retryable = opts.retryable ?? false;
    this.retryAfterMs = opts.retryAfterMs;
  }
}

function httpFailure({ status, text, retryAfterMs }: GnFetchResponse, what: string): GnFailure {
  if (status === 503 && /sending automated queries|unusual traffic from your computer network/i.test(text)) {
    return new GnFailure("rate-limited", `Google News 限制自动请求（HTTP 503，${what}）`, { retryAfterMs });
  }
  if (status === 429) {
    return new GnFailure("rate-limited", `Google News 限流（HTTP 429，${what}）`, {
      retryable: true,
      retryAfterMs,
    });
  }
  return new GnFailure("http-error", `Google News 返回 HTTP ${status}（${what}）`, {
    retryable: status >= 500,
    retryAfterMs,
  });
}

async function decodeOnce(
  articleId: string,
  gnFetch: GnFetch,
  timeoutMs: number,
): Promise<{ canonicalUrl: string; sourceDomain: string }> {
  const page = await gnFetch(`https://news.google.com/rss/articles/${articleId}`, {
    method: "GET",
    timeoutMs,
  });
  if (page.status < 200 || page.status >= 300) {
    throw httpFailure(page, "中转页");
  }
  // 偶发直接重定向到原站：最终 URL 本身就是真实地址，不再调 batchexecute。
  if (page.finalUrl && !parseGoogleNewsArticleId(page.finalUrl)) {
    const v = validateCanonicalUrl(page.finalUrl);
    if (v.ok) return { canonicalUrl: v.url, sourceDomain: v.sourceDomain };
  }
  const params = extractSignatureParams(page.text);
  if (!params) {
    throw new GnFailure(
      "no-signature",
      "Google News 中转页没有签名参数（data-n-a-sg/ts），Google 可能改版或返回了拦截页",
    );
  }
  const res = await gnFetch(BATCHEXECUTE_URL, {
    method: "POST",
    body: buildBatchexecuteBody(articleId, params),
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
    timeoutMs,
  });
  if (res.status < 200 || res.status >= 300) {
    throw httpFailure(res, "batchexecute");
  }
  const real = parseBatchexecuteResponse(res.text);
  if (!real) {
    throw new GnFailure("no-url-returned", "Google News 未返回真实 URL（garturlres 缺失）");
  }
  const v = validateCanonicalUrl(real);
  if (v.ok) return { canonicalUrl: v.url, sourceDomain: v.sourceDomain };
  throw new GnFailure("invalid-canonical", v.error);
}

function cacheTtlMs(entry: GnCacheEntry): number {
  if (entry.status === "resolved") return RESOLVED_CACHE_TTL_MS;
  const base = entry.errorCode === "rate-limited" ? RATE_LIMITED_CACHE_TTL_MS : FAILED_CACHE_TTL_MS;
  // Keep explicit waits across restarts without changing the resolution table.
  const until = entry.error?.match(/Retry-After: (\S+)$/)?.[1];
  return until ? Math.max(base, (Date.parse(until) || 0) - entry.resolvedAt) : base;
}

/**
 * 解析一条 Google News 链接为真实原文 URL。
 * 缓存优先 → in-flight 去重 → 并发上限内发请求 → 失败有限重试+指数退避。
 * 永不抛错：结果要么 resolved（带 canonicalUrl/sourceDomain），
 * 要么 failed（带明确 errorCode/error），调用方据此降级展示。
 */
export async function resolveGoogleNewsUrl(
  googleNewsUrl: string,
  deps: GnDeps = {},
): Promise<GnResolution> {
  const now = deps.now ?? Date.now;
  const articleId = parseGoogleNewsArticleId(googleNewsUrl);
  if (!articleId) {
    return {
      status: "failed",
      googleNewsUrl,
      errorCode: "not-google-news",
      error: "不是可识别的 Google News 文章链接",
      fromCache: false,
    };
  }
  const key = normalizeUrl(googleNewsUrl);
  const cache = deps.cache === undefined ? sqliteCache : deps.cache;
  if (cache) {
    try {
      const hit = await cache.get(key);
      if (hit && now() - hit.resolvedAt < cacheTtlMs(hit)) {
        if (hit.status === "resolved" && hit.canonicalUrl) {
          let domain = hit.sourceDomain ?? "";
          if (!domain) {
            try {
              domain = new URL(hit.canonicalUrl).hostname.replace(/^www\./, "");
            } catch {
              domain = "";
            }
          }
          return {
            status: "resolved",
            googleNewsUrl,
            canonicalUrl: hit.canonicalUrl,
            sourceDomain: domain,
            fromCache: true,
          };
        }
        if (hit.status === "failed") {
          return {
            status: "failed",
            googleNewsUrl,
            errorCode: (hit.errorCode as GnResolveErrorCode) ?? "http-error",
            error: hit.error ?? "解析失败（缓存记录）",
            fromCache: true,
          };
        }
      }
    } catch (err) {
      console.warn("[google-news] 缓存读取失败（继续实时解析）：", (err as Error).message);
    }
  }

  const existing = inFlight.get(key);
  if (existing) return existing;

  const run = (async (): Promise<GnResolution> => {
    const gnFetch = deps.fetch ?? defaultGnFetch;
    const sleep =
      deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxAttempts = Math.max(1, deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);

    const granted = await acquireSlot(deps.deadlineMs, now);
    if (!granted) {
      return {
        status: "failed",
        googleNewsUrl,
        errorCode: "deadline",
        error: "解析队列等待超时（刷新预算已用完），下次刷新重试",
        fromCache: false,
      };
    }
    try {
      let lastFailure: GnFailure | null = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (deps.deadlineMs !== undefined && now() > deps.deadlineMs) {
          lastFailure = new GnFailure("deadline", "解析超时（刷新预算已用完），下次刷新重试");
          break;
        }
        try {
          const { canonicalUrl, sourceDomain } = await decodeOnce(
            articleId,
            gnFetch,
            timeoutMs,
          );
          if (cache) {
            await cache
              .set(key, googleNewsUrl, {
                status: "resolved",
                canonicalUrl,
                sourceDomain,
                errorCode: null,
                error: null,
                resolvedAt: now(),
              })
              .catch((err) =>
                console.warn("[google-news] 缓存写入失败：", (err as Error).message),
              );
          }
          return { status: "resolved", googleNewsUrl, canonicalUrl, sourceDomain, fromCache: false };
        } catch (err) {
          if (err instanceof GnFailure) {
            lastFailure = err;
          } else if (
            (err as Error).name === "AbortError" ||
            (err as Error).message === "The operation was aborted"
          ) {
            lastFailure = new GnFailure(
              "timeout",
              `Google News 解析请求超时（${Math.round(timeoutMs / 1000)} 秒）`,
              { retryable: true },
            );
          } else {
            lastFailure = new GnFailure(
              "network-error",
              `Google News 解析网络错误（${(err as Error).message}）`,
              { retryable: true },
            );
          }
          if (!lastFailure.retryable || attempt >= maxAttempts || (lastFailure.retryAfterMs ?? 0) > 15_000) break;
          const backoff = Math.min(
            15_000,
            Math.max(
              lastFailure.retryAfterMs ?? 0,
              800 * 2 ** (attempt - 1) * (0.5 + Math.random()),
            ),
          );
          if (deps.deadlineMs !== undefined && now() + backoff > deps.deadlineMs) break;
          await sleep(backoff);
        }
      }
      const failure =
        lastFailure ?? new GnFailure("network-error", "Google News 解析失败");
      // deadline 失败不写缓存（下次刷新立即重试）；其余失败短 TTL 缓存防打爆
      if (cache && failure.code !== "deadline") {
        await cache
          .set(key, googleNewsUrl, {
            status: "failed",
            canonicalUrl: null,
            sourceDomain: null,
            errorCode: failure.code,
            error: failure.retryAfterMs
              ? `${failure.message} Retry-After: ${new Date(now() + failure.retryAfterMs).toISOString()}`
              : failure.message,
            resolvedAt: now(),
          })
          .catch((err) =>
            console.warn("[google-news] 缓存写入失败：", (err as Error).message),
          );
      }
      return {
        status: "failed",
        googleNewsUrl,
        errorCode: failure.code,
        error: failure.message,
        fromCache: false,
      };
    } finally {
      releaseSlot();
    }
  })();

  inFlight.set(key, run);
  try {
    return await run;
  } finally {
    inFlight.delete(key);
  }
}

export type GnBatchStats = {
  attempted: number;
  resolved: number;
  failed: number;
  cacheHits: number;
  skipped: number;
};

/**
 * 把一批频道条目里的 Google News 未解析项批量解析（news.ts 刷新链路用，
 * 在直连标题补链之后调用：已补链/直连条目不浪费解析请求）。
 * 成功：补 canonicalUrl/originalUrl/sourceDomain 并标可读，原始 url 与
 * googleNewsUrl 保留不动；失败：保留原链接，写 urlResolveStatus/Error，
 * readable 保持 false，绝不虚标。解析后与已有条目同 URL 的重复项移除并重排 rank。
 */
export async function applyGoogleNewsResolution(
  items: NewsItem[],
  deps: GnDeps = {},
): Promise<{ items: NewsItem[]; stats: GnBatchStats }> {
  const stats: GnBatchStats = { attempted: 0, resolved: 0, failed: 0, cacheHits: 0, skipped: 0 };
  const targets = items.filter(
    (it) =>
      it.urlSource === "google-news" &&
      it.urlStatus === "google-news-unresolvable" &&
      !it.canonicalUrl &&
      !it.originalUrl &&
      isGoogleNewsArticleUrl(it.url),
  );
  stats.skipped = items.length - targets.length;
  if (targets.length === 0) return { items, stats };

  const results = new Map<string, GnResolution>();
  await Promise.all(
    targets.map(async (it) => {
      const r = await resolveGoogleNewsUrl(it.googleNewsUrl ?? it.url, deps);
      results.set(it.url, r);
      stats.attempted++;
      if (r.fromCache) stats.cacheHits++;
      if (r.status === "resolved") stats.resolved++;
      else stats.failed++;
    }),
  );

  const mapped = items.map((it) => {
    const r = results.get(it.url);
    if (!r) return it;
    if (r.status === "resolved") {
      return {
        ...it,
        googleNewsUrl: it.googleNewsUrl ?? it.url,
        canonicalUrl: r.canonicalUrl,
        originalUrl: r.canonicalUrl,
        sourceDomain: r.sourceDomain,
        urlResolveStatus: "resolved" as const,
        urlResolveError: undefined,
        urlStatus: "resolved" as const,
        readable: true,
        readerStatus: "readable" as const,
        articleReadable: true,
      };
    }
    return {
      ...it,
      googleNewsUrl: it.googleNewsUrl ?? it.url,
      urlResolveStatus: "failed" as const,
      urlResolveError: r.error,
      readable: false,
      readerStatus: "google-news-unresolvable" as const,
      articleReadable: false,
    };
  });

  // 去重：解析出的 canonical 若与另一条已可读条目（直连/补链/先解析者）
  // 同 URL，同一篇文章只保留先出现的那条，避免列表里重复。
  const seenReadableUrls = new Set<string>();
  const deduped: NewsItem[] = [];
  for (const it of mapped) {
    const readUrl = it.canonicalUrl ?? it.originalUrl;
    if (it.readable && readUrl) {
      const k = normalizeUrl(readUrl);
      if (seenReadableUrls.has(k)) continue;
      seenReadableUrls.add(k);
    }
    deduped.push(it);
  }
  const reranked =
    deduped.length === mapped.length
      ? deduped
      : deduped.map((it, i) => ({ ...it, rank: i + 1 }));
  return { items: reranked, stats };
}
