import type { EventExplanation } from "./explanation";
import { cleanReaderParagraphs } from "../../server/src/readerText";

export type ReaderState =
  | "verified-full"
  | "summary-only"
  | "verified-failed"
  | "unverified"
  | "publisher-only"
  | "unresolvable";

export type NewsItem = {
  publicationId?: string;
  storyId?: string;
  previewExpiresAt?: string;
  lastSeenAt?: string;
  historical?: boolean;
  /** 稳定 id：归一化后的原文/跳转 URL */
  id?: string;
  rank: number;
  title: string;
  url: string;
  source: string;
  publishedAt: string | null;
  publishedAtKind?: "exact" | "date-only" | "seen" | "estimated" | "unknown";
  publishedAtRaw?: string | null;
  publishedAtParsed?: string | null;
  publishedAtPrecision?: "second" | "minute" | "hour" | "day" | "unknown";
  publishedAtDowngradeReason?: string | null;
  publishedAtEvidenceSource?: string | null;
  /** 真实原文 URL（直连原生 / Google News 签名解析成功后补上）；站内阅读优先用它 */
  originalUrl?: string;
  canonicalUrl?: string;
  /** 原始 Google News 跳转链接（解析成功也不覆盖） */
  googleNewsUrl?: string;
  sourceDomain?: string;
  urlResolveStatus?: "pending" | "resolved" | "failed";
  urlResolveError?: string;
  urlSource?: string;
  urlStatus?: "direct" | "google-news-unresolvable" | "resolved" | "failed" | "title-matched";
  /** 是否可在站内读到正文（直连源为 true） */
  readable?: boolean;
  /** 五态阅读状态（阶段1.3第一批唯一口径，服务端单一派生函数写入） */
  readerState?: ReaderState;
  /** 兼容字段，与 readerState 同值 */
  readerStatus?: ReaderState | "readable" | "google-news-unresolvable" | "unknown";
  articleReadable?: boolean;
  /** 正文抓取判定（修复 B）：已验证可读/已验证失败；无此字段=待验证 */
  articleVerdict?: "verified-readable" | "verified-failed";
  articleFailureCategory?: string;
  articleFeedBody?: boolean;
  articleFailureLabel?: string;
  articleHttpStatus?: number;
  articleCheckedAt?: string;
  articleVerdictExpiresAt?: string;
  summary?: string;
  summaryKind?: string;
  /** 阶段1.4 事件聚类标注：同事件不同媒体共享 eventId，条目全部保留 */
  eventId?: string;
  /** 同事件参与媒体数（去重后） */
  eventSize?: number;
  /** 同事件参与媒体名单（用户可见） */
  eventSources?: string[];
  /** 聚类依据：命中媒体对+相似度+共享词，可单独解除复核 */
  eventBasis?: string;
  /** L1 同一文章还在哪些频道出现（全站只保留一条，其余频道记此） */
  alsoIn?: string[];
  /** 链接正名（阶段1.5服务端派生）：证据等级，只标注不改判定 */
  linkKind?: "direct-unverified" | "resolved" | "title-matched" | "verified" | "unresolvable";
  /** 原文链接真实域名（verified 时为抓取最终域名实证） */
  linkDomain?: string;
  domainConsistency?: "consistent" | "alias" | "mismatch" | "unknown";
  /** 阶段2 解释层（开关 EXPLAIN_ENABLED 默认关，关时服务端不下发此字段） */
  explanation?: EventExplanation | null;
  /** 解释资格判定：insufficient 时前端显示信息不足固定文案（2.1a） */
  explainState?: "eligible" | "insufficient" | "single-source";
  /** 阶段2.2 客观信号（系统统计，与AI解释分层；开关关时不下发） */
  signals?: { key: string; label: string; value: string; methodology: string }[];
};

export type Channel = {
  id: string;
  name: string;
  en: string;
  kind: string;
  lat: number;
  lon: number;
  lang: string;
  fetchedAt: string;
  hasNew: boolean;
  /** 未读新内容键（归一化 URL），按当前列表顺序排列。 */
  newUrls: string[];
  /** 未读新内容条数。 */
  newCount: number;
  /** 频道也可在聚合服务不可用时完全由媒体订阅源提供。 */
  source: "google-news" | "gdelt" | "publisher";
  /** 来源供给受限说明（如蒙古英语源更新慢）；非故障，前端灰色明示。 */
  supplyLimited?: string;
  items: NewsItem[];
};

