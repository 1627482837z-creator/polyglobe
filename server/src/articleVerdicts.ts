/**
 * 正文抓取判定：失败回写 + 负缓存（2026-12-13 修复 B）。
 *
 * 背景：readable 只表示 URL 已解析/直连，未验证正文；AP/NYT 等 403
 * 条目此前永远标“已解析”，重复点击重复打原文站。本模块把每次正文
 * 抓取结果按归一化 URL 独立持久化（article_verdicts 表），列表下发时
 * 叠加到条目上（刷新快照覆盖条目也不丢判定），失败有效期内正文请求
 * 直接返回缓存判定。混合可读站点的后台 403 允许一次延迟的人工阅读复查。
 *
 * 以下为首次 TTL。连续超时、网络错误、5xx、限流按次翻倍至 8h；
 * 原站 Retry-After 指定更长等待时优先遵守（最长 30 天）。
 * - 策略类（401/403 blocked、付费墙、JS 验证、404 不存在）：24h。
 *   同一文章最近 24h 内实测成功，随后用户首次遇到 403 时仅缓存 5 分钟。
 *   再次失败即恢复 24h，原站指定的等待时间始终优先。
 * - 内容类（未提取到正文、标题不一致）：6h。提取规则/页面结构可能变，
 *   但同一篇同一天内结果大概率一致。
 * - 限流 429：1h。对方明确要求稍后重试，给足冷却。
 * - 服务器错误 5xx：1h。源站故障通常小时级恢复。
 * - 超时/网络错误：30min。瞬时抖动最常见，短缓存防连点即可。
 * - Google News 解析失败：2h。解析链偶发失败，2h 后值得再试。
 * - 已验证可读：24h。成功判定同样过期，避免把旧成功当永久承诺。
 */
import { and, eq, gt, gte, inArray, lt, max, or, sql } from "drizzle-orm";
import { db } from "./db";
import { normalizeUrl } from "./rss";
import { domainConsistency, hostOf, normalizeHost } from "./domainAliases";
import { articleVerdicts, verifyDispatchEvents, type NewsItem, type ReaderState } from "./schema";
export type { ReaderState };

export type ArticleFailureCategory =
  | "blocked"
  | "rate-limited"
  | "not-found"
  | "timeout"
  | "server-error"
  | "network"
  | "paywall"
  | "js-required"
  | "no-content"
  | "title-mismatch"
  | "google-news"
  | "invalid-url"
  | "http-error";

export const FAILURE_CATEGORY_LABELS: Record<ArticleFailureCategory, string> = {
  blocked: "原文站拒绝访问",
  "rate-limited": "原文站限流",
  "not-found": "原文不存在",
  timeout: "抓取超时",
  "server-error": "原文站服务器错误",
  network: "网络错误",
  paywall: "疑似付费墙",
  "js-required": "页面依赖 JavaScript",
  "no-content": "未提取到正文",
  "title-mismatch": "标题不一致",
  "google-news": "Google News 中转链接",
  "invalid-url": "链接无效",
  "http-error": "原文站返回错误",
};

const HOUR = 60 * 60 * 1000;
// Short-lived failures are still subject to the queue's two-hour minimum,
// including after process restarts and on the reader priority endpoint.
export const MIN_QUEUE_RETRY_MS = 2 * HOUR;
export const SHORT_TTL_CATEGORIES = new Set(["timeout","network","rate-limited","server-error","http-error"]);

export const VERDICT_TTL_MS: Record<ArticleFailureCategory | "ok", number> = {
  ok: 24 * HOUR,
  blocked: 24 * HOUR,
  paywall: 24 * HOUR,
  "js-required": 24 * HOUR,
  "not-found": 24 * HOUR,
  "invalid-url": 24 * HOUR,
  "no-content": 6 * HOUR,
  "title-mismatch": 6 * HOUR,
  "google-news": 15 * 60_000, // 解析层另行保留更长的失败缓存及 Retry-After
  "rate-limited": 1 * HOUR,
  "server-error": 1 * HOUR,
  timeout: 30 * 60 * 1000,
  network: 30 * 60 * 1000,
  "http-error": 1 * HOUR,
};

