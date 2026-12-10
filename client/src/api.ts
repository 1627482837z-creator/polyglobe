export type NewsItem = {
  rank: number;
  title: string;
  url: string;
  source: string;
  publishedAt: string;
  /** 真实原文 URL（直连源条目才有）；站内阅读优先用它 */
  originalUrl?: string;
  canonicalUrl?: string;
  urlSource?: string;
  urlStatus?: "direct" | "google-news-unresolvable" | "resolved" | "failed";
  readable?: boolean;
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
  /** 未读新内容键（归一化 URL），按当前 Top 10 顺序排列。 */
  newUrls: string[];
  /** 未读新内容条数。 */
  newCount: number;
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
      hasData: boolean;
      channels: Channel[];
    }
  | { unchanged: true; version: string };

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
  | { available: false; reason: string };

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

export async function translateTitles(
  items: { channelId: string; url: string; title: string; sourceLang?: string }[],
  targetLang: string,
): Promise<{ results: TranslateResultItem[]; provider: string; warning?: string }> {
  const res = await fetch("/api/translate-titles", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ items, targetLang }),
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
};

export async function fetchArticle(
  item: { url: string; originalUrl?: string; title: string; source: string },
): Promise<Article> {
  const readUrl = item.originalUrl ?? item.url;
  const q = new URLSearchParams({
    url: readUrl,
    title: item.title,
    source: item.source,
  });
  const res = await fetch(`/api/article?${q.toString()}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(
      (data as { error?: string }).error ?? `HTTP ${res.status}`,
    ) as Error & { code?: string };
    err.code = (data as { code?: string }).code;
    throw err;
  }
  return data as Article;
}

export async function fetchIssPosition(): Promise<IssPosition> {
  const res = await fetch("/api/iss-position");
  const data = await res.json().catch(() => ({}));
  return data as IssPosition;
}