/**
 * 不标识文章的查询参数：去掉后同一篇文章不会因跳转/展示/追踪参数不同而被误判为新内容。
 * 与服务端 server/src/rss.ts 的 normalizeUrl 同一规则，两边输出必须一致。
 */
const TRACKING_PARAMS = new Set([
  "oc",
  "fbclid",
  "gclid",
  "gclsrc",
  "dclid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "_ga",
  "_gl",
  "yclid",
  "twclid",
  "igshid",
  "vero_id",
  "vero_conv",
  "pk_campaign",
  "pk_kwd",
]);

/** 链接归一化：统一 https、小写 host、去 www. 前缀、去末尾斜杠、去 fragment；查询参数只去掉追踪/展示参数，其余保留并排序。 */
export function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return trimmed;
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  let path = u.pathname;
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  const kept = [...u.searchParams.entries()]
    .filter(
      ([k]) =>
        !TRACKING_PARAMS.has(k.toLowerCase()) &&
        !k.toLowerCase().startsWith("utm_"),
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const params = new URLSearchParams();
  for (const [k, v] of kept) params.append(k, v);
  const qs = params.toString();
  return `https://${host}${path}${qs ? `?${qs}` : ""}`;
}

export type GlobeData =
  | {
      unchanged: false;
      version: string;
      asOf: string;
      serverTime?: number;
      hasData: boolean;
      /** R-12：是否有刷新正在进行 */
      refreshing: boolean;
      /** R-12：库里是否已有快照；false = 还没有任何数据，前端显示骨架而非 0 条 */
      pending: boolean;
      /** 断供冻结：非 null 时为最后完整快照，数据截至 snapshotAsOf。 */
      frozen?: { snapshotAsOf: string; frozenSince: string } | null;
      channels: Channel[];
    }
  | { unchanged: true; version: string; refreshing?: boolean };

/** 热点发现：关键词级聚合，突发分数 = 近期 3 小时均速 / 基线 21 小时均速。
 *  reason 与 reasonKind 由服务端按真实计数生成，前端原样展示、不自己编。 */
export type HotTopic = {
  keyword: string;
  topics: string[];
  topic: string;
  score: number;
  recentCount: number;
  baselineCount: number;
  channelCount: number;
  channelNames: string[];
  viewCount: number;
  representativeTitle: string;
  representativeUrl: string;
  channelId: string;
  /** 阶段3.3 信号明细：近期参与媒体数。 */
  sourceCount?: number;
  /** 阶段3.3 代表文章回连：direct 才可一次点击直达；null=已不在当前列表。 */
  representative?: {
    channelId: string;
    item: NewsItem;
    realUrl: string | null;
    direct: boolean;
    degradeReason: string | null;
  } | null;
  reason: string;
  reasonKind: "views" | "coverage" | "warming";
};

export async function fetchHotTopics(version:string): Promise<HotTopic[]> {
  const data = await toJson<{ topics: HotTopic[]; version:string }>(
    await fetch("/api/hot-topics"),
  );
  return data.version===version && Array.isArray(data.topics) ? data.topics : [];
}

/**
 * 浏览上报（fire-and-forget）：点开单篇新闻时记一次，同一 URL 5 分钟内
 * 重复点服务端只记一次；上报失败不阻塞阅读、不弹错。
 * 上报粒度：点单篇标题/阅读时记；只打开频道详情（openDetail）不记。
 */
export function trackView(
  item: { url: string; title: string; canonicalUrl?: string; originalUrl?: string },
  channelId: string,
): Promise<boolean> {
  // 优先真实原文地址：Google News 中转 URL 常超 500 字曾被后端丢弃（3.3-HF1）；
  // 标题截到后端上限，避免超长标题整条丢弃。
  const url = item.canonicalUrl || item.originalUrl || item.url;
  return fetch("/api/track-view", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ channelId, url, title: item.title.slice(0, 200) }),
    keepalive: true,
  })
    .then(async (res) => {
      const data = (await res.json().catch(() => null)) as { recorded?: boolean } | null;
      return data?.recorded === true;
    })
    .catch(() => false /* 上报失败不阻塞阅读 */);
}