/**
 * 错误分类：HTTP 状态优先（403/404/5xx 不能一概处理），
 * 其次用既有 failureCode。纯函数供测试。
 */
export function classifyArticleFailure(
  code: string | undefined,
  httpStatus: number | undefined,
): ArticleFailureCategory {
  if (httpStatus === 402) return "paywall";
  if (httpStatus === 401 || httpStatus === 403) return "blocked";
  if (httpStatus === 429) return "rate-limited";
  if (httpStatus === 404 || httpStatus === 410) return "not-found";
  if (httpStatus === 408 || httpStatus === 504) return "timeout";
  if (httpStatus !== undefined && httpStatus >= 500) return "server-error";
  switch (code) {
    case "blocked":
    case "rate-limited":
    case "not-found":
    case "timeout":
    case "server-error":
    case "network":
    case "paywall":
    case "js-required":
    case "no-content":
    case "title-mismatch":
    case "google-news":
    case "invalid-url":
      return code;
    default:
      return "http-error";
  }
}

export type ArticleVerdict = {
  urlKey: string;
  canonicalUrl: string | null;
  verdict: "ok" | "failed";
  category: ArticleFailureCategory | null;
  httpStatus: number | null;
  reason: string | null;
  checkedAt: number;
  expiresAt: number;
  /** 全文失败但有合格摘要（非标题回声、标题/来源核对通过）时为 1/true。
   * 阶段1.3第三批起回写（0013 列）；旧判定 null=未回写，不伪造。 */
  summaryQualified?: boolean | number | null;
  /** 合格摘要来源类型（第三批留痕）；无合格摘要为 null。 */
  summaryKind?: string | null;
  /** 阶段1.3第二批判定留痕：只记录不改判定；parserVersion 不启用
   * 版本失效（旧判定仍按 TTL），缺失为 null（留痕上线前旧记录）。 */
  parserVersion?: number | null;
  extractionStrategy?: string | null;
  paragraphs?: number | null;
  chars?: number | null;
  titleScore?: number | null;
  finalDomain?: string | null;
  /** P0.2-1 真实获取路径（0016 列解析值）；旧判定 null，不伪造。 */
  fetchAttempts?: string[] | null;
  fetchAttemptsJson?: string | null;
  /** P0.2-2 判定来源：user/queue，旧判定 null 不回填不猜测。 */
  verdictOrigin?: VerdictOrigin | null;
  failureStreak?: number;
  retryAfterUntil?: number | null;
  };

/** P0.2-2 判定来源：真正发起底层抓取的一方（singleflight 后加入者不覆盖）。 */
export type VerdictOrigin = "user" | "queue";

/** 判定留痕字段（第二批）：全部可选，测不到的留 null 不编造。 */
export type VerdictTrace = {
  parserVersion?: number | null;
  extractionStrategy?: string | null;
  paragraphs?: number | null;
  chars?: number | null;
  titleScore?: number | null;
  finalDomain?: string | null;
  /** P0.2-1 真实获取路径；未提供则落库 null，不编造。 */
  fetchAttempts?: string[] | null;
  };

/** 判定是否仍在有效期内（纯函数）。 */
export function verdictIsFresh(v: { expiresAt: number }, now = Date.now()): boolean {
  return now < v.expiresAt;
}

let lastPruneAt = 0;
/** 清理过期判定，避免表无限增长；每小时至多跑一次，失败不阻塞。 */
async function pruneExpired(now = Date.now()): Promise<void> {
  if (now - lastPruneAt < HOUR) return;
  lastPruneAt = now;
  try {
    // Keep expired rows for backoff & the queue's 2h minimum after restarts.
    // All public reads still require a fresh verdict.
    await db.delete(articleVerdicts).where(lt(articleVerdicts.expiresAt, now - 24 * HOUR));
  } catch (err) {
    console.warn("[verdict] 过期判定清理失败（不阻塞）:", (err as Error).message);
  }
}

