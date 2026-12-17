import { beforeAll, expect, test } from "bun:test";
import type { ArticleResult } from "./article";
import { getFreshVerdict, recordVerdict } from "./articleVerdicts";
import { runMigrations, sqliteDb } from "./db";
import { groupFor, groupPeers, preferReadable, recentHeadline, rememberGroups } from "./readerCoverage";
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

test("新闻轮换后原头条成为组内第二条，仍按完整 ID 与媒体找回同组报道", async () => {
  const third = { ...story, source: "Regional", url: google("three") };
  const newLead = { ...lead, ...story, coverage: [{ ...lead, url: google("lead") }, third] };
  expect(groupPeers(lead, [newLead])).toEqual([story, third]);
  expect(await groupFor({ ...lead, coverage: [] }, true, [newLead])).toEqual([story, third]);
  expect(groupPeers({ ...lead, source: "Someone Else" }, [newLead])).toEqual([]);
  expect(groupPeers({ ...lead, url: google("lead2") }, [newLead])).toEqual([]);
  expect(groupPeers({ ...lead, url: "https://example.net/rss/articles/CBMiabcdelead" }, [newLead])).toEqual([]);
  expect(groupPeers(lead, [{ ...newLead, url: "http://localhost/" }])).toEqual([]);
});

test("三次读取预算优先留给同组内已验证的报道，过期判定和未知来源保持原有顺序", async () => {
  const links = ["x", "y", "z", "w"].map(id => ({ ...story, source: "News " + id, url: google("known" + id) }));
  const now = Date.now();
  for (const i of [0, 3]) {
    const url = "https://source" + i + ".example.org/article";
    sqliteDb.query("INSERT INTO url_resolutions (url_key,canonical_url,status,resolved_at,google_news_url) VALUES (?,?,?,?,?)")
      .run(links[i].url, url, "resolved", now, links[i].url + "?oc=5");
    await recordVerdict([url], i === 0 ? { verdict: "failed", category: "blocked" } : { verdict: "ok" });
  }
  const candidates = await groupFor({ ...lead, coverage: links }, true, []);
  expect(candidates).toEqual([links[3], links[1], links[2], links[0]]);
  expect(await preferReadable([...links, { ...links[2], title: "Earlier title" }], now + 25 * 3600_000)).toEqual(links);
  const { requests, deps } = fakeDeps();
  const report = await findRelatedReading(lead, [], async () => candidates, deps);
  expect(requests).toEqual([links[3].url]);
  expect(report?.source).toBe(links[3].source);
});

test("旧标签页只保留最近一天的分组线索，不存正文或摘要", () => {
  const now = Date.now(), key = "https://retired.example.org/article";
  rememberGroups([{ ...lead, canonicalUrl: key, summary: "no", coverage: [story] }], true, now);
  const result = recentHeadline(key, now + 500);
  expect(result?.item.coverage).toEqual([story]);
  expect(result?.item.summary).toBeUndefined();
  expect(result?.item.publishedAt).toEqual(lead.publishedAt);
  expect(recentHeadline(key, now + 86400_000)).toBeNull();
});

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

test("重启后仅凭近期快照身份找回已验证的相关报道，不伪造发布时间或同题标记", async () => {
  const key = "https://observed.example.org/earlier";
  const now = Date.now();
  sqliteDb.query("INSERT INTO reader_observation_items (item_key,url,channel_id,title,source,current_state,first_seen_at,last_seen_at,last_change_at,change_reason) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(key, lead.url, "global", lead.title, lead.source, "verified-failed", now, now, now, "observed");
  const old = recentHeadline(key, now)!;
  expect(old.item.publishedAt).toBeNull();
  expect(old.item.googleNewsUrl).toBe(google("lead"));
  expect(recentHeadline(key, now + 86400_001)).toBeNull();
  expect(recentHeadline(key + "-different", now)).toBeNull();
  const other = { ...lead, source: "Independent", canonicalUrl: "https://independent.example.org/report",
    publishedAt: new Date(now).toISOString(), readerState: "verified-full" as const };
  expect(eventCandidates(old.item, [other])).toEqual([]);
  expect(eventCandidates(old.item, [other, { ...other, publishedAt: null },
    { ...other, publishedAt: new Date(now - 26 * 3600_000).toISOString() }], old.observedAt)).toEqual([other]);
  const { deps, paths } = fakeDeps();
  const result = await findRelatedReading(old.item, [{ ...other, readerState: "unverified" }], async () => [], deps, "recent");
  expect(result).toBeNull();
  expect(paths).toHaveLength(0);
  expect((await findRelatedReading(old.item, [other], async () => [], deps, "recent"))?.basis).toBe("recent");
});

test("一个同组地址解析异常后继续检查其余候选", async () => {
  const { deps, paths } = fakeDeps();
  const news = await findRelatedReading(lead, [], async () => [{ ...story, url: google("bad") }, story], {
    ...deps, resolve: async url => {
      if (url.endsWith("bad")) throw new Error("resolution failed");
      return deps.resolve(url);
    },
  });
  expect(news?.article.title).toBe(story.title);
  expect(paths).toHaveLength(1);
});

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