export type IssPosition =
  | {
      available: true;
      lat: number;
      lon: number;
      altKm: number;
      velKmS: number;
      timestamp: string;
      tleAgeMs: number;
    }
  | { available: false; reason: string; tleAgeMs?: number };

export type TranslateResultItem = {
  channelId: string;
  url: string;
  key: string;
  title: string;
  translated: string;
  fromCache: boolean;
  ok: boolean;
};

async function toJson<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  }
  return data as T;
}

export async function fetchGlobeData(since?: string): Promise<GlobeData> {
  const q = since ? `?since=${encodeURIComponent(since)}` : "";
  const res = await fetch(`/api/globe-data${q}`);
  return toJson<GlobeData>(res);
}

export async function refreshNews(): Promise<{
  updated: string[];
  failed: { id: string; error: string }[];
  version: string;
  fetchedAt: string;
  /** R-02：true = 本次复用了另一路正在进行的刷新，未另起一次 */
  shared?: boolean;
}> {
  const res = await fetch("/api/refresh-news", { method: "POST" });
  return toJson(res);
}

export async function markChannelRead(channelId: string): Promise<void> {
  const res = await fetch("/api/mark-channel-read", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ channelId }),
  });
  await toJson(res);
}

export type TranslateStats = {
  /** 本小时实际尝试翻译的条数（缓存命中、同语言直达不计入分母） */
  attempted: number;
  succeeded: number;
  /** 成功率 0-1；attempted 为 0 时为 null */
  rate: number | null;
};

export async function translateTitles(
  items: { channelId: string; url: string; title: string; sourceLang?: string }[],
  targetLang: string,
): Promise<{
  results: TranslateResultItem[];
  provider: string;
  warning?: string;
  stats?: TranslateStats;
}> {
  const res = await fetch("/api/translate-titles", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ items, targetLang }),
  });
  return toJson(res);
}

/** 翻译一篇文章的正文（阅读弹窗里用户点了“翻译正文”才调，一次只翻当前这一篇）。 */
export async function translateArticle(
  url: string,
  paragraphs: string[],
  targetLang: string,
  sourceLang?: string,
  publicationId?: string,
  itemUrls?: string[],
  storyId?: string,
): Promise<{
  translated: string[];
  fromCache: boolean;
  ok: boolean;
  provider: string;
  warning?: string;
}> {
  const res = await fetch("/api/translate-article", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url, publicationId, itemUrls, storyId, targetLang, sourceLang }),
  });
  return toJson(res);
}

export type Article = {
  url: string;
  finalUrl: string;
  canonicalUrl?: string;
  title: string;
  paragraphs: string[];
  images: { src: string; alt: string }[];
  publishedAt?: string;
  source?: string;
  fetchedAt: string;
  parserVersion?: number;
  contentStatus?: string;
  summaryOnly?: boolean;
  summaryKind?: string;
  fullTextFailure?: string;
  /** 折中方案：未验证实时抓取正文，前端顶部提示可能不完整 */
  unverified?: boolean;
  /** 阅读层限长：直播/超长正文只下发前段，末尾诚实提示 */
  truncated?: boolean;
  liveBlog?: boolean;
  originalParagraphCount?: number;
  originalCharCount?: number;
};

export type RelatedReading = {
  basis: "event" | "google-news" | "recent";
  source: string;
  article: Article;
};

export async function fetchRelatedReading(url: string, signal: AbortSignal): Promise<RelatedReading | null> {
  const res = await fetch("/api/related-article?" + new URLSearchParams({ url }), { signal });
  const { related } = await toJson<{ related: RelatedReading | null }>(res);
  if (!related) return null;
  const { article } = related;
  const paragraphs = cleanReaderParagraphs(article.paragraphs, article.finalUrl);
  return paragraphs.length ? { ...related, article: { ...article, paragraphs } } : null;
}