/** 读一条仍有效的判定；过期返回 null（恢复待验证）。 */
export async function getFreshVerdict(urlKey: string): Promise<ArticleVerdict | null> {
  try {
    const rows = await db
      .select()
      .from(articleVerdicts)
      .where(eq(articleVerdicts.urlKey, urlKey));
    const row = rows[0];
    if (!row || !verdictIsFresh(row)) return null;
    const v = row as ArticleVerdict;
    // P0.2-1：解析留痕 JSON，损坏/缺失一律 null，不编造路径
    try {
      const parsed = v.fetchAttemptsJson ? JSON.parse(v.fetchAttemptsJson) : null;
      v.fetchAttempts =
        Array.isArray(parsed) && parsed.every((x) => typeof x === "string")
          ? parsed
          : null;
    } catch {
      v.fetchAttempts = null;
    }
    return v;
  } catch (err) {
    console.warn("[verdict] 判定读取失败（不阻塞阅读）:", (err as Error).message);
    return null;
  }
}

const transient = new Set<ArticleFailureCategory>(["timeout", "network", "server-error", "rate-limited"]);

/** A queue worker can see an intermittent 403 even when other articles from
 * this host work. Only the first reader after a cooldown can recheck it.
 * A new failure has origin=user, so further clicks keep the normal 24h TTL.
 * The caller still checks the domain circuit and coalesces concurrent reads. */
export async function canRecheckQueuedBlock(
  verdict: ArticleVerdict, host: string, now = Date.now(),
): Promise<boolean> {
  if (verdict.verdictOrigin !== "queue" || verdict.category !== "blocked" ||
      verdict.httpStatus !== 403 || now - verdict.checkedAt < 60_000 ||
      (verdict.retryAfterUntil ?? 0) > now) return false;
  const domain = normalizeHost(host);
  if (!domain || domain !== hostOf(verdict.canonicalUrl ?? verdict.urlKey)) return false;
  try {
    const rows = await db.select({ key: articleVerdicts.urlKey })
      .from(articleVerdicts).where(and(
        eq(articleVerdicts.verdict, "ok"), eq(articleVerdicts.finalDomain, domain),
        gt(articleVerdicts.expiresAt, now), gte(articleVerdicts.checkedAt, now - 24 * HOUR),
      )).limit(1);
    return rows.length > 0;
  } catch { return false; }
}

export function retryPolicy(
  category: ArticleFailureCategory | "ok",
  previous: Pick<ArticleVerdict, "verdict" | "category" | "checkedAt" | "failureStreak"> | undefined,
  now: number, retryAfterMs = 0, userHttpStatus?: number,
) {
  const adaptive = category !== "ok" && transient.has(category);
  const repeat = adaptive && previous?.verdict === "failed" && previous.category === category
    && now - previous.checkedAt < 24 * HOUR;
  const failureStreak = !adaptive ? 0 : repeat ? Math.min(5, (previous.failureStreak || 1) + 1) : 1;
  const intermittent = category === "blocked" && userHttpStatus === 403 &&
    previous?.verdict === "ok" && previous.checkedAt <= now && now - previous.checkedAt < 24 * HOUR;
  const base = intermittent ? 5 * 60_000 : VERDICT_TTL_MS[category];
  const delay = adaptive ? Math.min(8 * HOUR, base * 2 ** (failureStreak - 1)) : base;
  const retryAfterUntil = (adaptive || category === "blocked" || category === "paywall") && retryAfterMs > 0 && Number.isFinite(retryAfterMs)
    ? now + Math.min(30 * 24 * HOUR, retryAfterMs) : null;
  return { failureStreak, retryAfterUntil, expiresAt: Math.max(now + delay, retryAfterUntil ?? 0) };
}

/**
 * 记录判定。keys 可多个（请求 URL 与 canonical 都记，列表条目用哪个
 * 字段都能叠加上）。成功覆盖旧失败、失败覆盖旧成功，以最新实测为准。
 */
