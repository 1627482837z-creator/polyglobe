import { beforeAll, expect, test } from "bun:test";
import type { ArticleResult } from "./article";
import { getFreshVerdict, recordVerdict } from "./articleVerdicts";
import { runMigrations } from "./db";
import { coverageLinks, parseRssItems } from "./rss";
import { eventCandidates, findRelatedReading, relatedReading } from "./relatedReading";
import type { CoverageLink, NewsItem } from "./schema";

beforeAll(() => runMigrations());
const google = (id: string) => "https://news.google.com/rss/articles/CBMiabcde" + id;
const lead: NewsItem = {
  rank: 1, url: google("lead") + "?oc=5", canonicalUrl: "https://first.example.org/story",
  title: "Coastal city approves regional railway station project", source: "Daily",
  publishedAt: "2026-12-16T23:00:00Z",
};
const story: CoverageLink = {
  url: google("two"), source: "Coast News", title: "Council backs regional railway station project",
};
const block = (x: CoverageLink) => '<li><a href="' + x.url + '">' + x.title + '</a> <font>' + x.source + '</font></li>';
const html = "<ol>" + block(lead) + block(story) + "</ol>";

test("Google 新闻只从同一条目的有序分组保留候选，不把标题列表当摘要", () => {
  const xml = "<item><title>" + lead.title + " - Daily</title><link>" + lead.url +
    "</link><source>Daily</source><description><![CDATA[" + html + "]]></description></item>";
  const [result] = parseRssItems(xml, { sourceId: "google-news" });
  expect(result.coverage).toEqual([story]);
  expect(result.summary).toBeUndefined();
  expect(parseRssItems(xml)[0].coverage).toBeUndefined();
  for (const other of [{ url: google("other") }, { title: "Unrelated" }, { source: "Elsewhere" }]) {
    expect(coverageLinks(html, { ...lead, ...other })).toEqual([]);
  }
});

test("拒绝外部地址、重复链接、同源、异常标签，保留最多四家", () => {
  const extra = [
    { ...story, source: "Other", url: story.url + "?oc=5" },
    { ...story, source: "Daily", url: google("third") },
    { ...story, source: "Other", url: "https://evil.example.org/a" },
    { ...story, source: "Other", url: "https://news.google.com.evil.example.org/rss/articles/CBMiabcde" },
    { ...story, source: "Other", url: "javascript:void(0)" },
  ];
  expect(coverageLinks("<ol>" + [lead, story, ...extra].map(block).join("") + "</ol>", lead)).toEqual([story]);
  const many = Array.from({ length: 6 }, (_, i) => ({ ...story, url: google("n" + i), source: "Source " + i }));
  expect(coverageLinks("<ol>" + [lead, ...many].map(block).join("") + "</ol>", lead)).toHaveLength(4);
  expect(coverageLinks(html.repeat(200), lead)).toEqual([]);
});

function fakeDeps() {
  const requests: string[] = [];
  const paths: string[] = [];
  const deps = {
    resolve: async (url: string) => {
      requests.push(url);
      const host = url.slice(-1) + ".example.org";
      return { status: "resolved" as const, canonicalUrl: "https://" + host + "/article",
        sourceDomain: host, googleNewsUrl: url, fromCache: false };
    },
    validate: async (url: string | null) => new URL(url!),
    read: async (url: string | null, expected?: { title?: string; source?: string }): Promise<ArticleResult> => {
      paths.push(url!);
      if (!url || url.includes("fail")) throw new Error("blocked");
      return {
        url, finalUrl: url, title: expected!.title!, source: expected!.source,
        contentStatus: "SUCCESS_FULL", parserVersion: 2, images: [],
        fetchedAt: new Date().toISOString(), paragraphs: ["A separate report with its own text."],
      };
    },
  };
  return { deps, requests, paths };
}

test("优先站内直接同题，未验证报道也可读，不改原文 401 及其失败时间", async () => {
  const key = lead.canonicalUrl!;
  await recordVerdict([key], { verdict: "failed", category: "blocked", httpStatus: 401 });
  const before = await getFreshVerdict(key);
  const partner = { ...lead, source: "Regional", canonicalUrl: "https://other.example.org/local",
    readerState: "unverified" as const, title: "City approves regional railway station project" };
  const matches = eventCandidates(lead, [lead, partner, { ...partner, title: "New station unrelated" },
    { ...partner, publishedAt: "2026-12-09T11:00:00Z" }, { ...partner, source: lead.source }]);
  expect(matches).toEqual([partner]);
  const { deps, requests, paths } = fakeDeps();
  const result = await findRelatedReading(lead, matches, async () => [story], deps);
  expect(result).toMatchObject({ basis: "event", source: "Regional", article: {
    title: partner.title, source: partner.source, finalUrl: partner.canonicalUrl,
  } });
  expect(requests).toHaveLength(0);
  expect(paths).toEqual([partner.canonicalUrl]);
  expect(await getFreshVerdict(key)).toEqual(before);
  expect(await relatedReading("https://missing.example.org/unknown")).toBeNull();
});

test("分组候选逐条解析并独立验题，拒绝无效中转，单次至多读取三站", async () => {
  const { deps, paths, requests } = fakeDeps();
  const result = await findRelatedReading(lead, [], async () => [
    { ...story, url: "https://invalid.example.org" }, story,
  ], deps);
  expect(requests).toEqual([story.url]);
  expect(result).toMatchObject({ basis: "google-news", source: story.source,
    article: { title: story.title, finalUrl: "https://o.example.org/article" } });
  const failed = await findRelatedReading(lead, [], async () => ["1", "2", "3", "4"].map(
    id => ({ ...story, url: google(id), source: "Site" + id })), {
    ...deps, read: async url => { paths.push(url!); throw new Error("blocked"); },
  });
  expect(failed).toBeNull();
  expect(paths.length).toBe(4);
  expect(requests.length).toBe(4);
});

test("候选摘要让位于可读正文，同站、错误和空白正文不会被采用", async () => {
  const { deps, paths } = fakeDeps();
  const result = await findRelatedReading(lead, [], async () =>
    ["1", "2", "3"].map(id => ({ ...story, url: google(id), source: "Site" + id })), {
    ...deps, read: async (url, expected) => {
      const r = await deps.read(url, expected);
      if (paths.length === 1) return { ...r, contentStatus: "SUCCESS_SUMMARY", summaryOnly: true };
      if (paths.length === 2) return { ...r, paragraphs: ["  "] };
      return r;
    },
  });
  expect(result?.source).toBe("Site3");
  expect(result?.article.contentStatus).toBe("SUCCESS_FULL");
  expect(await findRelatedReading(lead, [], async () => [story], {
    ...deps, read: async (url, expected) => ({ ...await deps.read(url, expected), finalUrl: lead.canonicalUrl! }),
  })).toBeNull();
});
