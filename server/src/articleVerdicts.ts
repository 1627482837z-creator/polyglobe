/**
 * 正文抓取判定：失败回写 + 负缓存（2026-12-13 修复 B）。
 *
 * 背景：readable 只表示 URL 已解析/直连，未验证正文；AP/NYT 等 403
 * 条目此前永远标“已解析”，重复点击重复打原文站。本模块把每次正文
 * 抓取结果按归一化 URL 独立持久化（article_verdicts 表），列表下发时
 * 叠加到条目上（刷新快照覆盖条目也不丢判定），失败有效期内正文请求
 * 直接返回缓存判定，不再请求原文站。
 *
 * TTL 按错误类型分级（过期后恢复待验证，下次点击重新抓取）：
 * - 策略类（401/403 blocked、付费墙、JS 验证、404 不存在）：24h。
 *   这类是站点策略/资源状态，短时间内不会变，反复请求只会加重对方
 *   负担并可能触发更严限流；24h 后新闻也基本过时，恢复后新条目自会验证。
 * - 内容类（未提取到正文、标题不一致）：6h。提取规则/页面结构可能变，
 *   但同一篇同一天内结果大概率一致。
 * - 限流 429：1h。对方明确要求稍后重试，给足冷却。
 * - 服务器错误 5xx：1h。源站故障通常小时级恢复。
 * - 超时/网络错误：30min。瞬时抖动最常见，短缓存防连点即可。
 * - Google News 解析失败：2h。解析链偶发失败，2h 后值得再试。
 * - 已验证可读：24h。成功判定同样过期，避免把旧成功当永久承诺。
 */
import { eq, inArray, lt, max } from "drizzle-orm";
import { db } from "./db";
import { normalizeUrl } from "./rss";
import { articleVerdicts, type NewsItem } from "./schema";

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
export const VERDICT_TTL_MS: Record<ArticleFailureCategory | "ok", number> = {
  ok: 24 * HOUR,
  blocked: 24 * HOUR,
  paywall: 24 * HOUR,
  "js-required": 24 * HOUR,
  "not-found": 24 * HOUR,
  "invalid-url": 24 * HOUR,
  "no-content": 6 * HOUR,
  "title-mismatch": 6 * HOUR,
  "google-news": 2 * HOUR,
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
    await db.delete(articleVerdicts).where(lt(articleVerdicts.expiresAt, now));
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
    return row as ArticleVerdict;
  } catch (err) {
    console.warn("[verdict] 判定读取失败（不阻塞阅读）:", (err as Error).message);
    return null;
  }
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
  },
): Promise<void> {
  const now = Date.now();
  const ttl = VERDICT_TTL_MS[input.verdict === "ok" ? "ok" : (input.category ?? "http-error")];
  const unique = [...new Set(keys.filter(Boolean))];
  try {
    for (const urlKey of unique) {
      const values = {
        urlKey,
        canonicalUrl: input.canonicalUrl ?? null,
        verdict: input.verdict,
        category: input.verdict === "ok" ? null : (input.category ?? "http-error"),
        httpStatus: input.httpStatus ?? null,
        reason: input.reason ?? null,
        checkedAt: now,
        expiresAt: now + ttl,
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
 * 把判定叠加到条目（纯函数，供测试）：
 * - 已验证失败：readable/articleReadable 降为 false，带类别与 HTTP 状态，
 *   前端徽章显示失败原因，计数不计入已解析成功数。
 * - 已验证可读：readable=true 并标记 verified。
 * - 无判定/已过期：原样（待验证）。
 */
export function applyVerdictToItem(item: NewsItem, v: ArticleVerdict | null): NewsItem {
  if (!v || !verdictIsFresh(v)) return item;
  if (v.verdict === "ok") {
    return {
      ...item,
      readable: true,
      articleReadable: true,
      readerStatus: "readable",
      articleVerdict: "verified-readable",
      articleCheckedAt: new Date(v.checkedAt).toISOString(),
      articleVerdictExpiresAt: new Date(v.expiresAt).toISOString(),
    };
  }
  const category = v.category ?? "http-error";
  return {
    ...item,
    readable: false,
    articleReadable: false,
    articleVerdict: "verified-failed",
    articleFailureCategory: category,
    articleFailureLabel: FAILURE_CATEGORY_LABELS[category],
    ...(v.httpStatus ? { articleHttpStatus: v.httpStatus } : {}),
    articleCheckedAt: new Date(v.checkedAt).toISOString(),
    articleVerdictExpiresAt: new Date(v.expiresAt).toISOString(),
  };
}

/** 最新判定时间（列表版本号用：判定变更也要让前端拿到新数据）。 */
export async function latestVerdictAt(): Promise<number> {
  try {
    const rows = await db
      .select({ m: max(articleVerdicts.checkedAt) })
      .from(articleVerdicts);
    return rows[0]?.m ?? 0;
  } catch {
    return 0;
  }
}

/** 批量叠加：一次查全部条目的判定键，避免逐条查询。 */
export async function overlayVerdicts(items: NewsItem[]): Promise<NewsItem[]> {
  if (items.length === 0) return items;
  const allKeys = [...new Set(items.flatMap(verdictKeysForItem))];
  if (allKeys.length === 0) return items;
  try {
    const rows = await db
      .select()
      .from(articleVerdicts)
      .where(inArray(articleVerdicts.urlKey, allKeys));
    const byKey = new Map(
      (rows as ArticleVerdict[])
        .filter((r) => verdictIsFresh(r))
        .map((r) => [r.urlKey, r]),
    );
    if (byKey.size === 0) return items;
    return items.map((item) => {
      for (const key of verdictKeysForItem(item)) {
        const v = byKey.get(key);
        if (v) return applyVerdictToItem(item, v);
      }
      return item;
    });
  } catch (err) {
    console.warn("[verdict] 判定叠加失败（原样下发）:", (err as Error).message);
    return items;
  }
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

export async function domainCircuitOpen(host: string): Promise<{ open: boolean; failures: number; until?: number }> {
  try {
    const rows = await db.select().from(articleVerdicts)
      .where(lt(articleVerdicts.expiresAt, Date.now() + 24 * HOUR));
    return domainCircuitDecision(rows as ArticleVerdict[], host);
  } catch {
    return { open: false, failures: 0 };
  }
}