export async function recordVerdict(
  keys: string[],
  input: {
    verdict: "ok" | "failed";
    category?: ArticleFailureCategory;
    httpStatus?: number;
    reason?: string;
    canonicalUrl?: string;
    trace?: VerdictTrace;
    /** 第三批：全文失败但有合格摘要时回写，派生 summary-only */
    summaryQualified?: boolean;
    summaryKind?: string | null;
    /** P0.2-2 判定来源；未提供落 null，不猜测。 */
    origin?: VerdictOrigin;
    retryAfterMs?: number;
  },
): Promise<void> {
  const now = Date.now();
  const category = input.verdict === "ok" ? "ok" : (input.category ?? "http-error");
  const unique = [...new Set(keys.filter(Boolean))];
  try {
    const userStatus = input.origin === "user" ? input.httpStatus : undefined;
    const prior = category !== "ok" && (transient.has(category) || (category === "blocked" && userStatus === 403))
      ? [...(await getVerdictsByKeys(unique)).values()].sort((a, b) => b.checkedAt - a.checkedAt)[0]
      : undefined;
    const timing = retryPolicy(category, prior, now, input.retryAfterMs, userStatus);
    for (const urlKey of unique) {
      const values = {
        urlKey,
        canonicalUrl: input.canonicalUrl ?? null,
        verdict: input.verdict,
        category: input.verdict === "ok" ? null : (input.category ?? "http-error"),
        httpStatus: input.httpStatus ?? null,
        reason: input.reason ?? null,
        checkedAt: now,
        ...timing,
        parserVersion: input.trace?.parserVersion ?? null,
        extractionStrategy: input.trace?.extractionStrategy ?? null,
        paragraphs: input.trace?.paragraphs ?? null,
        chars: input.trace?.chars ?? null,
        titleScore: input.trace?.titleScore ?? null,
        finalDomain: input.trace?.finalDomain ?? null,
        summaryQualified:
          input.verdict === "failed" && input.summaryQualified ? 1 : null,
        summaryKind:
          input.verdict === "failed" && input.summaryQualified
            ? (input.summaryKind ?? null)
            : null,
        fetchAttemptsJson: input.trace?.fetchAttempts
          ? JSON.stringify(input.trace.fetchAttempts)
          : null,
        verdictOrigin: input.origin ?? null,
              };
      await db
        .insert(articleVerdicts)
        .values(values)
        .onConflictDoUpdate({ target: articleVerdicts.urlKey, set: values });
    }
    void pruneExpired(now);
  } catch (err) {
    console.warn("[verdict] 判定写入失败（不阻塞阅读）:", (err as Error).message);
  }
}

/** 条目可能被判定命中的键：canonical / original / url 归一化。 */
export function verdictKeysForItem(item: NewsItem): string[] {
  const keys: string[] = [];
  for (const u of [item.canonicalUrl, item.originalUrl, item.url]) {
    if (!u) continue;
    try {
      keys.push(normalizeUrl(u));
    } catch {
      /* 无效 URL 不参与判定 */
    }
  }
  return [...new Set(keys)];
}

/**
 * 单一派生函数（阶段1.3第一批）：五态阅读状态的唯一真相。
 * 只修正系统如何表达判断，不改变判定合格标准（阈值冻结）。
 * - 有效判定 ok -> verified-full
 * - 有效判定 failed 且有合格摘要 -> summary-only（永不计全文）
 * - 有效判定 failed 且无合格摘要 -> verified-failed
 * - 无判定/判定过期 + 已取得真实原文地址 -> unverified
 * - 无判定/判定过期 + 无真实地址 -> unresolvable
 * 五态互斥，每条恰落一态，计数和恒等于总数。
 */
export function deriveReaderState(
  item: Pick<NewsItem, "readable" | "canonicalUrl" | "originalUrl" | "urlStatus">,
  v: ArticleVerdict | null,
  now = Date.now(),
): ReaderState {
  if (v && verdictIsFresh(v, now)) {
    if (v.verdict === "ok") return "verified-full";
    return v.summaryQualified ? "summary-only" : "verified-failed";
  }
  const hasRealUrl = Boolean(
    item.readable ||
      item.canonicalUrl ||
      item.originalUrl ||
      item.urlStatus === "direct" ||
      item.urlStatus === "resolved" ||
      item.urlStatus === "title-matched",
  );
  return hasRealUrl ? "unverified" : "unresolvable";
}