export async function fetchArticle(
  item: {
    publicationId?:string;
    url: string;
    originalUrl?: string;
    canonicalUrl?: string;
    title: string;
    source: string;
    urlResolveError?: string;
  },
  opts?: { force?: boolean; signal?: AbortSignal },
): Promise<Article> {
  // 折中方案：已验证走 publicationId；未验证点开实时抓取（服务端只认
  // 快照内链接），正文带 unverified 标记由前端提示。
  const q = item.publicationId
    ? new URLSearchParams({id:item.publicationId})
    : new URLSearchParams({url:readUrlForItem(item) ?? item.url,
        ...(opts?.force ? {force:"1"} : {})});
  const res = await fetch(`/api/article?${q.toString()}`,{signal:opts?.signal});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(
      (data as { error?: string }).error ?? `HTTP ${res.status}`,
    ) as import("./readerContinuity").ReaderFetchError;
    err.httpStatus = res.status;
    err.hasRetryAfter = res.headers.has("retry-after");
    err.code = (data as { code?: string }).code;
    (err as Error & { category?: string }).category = (
      data as { category?: string }
    ).category;
    (err as Error & { cachedFailure?: boolean }).cachedFailure = (
      data as { cachedFailure?: boolean }
    ).cachedFailure;
    throw err;
  }
  const article = data as Article & {publicationId?:string};
  if (item.publicationId) {
    if (article.publicationId!==item.publicationId || article.contentStatus!=="SUCCESS_FULL" ||
        article.summaryOnly || !article.paragraphs?.length) throw Error("正文版本无效");
  } else if (!article.paragraphs?.length ||
      (article.contentStatus!=="SUCCESS_FULL" && article.contentStatus!=="SUCCESS_SUMMARY")) {
    throw Error("正文版本无效");
  }
  return article;
}

/**
 * 每篇文章的站内阅读 URL（统一入口，服务端与前端共用同一规则）：
 * 已验证的 canonicalUrl 优先，其次直连 originalUrl；Google News
 * 中转链接（news.google.com）永远返回 null，绝不伪装成原文。
 */
