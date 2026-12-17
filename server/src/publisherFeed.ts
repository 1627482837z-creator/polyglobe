import { and, eq, gt, inArray, lt, notExists, sql } from "drizzle-orm";
import { ArticleError, extractFeedBody, fetchArticle, summaryResult, type QualifiedSummary } from "./article";
import { domainCircuitOpen } from "./articleVerdicts";
import { db } from "./db";
import { supplementalFeed, type DirectCandidate } from "./directSources";
import { hostOf } from "./domainAliases";
import { normalizeUrl } from "./rss";
import { articleVerdicts, feedBodies, type NewsItem } from "./schema";
import { normalizeSummaryText, qualifySummary, summaryTitlesConsistent } from "./summaryGovernance";

// A headline match alone must never attach a different article's body.
export function publisherContent(
  item: NewsItem, candidate: DirectCandidate | undefined, fetchedAt: number,
): QualifiedSummary | null {
  const url = item.canonicalUrl || item.originalUrl || item.url;
  const feed = candidate?.item;
  const same = feed && normalizeUrl(feed.url) === normalizeUrl(url)
    && item.source.trim() && normalizeSummaryText(feed.source) === normalizeSummaryText(item.source)
    && item.title.trim() && feed.title.trim() && summaryTitlesConsistent(feed.title, item.title);
  const valid = (paragraphs: string[], from: NewsItem) => qualifySummary({
    paragraphs, storedTitle: from.title, storedSource: from.source,
    expectedTitle: item.title, expectedSource: item.source,
  }).qualified;
  if (same && candidate?.encodedContent) {
    const body = extractFeedBody(candidate.encodedContent, feed.title, feed.url);
    if (body && valid(body, feed)) return { paragraphs: body, summaryKind: "rss-body", fetchedAt };
  }
  const choices = same ? [feed, item] : [item];
  for (const entry of choices) {
    if (entry.summary && valid([entry.summary], entry)) {
      return { paragraphs: [entry.summary], summaryKind: entry.summaryKind ?? "rss-description", fetchedAt };
    }
  }
  return null;
}

export async function storePublisherFeeds(items: NewsItem[], candidates: DirectCandidate[], fetchedAt: number) {
  const byKey = new Map(candidates.map(c => [normalizeUrl(c.item.url), c]));
  const stored = new Map<string, string>();
  for (const it of items) {
    const key = normalizeUrl(it.canonicalUrl || it.originalUrl || it.url);
    const result = publisherContent(it, byKey.get(key), fetchedAt);
    if (!result) continue;
    // Long-form content belongs only to the exact article. Legacy summaries
    // retain their original aliases for Google News and redirect lookups.
    const keys = result.summaryKind === "rss-body" ? [key] :
      [...new Set([key, normalizeUrl(it.url), ...(it.originalUrl ? [normalizeUrl(it.originalUrl)] : [])])];
    for (const urlKey of keys) {
      const values = {
        urlKey, title: it.title, source: it.source, paragraphsJson: JSON.stringify(result.paragraphs),
        imagesJson: "[]", fetchedAt, summaryKind: result.summaryKind,
      };
      const changed = await db.insert(feedBodies).values(values).onConflictDoUpdate({
        target: feedBodies.urlKey, set: values,
        // An overlapping channel's short description must not erase the body.
        setWhere: sql`${feedBodies.fetchedAt} <= ${fetchedAt} AND
          (${feedBodies.summaryKind} IS NOT 'rss-body' OR ${result.summaryKind} = 'rss-body'
           OR ${feedBodies.title} <> ${it.title} OR ${feedBodies.source} <> ${it.source})`,
      }).returning({ key: feedBodies.urlKey });
      if (changed.length) stored.set(urlKey, result.summaryKind);
    }
  }
  // A late RSS match can recover a failed item without another HTTP request.
  // Keep the original reason, failure time, origin, expiry and verification path.
  for (const kind of new Set(stored.values())) {
    const keys = [...stored].filter(([, value]) => value === kind).map(([key]) => key);
    await db.update(articleVerdicts).set({ summaryQualified: 1, summaryKind: kind })
      .where(and(inArray(articleVerdicts.urlKey, keys), eq(articleVerdicts.verdict, "failed"),
        gt(articleVerdicts.expiresAt, Date.now())));
  }
}

/** A reader may open an older snapshot, or a story which reached the
 * publisher's feed after our refresh. Try the fixed feed list even on a
 * negative-cache hit. Do not repeat the HTML request or trust client metadata
 * when saving a match. The original failure is authoritative on a feed miss. */
export async function fetchReaderArticle(
  url: string | null, expected: { title?: string; source?: string }, opts?: { force?: boolean },
) {
  try {
    return await fetchArticle(url, expected, opts);
  } catch (failure) {
    if (!(failure instanceof ArticleError) || !url || !expected.title || !expected.source ||
        !["blocked", "js-required", "paywall", "no-content"].includes(failure.code ?? "")) throw failure;
    const item: NewsItem = { url, title: expected.title, source: expected.source, rank: 0, publishedAt: null };
    const host = hostOf(url);
    if (!host || (await domainCircuitOpen(host)).retryAfterUntil) throw failure;
    const now = Date.now();
    const candidates = await supplementalFeed([item], now + 4500).catch(() => []);
    const match = candidates.find(c => normalizeUrl(c.item.url) === normalizeUrl(url));
    const summary = publisherContent(item, match, now);
    if (!match || !summary) throw failure;
    await storePublisherFeeds([match.item], [match], now).catch(err =>
      console.warn("[reader] RSS 缓存写入失败", (err as Error).message));
    return summaryResult(
      { url, finalUrl: match.item.url, title: match.item.title, source: match.item.source },
      summary, failure.message, [...(failure.fetchAttempts ?? []), "publisher-feed"], failure.fetchOrigin,
    );
  }
}

/** Only retire old long-form entries created by this feature. Keep current
 * snapshots, active verdicts and all legacy summary records intact. */
export async function prunePublisherBodies(live: Set<string>, now: number) {
  const stale = and(eq(feedBodies.summaryKind, "rss-body"), lt(feedBodies.fetchedAt, now - 7 * 86400_000));
  const rows = await db.select({ key: feedBodies.urlKey }).from(feedBodies).where(stale);
  const keys = rows.map(r => r.key).filter(key => !live.has(key));
  for (let i = 0; i < keys.length; i += 200) {
    await db.delete(feedBodies).where(and(stale, inArray(feedBodies.urlKey, keys.slice(i, i + 200)),
      notExists(db.select({ key: articleVerdicts.urlKey }).from(articleVerdicts).where(and(
        eq(articleVerdicts.urlKey, feedBodies.urlKey), gt(articleVerdicts.expiresAt, now),
      )))));
  }
}