/**
 * 把判定叠加到条目（纯函数，供测试）：readerState/readerStatus 一律由
 * deriveReaderState 派生写入（含无判定条目），禁止多处手写状态；
 * readable/articleReadable 同为派生输出（有真实地址且未判定失败，
 * 不代表正文已验证）。失败分支此前漏写 readerStatus（阶段1.3问题1），
 * 现由派生统一覆盖，矛盾归零。
 */
/**
 * 链接正名派生（阶段1.5，纯函数）：linkKind/linkDomain/domainConsistency
 * 与五态同批在下发时单一派生，只标注链接证据等级与域名对照，
 * 不改变任何判定标准（观察期冻结，别名命中不放宽匹配）。
 * - verified 仅当新鲜判定 ok 且留痕有 finalDomain 实证；
 * - linkDomain 优先 finalDomain（抓取实证），否则 canonical/original 主机名；
 * - domainConsistency 对照 sourceDomain（声称）与 linkDomain（真实），
 *   已登记同机构别名判 alias，未登记对不上如实 mismatch。
 */
export function deriveLinkInfo(
  item: Pick<NewsItem, "canonicalUrl" | "originalUrl" | "urlStatus" | "sourceDomain">,
  v: ArticleVerdict | null,
  now = Date.now(),
): Pick<NewsItem, "linkKind" | "linkDomain" | "domainConsistency"> {
  const articleHost = hostOf(item.canonicalUrl) ?? hostOf(item.originalUrl);
  const verified =
    v && verdictIsFresh(v, now) && v.verdict === "ok" && v.finalDomain
      ? normalizeHost(v.finalDomain)
      : null;
  const linkDomain = verified ?? articleHost;
  const linkKind: NewsItem["linkKind"] = verified
    ? "verified"
    : item.urlStatus === "resolved"
      ? "resolved"
      : item.urlStatus === "title-matched"
        ? "title-matched"
        : articleHost
          ? "direct-unverified"
          : "unresolvable";
  return {
    linkKind,
    ...(linkDomain ? { linkDomain } : {}),
    domainConsistency: domainConsistency(item.sourceDomain, linkDomain),
  };
}

export function applyVerdictToItem(item: NewsItem, v: ArticleVerdict | null): NewsItem {
  const state = deriveReaderState(item, v);
  const base: NewsItem = {
    ...item,
    ...deriveLinkInfo(item, v),
    readerState: state,
    readerStatus: state,
    readable: state === "verified-full" || state === "unverified",
    articleReadable: state === "verified-full" || state === "unverified",
  };
  // Snapshot fields describe an older read. Only the current verdict may supply them.
  delete base.articleVerdict;
  delete base.articleFailureCategory;
  delete base.articleFeedBody;
  delete base.articleFailureLabel;
  delete base.articleHttpStatus;
  delete base.articleCheckedAt;
  delete base.articleVerdictExpiresAt;
  if (!v || !verdictIsFresh(v)) return base;
  if (v.verdict === "ok") {
    return {
      ...base,
      articleVerdict: "verified-readable",
      articleCheckedAt: new Date(v.checkedAt).toISOString(),
      articleVerdictExpiresAt: new Date(v.expiresAt).toISOString(),
    };
  }
  const category = v.category ?? "http-error";
  return {
    ...base,
    articleVerdict: "verified-failed",
    ...(state === "summary-only" && v.summaryKind === "rss-body" ? {articleFeedBody: true} : {}),
    articleFailureCategory: category,
    articleFailureLabel: FAILURE_CATEGORY_LABELS[category],
    ...(v.httpStatus ? { articleHttpStatus: v.httpStatus } : {}),
    articleCheckedAt: new Date(v.checkedAt).toISOString(),
    articleVerdictExpiresAt: new Date(v.expiresAt).toISOString(),
  };
}

