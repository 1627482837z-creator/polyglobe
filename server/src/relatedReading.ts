import { type ArticleResult, fetchArticle } from "./article";
import { getFreshVerdict, overlayVerdicts } from "./articleVerdicts";
import { CHANNEL_MAP } from "./channels";
import { db } from "./db";
import { hostOf } from "./domainAliases";
import { eventEdge, realUrlKey } from "./events";
import { resolveGoogleNewsUrl } from "./googleNews";
import { cleanReaderParagraphs } from "./readerText";
import { fetchText, normalizeUrl, parseRssItems } from "./rss";
import { channelSnapshots, type CoverageLink, type NewsItem } from "./schema";
import { validateUrlForFetch } from "./ssrf";

/** This result has its own title, source, URL and fetch verdict. It must
 * never be saved or counted as a successful read of the requested article. */
export type RelatedReading = {
  basis: "event" | "google-news";
  source: string;
  article: ArticleResult;
};

// Before the first scheduled refresh after an upgrade, an old snapshot
// lacks coverage metadata. Only re-read the existing global feed once,
// and match by exact Google News id, never by a loose title search.
let legacyFeed: { until: number; rows: Promise<NewsItem[]> } | undefined;
async function groupFor(item: NewsItem, global: boolean): Promise<CoverageLink[]> {
  if (item.coverage) return item.coverage;
  if (!global || !item.googleNewsUrl) return [];
  if (!legacyFeed || legacyFeed.until <= Date.now()) {
    const rows = fetchText(CHANNEL_MAP.global.feedUrl)
      .then(xml => parseRssItems(xml, { sourceId: "google-news" }))
      .catch(() => []);
    legacyFeed = { until: Date.now() + 15 * 60_000, rows };
  }
  const key = normalizeUrl(item.googleNewsUrl);
  return (await legacyFeed.rows).find(x => normalizeUrl(x.url) === key)?.coverage ?? [];
}

const rank = (it: NewsItem) => it.readerState === "verified-full" ? 0 :
  it.readerState === "unverified" ? 1 : 2;

/** Only server-owned snapshot data can nominate a target. A shared, direct
 * event edge wins over a looser news group. Don't follow transitive matches. */
export function eventCandidates(item: NewsItem, items: NewsItem[]): NewsItem[] {
  const key = realUrlKey(item);
  const host = hostOf(key);
  return items.filter(other => {
    const url = realUrlKey(other);
    return url && url !== key && hostOf(url) !== host && other.source && eventEdge(item, other);
  });
}

type ReadingDeps = {
  resolve: typeof resolveGoogleNewsUrl;
  validate: typeof validateUrlForFetch;
  read: typeof fetchArticle;
};
const defaults: ReadingDeps = { resolve: resolveGoogleNewsUrl, validate: validateUrlForFetch, read: fetchArticle };

export async function findRelatedReading(
  item: NewsItem, local: NewsItem[], group: () => Promise<CoverageLink[]>,
  deps: ReadingDeps = defaults,
): Promise<RelatedReading | null> {
  const originalHost = hostOf(realUrlKey(item));
  const seen = new Set([originalHost]);
  const deadline = Date.now() + 12_000;
  let remaining = 3;
  let backup: RelatedReading | null = null;
  const tryStory = async (link: CoverageLink, basis: RelatedReading["basis"]) => {
    const host = hostOf(link.url);
    if (remaining <= 0 || Date.now() >= deadline || !host || seen.has(host) ||
        !link.title || !link.source || link.source.toLowerCase() === item.source.toLowerCase()) return;
    seen.add(host);
    remaining--;
    try {
      const u = await deps.validate(link.url);
      if (u.username || u.password || Date.now() >= deadline) return;
      const article = await deps.read(u.href, { title: link.title, source: link.source });
      const paragraphs = cleanReaderParagraphs(article.paragraphs, article.finalUrl);
      if (!paragraphs.length || hostOf(article.finalUrl) === originalHost) return;
      const result = { basis, source: link.source, article: { ...article, paragraphs } };
      if (!article.summaryOnly && article.contentStatus === "SUCCESS_FULL") return result;
      if (article.summaryOnly && article.contentStatus === "SUCCESS_SUMMARY") backup ??= result;
    } catch { /* An inaccessible related story cannot change the original error. */ }
  };
  for (const other of [...local].sort((a, b) => rank(a) - rank(b))) {
    if (other.readerState === "verified-failed" || other.readerState === "unresolvable") continue;
    const url = other.canonicalUrl ?? other.originalUrl;
    if (!url) continue;
    const result = await tryStory({ url, source: other.source, title: other.title }, "event");
    if (result) return result;
    if (!remaining || Date.now() >= deadline) return backup;
  }
  for (const link of (await group()).slice(0, 4)) {
    if (!remaining || Date.now() >= deadline) break;
    if (!/^https:\/\/news\.google\.com\/rss\/articles\/[\w-]{8,2048}$/.test(link.url)) continue;
    const target = await deps.resolve(link.url, { deadlineMs: deadline, timeoutMs: 3500, maxAttempts: 1 });
    if (target.status !== "resolved") continue;
    const result = await tryStory({ ...link, url: target.canonicalUrl }, "google-news");
    if (result) return result;
  }
  return backup;
}

const inFlight = new Map<string, Promise<RelatedReading | null>>();
const recent = new Map<string, { until: number; result: RelatedReading | null }>();

async function readForSnapshot(key: string) {
  const rows = await db.select({ id: channelSnapshots.channelId, json: channelSnapshots.itemsJson })
    .from(channelSnapshots);
  const items: NewsItem[] = [];
  let original: NewsItem | undefined;
  let global = false;
  for (const row of rows) {
    let list: NewsItem[];
    try { list = JSON.parse(row.json); } catch { continue; }
    if (!Array.isArray(list)) continue;
    for (const it of list) {
      items.push(it);
      if (realUrlKey(it) === key && (!original || row.id === "global")) {
        original = it;
        global = row.id === "global";
      }
    }
  }
  if (!original) return null;
  const item = original;
  const candidates = await overlayVerdicts(eventCandidates(item, items));
  return findRelatedReading(item, candidates, () => groupFor(item, global));
}

/** User action only. Two concurrent fallback reads at most, with repeat
 * clicks joining the same request. The queue never fans out to other sites. */
export async function relatedReading(url: string | null): Promise<RelatedReading | null> {
  if (!url || url.length > 4096) return null;
  const key = normalizeUrl(url);
  const verdict = await getFreshVerdict(key);
  if (verdict?.verdict !== "failed") return null;
  const cached = recent.get(key);
  if (cached && cached.until > Date.now()) return cached.result;
  const pending = inFlight.get(key);
  if (pending) return pending;
  if (inFlight.size >= 2) return null;
  const request = readForSnapshot(key);
  inFlight.set(key, request);
  try {
    const result = await request;
    if (recent.size >= 48) recent.delete(recent.keys().next().value!);
    recent.set(key, { result, until: Date.now() + (result ? 10 : 3) * 60_000 });
    return result;
  } finally {
    inFlight.delete(key);
  }
}
