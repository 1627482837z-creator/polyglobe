import { expect, test } from "bun:test";
import type { NewsItem } from "./schema";
import { readerHealth } from "./readerHealth";

function item(state: NewsItem["readerState"], extra: Partial<NewsItem> = {}): NewsItem {
  return { source: "Daily", rank: 1, title: "private headline", url: "https://example.org/private",
    publishedAt: null, readerState: state, ...extra };
}

test("空快照或未验证没有虚构的成功率", () => {
  expect(readerHealth([]).overall.fullCoverage).toBeNull();
  const report = readerHealth([{ id: "mn", items: [item("unverified"), item("unresolvable")] }]);
  expect(report.overall.fullAmongChecked).toBeNull();
  expect(report.overall.fullCoverage).toBe(0);
});

test("RSS 正文独立计数，不提高网页全文率", () => {
  const report = readerHealth([{ id: "mn", items: [
    item("summary-only", { articleFeedBody: true, articleFailureCategory: "blocked" }),
    item("summary-only", { articleFailureCategory: "network" }),
  ] }]);
  expect(report.overall).toMatchObject({ full: 0, feedBody: 1, summary: 1, checked: 2,
    fullCoverage: 0, readableCoverage: 1, fullAmongChecked: 0 });
});

test("五态守恒，摘要与全文分开，按来源、频道与失败原因统计", () => {
  const report = readerHealth([
    { id: "mn", items: [
      item("verified-failed", { articleFailureCategory: "blocked", articleHttpStatus: 403 }),
      item("summary-only", { summaryKind: "rss-content", articleFailureCategory: "blocked", articleHttpStatus: 403 }),
      item("verified-full", { articleFailureCategory: "network" }),
      item("unverified", { summaryKind: "rss-description", source: "B" }),
    ] },
    { id: "gb", items: [item("unresolvable"), item("verified-failed", { source: "B" })] },
  ]);
  expect(report.overall).toMatchObject({
    total: 6, checked: 4, full: 1, failed: 2, summary: 1, pending: 1, unresolved: 1,
    fullCoverage: 1 / 6, readableCoverage: 2 / 6, fullAmongChecked: 0.25,
    fullFailureReasons: { blocked: 2, unknown: 1 }, fullFailureHttp: { 403: 2 },
    feedCandidates: { rssDescription: 1, rssContent: 1 },
  });
  expect(report.sources[0]).toMatchObject({ source: "Daily", failed: 1, total: 4 });
  expect(report.channels[1]).toMatchObject({ channelId: "gb", total: 2, failed: 1 });
  expect(JSON.stringify(report)).not.toContain("private");
});