/** Expiry and late RSS qualification change badges without changing checkedAt. */
export async function verdictRevision(now = Date.now()) {
  try {
    const [row] = await db
      .select({
        latest: max(articleVerdicts.checkedAt),
        active: sql<number>`count(*) filter (where ${articleVerdicts.expiresAt} > ${now})`,
        full: sql<number>`count(*) filter (where ${articleVerdicts.expiresAt} > ${now} and ${articleVerdicts.verdict} = 'ok')`,
        summaries: sql<number>`count(*) filter (where ${articleVerdicts.expiresAt} > ${now} and ${articleVerdicts.summaryQualified} = 1)`,
        feedBodies: sql<number>`count(*) filter (where ${articleVerdicts.expiresAt} > ${now} and ${articleVerdicts.summaryKind} = 'rss-body')`,
      })
      .from(articleVerdicts);
    return { ...row, latest: row.latest ?? 0 };
  } catch {
    return { latest: 0, active: 0, full: 0, summaries: 0, feedBodies: 0 };
  }
}

/** 批量叠加：一次查全部条目的判定键，避免逐条查询。
 * 无论有无判定，每条都经 applyVerdictToItem 派生五态后下发，
 * 保证 readerState 覆盖率 100%、五态和=总数。 */
export async function overlayVerdicts(items: NewsItem[]): Promise<NewsItem[]> {
  if (items.length === 0) return items;
  const allKeys = [...new Set(items.flatMap(verdictKeysForItem))];
  let byKey = new Map<string, ArticleVerdict>();
  if (allKeys.length > 0) {
    try {
      const rows = await db
        .select()
        .from(articleVerdicts)
        .where(inArray(articleVerdicts.urlKey, allKeys));
      byKey = new Map(
        (rows as ArticleVerdict[])
          .filter((r) => verdictIsFresh(r))
          .map((r) => [r.urlKey, r]),
      );
    } catch (err) {
      console.warn("[verdict] 判定叠加失败（按无判定派生下发）:", (err as Error).message);
    }
  }
  return items.map((item) => {
    for (const key of verdictKeysForItem(item)) {
      const v = byKey.get(key);
      if (v) return applyVerdictToItem(item, v);
    }
    return applyVerdictToItem(item, null);
  });
}

/** 域名熔断（阶段3）：同域名近30分钟≥3次策略/超时/服务器失败，
 * 熔断10分钟（自最近一次失败起），期间新URL不再打原文站；
 * 复用B判定数据，不另建状态。force重试可绕过。 */
export function domainCircuitDecision(
  verdicts: Pick<ArticleVerdict, "canonicalUrl" | "verdict" | "category" | "checkedAt">[],
  host: string,
  now = Date.now(),
): { open: boolean; failures: number; until?: number } {
  const recent = verdicts.filter((v) => {
    if (v.verdict !== "failed" || now - v.checkedAt > 30 * 60 * 1000) return false;
    if (!["blocked", "timeout", "server-error", "rate-limited"].includes(v.category ?? "")) return false;
    try { return new URL(v.canonicalUrl ?? "").hostname.toLowerCase().replace(/^www\./, "") === host.replace(/^www\./, ""); }
    catch { return false; }
  });
  if (recent.length < 3) return { open: false, failures: recent.length };
  const latest = Math.max(...recent.map((v) => v.checkedAt));
  const until = latest + 10 * 60 * 1000;
  return { open: now < until, failures: recent.length, until };
}

export async function domainCircuitOpen(host: string): Promise<{
  open: boolean; failures: number; until?: number; retryAfterUntil?: number;
}> {
  try {
    const now = Date.now();
    const rows = await db.select({
      urlKey: articleVerdicts.urlKey, canonicalUrl: articleVerdicts.canonicalUrl,
      checkedAt: articleVerdicts.checkedAt, category: articleVerdicts.category,
      verdict: articleVerdicts.verdict, retryAfterUntil: articleVerdicts.retryAfterUntil,
    }).from(articleVerdicts).where(and(eq(articleVerdicts.verdict, "failed"), or(
      gte(articleVerdicts.checkedAt, now - 30 * 60_000), gt(articleVerdicts.retryAfterUntil, now),
    )));
    // HTTP failures often have no canonical URL. Count a redirect and its
    // canonical alias only once, and never attach an origin's wait to Google.
    const distinct = new Map<string, ArticleVerdict>();
    let retryAfterUntil = 0;
    const target = normalizeHost(host);
    for (const row of rows as ArticleVerdict[]) {
      const real = row.canonicalUrl || row.urlKey;
      if (!target || hostOf(real) !== target) continue;
      distinct.set(normalizeUrl(real), { ...row, canonicalUrl: real });
      retryAfterUntil = Math.max(retryAfterUntil, row.retryAfterUntil ?? 0);
    }
    const decision = domainCircuitDecision([...distinct.values()], host, now);
    return retryAfterUntil > now ? { ...decision, open: true, retryAfterUntil, until: retryAfterUntil } : decision;
  } catch {
    return { open: false, failures: 0 };
  }
}

