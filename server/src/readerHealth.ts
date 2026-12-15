import type { NewsItem } from "./schema";

// Use the same deduplicated, verdict-overlaid articles displayed by the client.
// Counts are article states, never HTTP requests, clicks or cumulative totals.
type Snapshot = { id: string; items: NewsItem[] };
type Entry = Pick<NewsItem, "readerState" | "articleFailureCategory" | "articleHttpStatus" | "summaryKind" | "articleFeedBody">;

function stats(items: Entry[]) {
  let full = 0, summary = 0, failed = 0, pending = 0, unresolved = 0;
  let rssContent = 0, rssDescription = 0, feedBody = 0;
  const reasons = new Map<string, number>();
  const http = new Map<number, number>();
  for (const it of items) {
    if (it.summaryKind === "rss-content") rssContent++;
    if (it.summaryKind === "rss-description") rssDescription++;
    switch (it.readerState) {
      case "verified-full": full++; continue;
      case "unresolvable": unresolved++; continue;
      case "summary-only": if (it.articleFeedBody) feedBody++; else summary++; break;
      case "verified-failed": failed++; break;
      default: pending++; continue;
    }
    // Both a qualified summary and a hard failure mean the full text failed.
    const reason = it.articleFailureCategory || "unknown";
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    const code = it.articleHttpStatus;
    if (code) http.set(code, (http.get(code) ?? 0) + 1);
  }
  const total = items.length;
  const checked = full + feedBody + summary + failed;
  return {
    total, checked, full, feedBody, summary, failed, pending, unresolved,
    fullCoverage: total ? full / total : null,
    readableCoverage: total ? (full + feedBody + summary) / total : null,
    fullAmongChecked: checked ? full / checked : null,
    fullFailureReasons: Object.fromEntries(reasons),
    fullFailureHttp: Object.fromEntries(http),
    feedCandidates: { rssContent, rssDescription },
  };
}

export function readerHealth(channels: Snapshot[]) {
  const items = channels.flatMap(c => c.items);
  const bySource = new Map<string, NewsItem[]>();
  for (const it of items) {
    const source = it.source?.trim() || "未知来源";
    const group = bySource.get(source) ?? [];
    group.push(it);
    bySource.set(source, group);
  }
  return {
    scope: "current-visible-articles",
    overall: stats(items),
    channels: channels.map(c => ({ channelId: c.id, ...stats(c.items) })),
    sources: Array.from(bySource, ([source, group]) => ({ source, ...stats(group) }))
      .sort((a, b) => b.failed - a.failed || b.summary - a.summary || b.total - a.total || a.source.localeCompare(b.source)),
  };
}