export function readUrlForItem(item: {
  url: string;
  originalUrl?: string;
  canonicalUrl?: string;
}): string | null {
  for (const candidate of [item.canonicalUrl, item.originalUrl]) {
    if (!candidate) continue;
    try {
      const u = new URL(candidate);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      if (u.hostname.toLowerCase().includes("news.google.com")) continue;
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * 五态阅读状态（阶段1.3第一批唯一口径）：优先读服务端派生的
 * readerState；旧载荷无此字段时按 articleVerdict/readable 回退派生，
 * 规则与服务端 deriveReaderState 一致。徽章与计数只用本函数，
 * 禁止再按 readable/articleVerdict 各自手写判断。
 */
export function getReaderState(item: {
  url: string;
  originalUrl?: string;
  canonicalUrl?: string;
  readable?: boolean;
  urlStatus?: string;
  readerState?: ReaderState;
  articleVerdict?: "verified-readable" | "verified-failed";
}): ReaderState {
  if (item.readerState) return item.readerState;
  if (item.articleVerdict === "verified-readable") return "verified-full";
  if (item.articleVerdict === "verified-failed") return "verified-failed";
  if (
    item.readable ||
    readUrlForItem(item) ||
    item.urlStatus === "direct" ||
    item.urlStatus === "resolved" ||
    item.urlStatus === "title-matched"
  )
    return "unverified";
  return "unresolvable";
}

export async function fetchIssPosition(): Promise<IssPosition> {
  const res = await fetch("/api/iss-position");
  const data = await res.json().catch(() => ({}));
  return data as IssPosition;
}

/** POLYGLOBE AI 精选（B2）：只读结果接口，服务端绝不在请求路径调用模型。 */
export type AiSelectionItem = {
  itemKey: string;
  channelId: string;
  /** 原文链接（canonicalUrl > originalUrl > url），AI 内容必须带原文链接 */
  url: string;
  titleZh: string;
  summaryZh: string;
  reasonZh: string;
  score: number;
  category: string;
  countries: string[];
  source: string;
  sourceTier: number;
  /** 原文依据（模型从原文逐字摘录、服务端逐字校验过的子串） */
  evidence: string;
  analyzedAt: string;
  aiGenerated: true;
};

export type AiSelectionUnavailableReason = "pending" | "busy" | "circuit_open" | "budget" | "off" | "auth" | "refused";

export type AiSelectionResponse =
  | {
      available: false;
      reason: AiSelectionUnavailableReason;
      retryAfterSec?: number;
      items: [];
      model: string;
      promptVersion: string;
      generatedAt: string | null;
    }
  | {
      available: true;
      items: AiSelectionItem[];
      model: string;
      promptVersion: string;
      generatedAt: string | null;
      degraded: boolean;
      status: { state: "ok" | "busy" | "outage" | "budget" | "off" | "auth" | "refused"; retryAfterSec?: number; route?: string };
    };

export async function fetchAiSelection(opts?: { limit?: number; signal?: AbortSignal }): Promise<AiSelectionResponse> {
  const q = new URLSearchParams();
  if (opts?.limit) q.set("limit", String(opts.limit));
  const res = await fetch(`/api/ai/selection${q.size ? `?${q.toString()}` : ""}`, { signal: opts?.signal });
  if (!res.ok) throw new Error(`AI 精选接口 HTTP ${res.status}`);
  return (await res.json()) as AiSelectionResponse;
}

/** POLYGLOBE AI 热点榜（B3）：事件聚簇 + 热度，只读结果接口，服务端不在请求路径调用模型。 */
export type AiHotSource = {
  source: string;
  url: string;
  title: string;
  publishedAt: string;
  channelId: string;
  channelName: string;
};

export type AiHotItem = {
  eventKey: string;
  rank: number;
  titleZh: string;
  /** 标题是否来自已通过校验门的 B2 AI 分析；false 表示回退到原始新闻标题 */
  titleIsAi: boolean;
  summaryZh: string;
  heat: number;
  participants: number;
  countries: string[];
  mode: "ai" | "rule";
  windowEnd: string;
  updatedAt: string;
  sources: AiHotSource[];
};

export type AiHotUnavailableReason = AiSelectionUnavailableReason;

export type AiHotResponse =
  | {
      available: false;
      reason: AiHotUnavailableReason;
      retryAfterSec?: number;
      items: [];
      mode: "rule";
      degraded: true;
      windowHours: 48;
      model: string;
      promptVersion: string;
      generatedAt: null;
    }
  | {
      available: true;
      items: AiHotItem[];
      mode: "ai" | "rule";
      degraded: boolean;
      windowHours: 48;
      model: string;
      promptVersion: string;
      generatedAt: string | null;
      status: { state: "ok" | "busy" | "outage" | "budget" | "off" | "auth" | "refused"; retryAfterSec?: number; route?: string };
    };

export async function fetchAiHot(opts?: { limit?: number; signal?: AbortSignal }): Promise<AiHotResponse> {
  const q = new URLSearchParams({ window: "48" });
  if (opts?.limit) q.set("limit", String(opts.limit));
  const res = await fetch(`/api/ai/hot?${q.toString()}`, { signal: opts?.signal });
  if (!res.ok) throw new Error(`AI 热点接口 HTTP ${res.status}`);
  return (await res.json()) as AiHotResponse;
}

/** POLYGLOBE AI 国家简报（B4）：只读 ai_briefings；无数据时诚实返回 available:false，不编造。 */
export type AiBriefingLiveStats = {
  channelId: string | null;
  newsCount: number;
  analyzedCount: number;
  selectedCount: number;
  eventsCount: number;
};

export type AiBriefingResponse =
  | {
      available: true;
      iso: string;
      asOf: string;
      briefZh: string;
      stats: Record<string, unknown>;
      liveStats: AiBriefingLiveStats;
      model: string;
      promptVersion: string;
      updatedAt: string;
      cached: true;
      stale: boolean;
      cacheTtlHours: 6;
    }
  | {
      available: false;
      iso: string;
      reason: "no_data" | "invalid_iso";
      message: string;
      liveStats: AiBriefingLiveStats;
      cacheTtlHours: 6;
    };

export async function fetchAiBriefing(iso: string, signal?: AbortSignal): Promise<AiBriefingResponse> {
  const res = await fetch(`/api/ai/briefing/${encodeURIComponent(iso)}`, { signal });
  if (!res.ok) throw new Error(`AI 国家简报接口 HTTP ${res.status}`);
  return (await res.json()) as AiBriefingResponse;
}