/** 第三批：负缓存命中且合格摘要存在时，只补写摘要状态列，
 * 不刷新 checkedAt/TTL、不改变原失败判定。 */
export async function updateVerdictSummary(
  keys: string[],
  summaryKind: string | null,
): Promise<void> {
  try {
    for (const urlKey of [...new Set(keys.filter(Boolean))]) {
      await db
        .update(articleVerdicts)
        .set({ summaryQualified: 1, summaryKind })
        // P0.2-1：只补写失败行；并发 force 已把判定改 ok 时不得污染，
        // 且不触碰 fetch_attempts_json，原始路径不被缓存命中覆盖。
        .where(
          and(
            eq(articleVerdicts.urlKey, urlKey),
            eq(articleVerdicts.verdict, "failed"),
          ),
        );
    }
  } catch (err) {
    console.warn("[verdict] 摘要状态回写失败（不阻塞阅读）:", (err as Error).message);
  }
}

/** P0.2-2：批量读判定行（含已过期，队列最小重验间隔判断用）。 */
export async function getVerdictsByKeys(
  keys: string[],
): Promise<Map<string, ArticleVerdict>> {
  const out = new Map<string, ArticleVerdict>();
  if (keys.length === 0) return out;
  try {
    const rows = await db.select().from(articleVerdicts)
      .where(inArray(articleVerdicts.urlKey, [...new Set(keys)]));
    for (const r of rows as ArticleVerdict[]) out.set(r.urlKey, r);
  } catch (err) {
    console.warn("[verdict] 批量判定读取失败:", (err as Error).message);
  }
  return out;
}

/** P0.2-2 降权信号：近 30 分钟各域名判定失败/总数（只降权不跳过）。 */
export async function recentDomainVerdictStats(
  now = Date.now(),
): Promise<Map<string, { failed: number; total: number }>> {
  const out = new Map<string, { failed: number; total: number }>();
  try {
    const rows = await db.select().from(articleVerdicts)
      .where(gte(articleVerdicts.checkedAt, now - 30 * 60 * 1000));
    for (const r of rows as ArticleVerdict[]) {
      const host = hostOf(r.canonicalUrl) ?? hostOf(r.urlKey);
      if (!host) continue;
      const e = out.get(host) ?? { failed: 0, total: 0 };
      e.total++;
      if (r.verdict === "failed") e.failed++;
      out.set(host, e);
    }
  } catch (err) {
    console.warn("[verdict] 域名统计读取失败:", (err as Error).message);
  }
  return out;
}

/** P0.2-2 持久化派发事件：队列真实派发命中 primary/alternate 时落一条。 */
export async function recordDispatchEvent(
  dispatchedAt: number,
  taskKey: string,
): Promise<void> {
  try {
    await db.insert(verifyDispatchEvents).values({ dispatchedAt, taskKey });
    // 24h 滚动清理，避免表无限增长
    await db.delete(verifyDispatchEvents)
      .where(lt(verifyDispatchEvents.dispatchedAt, dispatchedAt - 24 * HOUR));
  } catch (err) {
    console.warn("[verify-queue] 派发事件落库失败:", (err as Error).message);
  }
}

/** P0.2-2：读窗口内派发事件时间戳，重启重建滚动预算。 */
export async function loadDispatchEvents(now = Date.now()): Promise<number[]> {
  try {
    const rows = await db.select().from(verifyDispatchEvents)
      .where(gte(verifyDispatchEvents.dispatchedAt, now - 24 * HOUR));
    return rows.map((r) => r.dispatchedAt).sort((a, b) => a - b);
  } catch (err) {
    console.warn("[verify-queue] 派发事件读取失败:", (err as Error).message);
    return [];
  }
}
