import { CHANNEL_MAP } from "./channels";
import { sqliteDb } from "./db";
import { realUrlKey } from "./events";
import { fetchText, groupId, parseRssItems } from "./rss";
import type { CoverageLink, NewsItem } from "./schema";

const DAY = 24 * 3600_000;

type Headline = { item: NewsItem; global: boolean; observedAt?: number };
const previous = new Map<string, Headline & { until: number }>();

// A reader can leave a tab open across a refresh. Keep only the publisher
// identities and group links of recently replaced headlines, never the text.
export function rememberGroups(items: NewsItem[], global: boolean, fetchedAt: number, now = Date.now()) {
  if (fetchedAt + DAY <= now) return;
  for (const it of items) {
    if (!it.coverage?.length) continue;
    const key = realUrlKey(it);
    if (!key) continue;
    const { url, title, source, publishedAt, coverage, googleNewsUrl } = it;
    previous.delete(key);
    previous.set(key, { until: fetchedAt + DAY, global,
      item: { url, title, source, publishedAt, coverage, googleNewsUrl, canonicalUrl: key, rank: 0 } });
    if (previous.size > 512) previous.delete(previous.keys().next().value!);
  }
}

// A restart drops the in-memory groups. Use only the exact key of a recent
// server-observed headline to recover its identity. Observation time is not
// publication time and must not be used to label a suggestion as an event.
export function recentHeadline(key: string, now = Date.now()): Headline | null {
  const last = previous.get(key);
  if (last && last.until > now) return last;
  try {
    const row = sqliteDb.query(
      "SELECT url,channel_id,title,source,first_seen_at FROM reader_observation_items WHERE item_key=? AND first_seen_at BETWEEN ? AND ?",
    ).get(key, now - DAY, now) as {
      url: string; channel_id: string; title: string; source: string; first_seen_at: number;
    } | null;
    if (!row?.title || !row.source) return null;
    return { global: row.channel_id === "global", observedAt: row.first_seen_at, item: {
      rank: 0, title: row.title, source: row.source, url: row.url, canonicalUrl: key,
      publishedAt: null, googleNewsUrl: groupId(row.url) || undefined,
    } };
  } catch { return null; }
}

// The lead can change between editions. Match a member in either position
// by its complete news id and publisher, not by searching for similar words.
export function groupPeers(item: NewsItem, rows: NewsItem[]): CoverageLink[] {
  const key = groupId(item.googleNewsUrl ?? item.url);
  if (!key) return [];
  for (const row of rows) {
    if (!row.coverage?.length) continue;
    const url = groupId(row.googleNewsUrl ?? row.url);
    if (!url) continue;
    const links = [{ url, title: row.title, source: row.source }, ...row.coverage];
    if (!links.some(link => link.url === key && link.source === item.source)) continue;
    return links.filter(link => link.url !== key && link.source !== item.source).slice(0, 4);
  }
  return [];
}

let globalFeed: { until: number; rows: Promise<NewsItem[]> } | undefined;
export async function groupFor(item: NewsItem, global: boolean, current: NewsItem[]): Promise<CoverageLink[]> {
  if (item.coverage?.length) return item.coverage;
  if (!groupId(item.googleNewsUrl ?? item.url)) return [];
  const peers = groupPeers(item, current);
  if (peers.length) return peers;
  const prior = previous.get(realUrlKey(item) ?? "");
  if (prior && prior.until > Date.now()) {
    const cached = groupPeers(item, [prior.item]);
    if (cached.length) return cached;
  }
  if (!global) return [];
  // One shared refresh covers all open global readers, including old tabs.
  if (!globalFeed || globalFeed.until <= Date.now()) {
    const rows = fetchText(CHANNEL_MAP.global.feedUrl)
      .then(xml => parseRssItems(xml, { sourceId: "google-news" }))
      .catch(() => []);
    globalFeed = { until: Date.now() + 15 * 60_000, rows };
  }
  return groupPeers(item, await globalFeed.rows);
}
