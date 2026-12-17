import { beforeAll, expect, test } from "bun:test";
import { db, runMigrations } from "./db";
import { getFreshVerdict, overlayVerdicts, recordVerdict } from "./articleVerdicts";
import { extractFeedBody, fetchArticle } from "./article";
import { fetchDirectCandidates, supplementalFeed, type DirectCandidate } from "./directSources";
import { mergeSupplements } from "./news";
import { fetchReaderArticle, prunePublisherBodies, publisherContent, storePublisherFeeds } from "./publisherFeed";
import { feedBodies, type NewsItem } from "./schema";
import { normalizeUrl, parseRssItems } from "./rss";
import { eq } from "drizzle-orm";

beforeAll(() => runMigrations());
const source = "The Astana Times";
const title = "Regional rail improvement work starts in northern Kazakhstan";
const url = "https://astanatimes.com/2026/12/regional-rail-upgrade/";
const summary = "Construction starts this month. Local passengers will have a choice of alternative routes.";
const paras = [
  "Workers will start renovating the main station and its surrounding platforms on Monday, the regional authority announced. The temporary station will open at the end of this week and serve all existing lines.",
  "The new project will provide step-free access to platforms for passengers travelling with luggage or pushchairs. Commuters can use a new temporary route linking the terminal to the shopping district.",
  "The railway company confirmed that weekend services will continue during the renovation. The timetable will be published before the first departure of each day, and additional staff will be available at the station.",
  "The work is expected to take about three months.",
];
const body = paras.map(x => "<p>" + x + "</p>").join("");
function candidate(): DirectCandidate {
  return { sourceLabel: "test", encodedContent: body, item: {
    source, title, url, rank: 1, canonicalUrl: url, originalUrl: url, urlSource: "astana-times-rss",
    urlStatus: "direct", readable: true, publishedAt: null, summary, summaryKind: "rss-description",
  } };
}
const xml = (u: string, content = body) => `<rss><channel><item><title>${title}</title><link>${u}</link>
  <pubDate>${new Date().toUTCString()}</pubDate><description>${summary}</description>
  <content:encoded><![CDATA[${content}]]></content:encoded></item></channel></rss>`;

async function mock<T>(response: (url: string) => Response, run: (calls: string[]) => Promise<T>) {
  const real = globalThis.fetch, env = process.env.RSS_PROXY_URL;
  const calls: string[] = [];
  try {
    process.env.RSS_PROXY_URL = "";
    globalThis.fetch = (async (input: unknown) => {
      calls.push(String(input));
      return response(String(input));
    }) as unknown as typeof fetch;
    return await run(calls);
  } finally {
    globalThis.fetch = real;
    if (env === undefined) delete process.env.RSS_PROXY_URL;
    else process.env.RSS_PROXY_URL = env;
  }
}

test("官方分段内容只供服务端使用，聚合源、跨域和频道快照不携带原始内容", async () => {
  expect(parseRssItems(xml(url))[0]).not.toHaveProperty("encodedContent");
  await mock(u => new Response(xml(u.includes("astanatimes.com") ? url : "https://other.example.org/news")), async () => {
    const candidates = await fetchDirectCandidates("kz");
    expect(candidates.find(c => c.item.source === source)?.encodedContent).toBe(body);
    expect(candidates.find(c => c.item.source !== source)?.encodedContent).toBeUndefined();
    expect(JSON.stringify(mergeSupplements([], candidates))).not.toContain("encodedContent");
  });
});

test("标题、来源、网址不一致时不附加其他文章，拒绝标题回声、残缺、超限和订阅提示", () => {
  const c = candidate();
  const item = { ...c.item, summary: undefined } as NewsItem;
  expect(publisherContent(item, c, 1)?.paragraphs).toEqual(paras);
  for (const fields of [{ title: "Sports match" }, { source: "Other" }, { canonicalUrl: url + "other" }]) {
    expect(publisherContent({ ...item, ...fields }, c, 1)).toBeNull();
  }
  for (const input of [body + "<p>Sign in to read</p>", body + "<p>Continue reading...</p>",
    body + "<p>Read more</p>", paras.map(p => '<p><a href="/other">' + p + "</a></p>").join(""),
    body + "<p>" + "X".repeat(2001) + "</p>", body.repeat(16), "<p>" + title + "</p>"]) {
    expect(extractFeedBody(input, title, url)).toBeNull();
  }
  expect(publisherContent({ ...item, summary: title }, undefined, 1)).toBeNull();
  expect(publisherContent(c.item, { ...c, encodedContent: summary }, 1)?.summaryKind).toBe("rss-description");
});

test("仅清理离开快照超过七天且无有效判定的旧 RSS 正文，保留历史摘要", async () => {
  const now = Date.now(), older = now - 8 * 86400_000;
  const keys = ["live", "checked", "old", "recent", "summary"].map(k => "https://archive.example.org/" + k);
  for (const urlKey of keys) {
    await db.insert(feedBodies).values({ urlKey, title, source, paragraphsJson: JSON.stringify(paras),
      fetchedAt: urlKey === keys[3] ? now : older, summaryKind: urlKey === keys[4] ? "rss-description" : "rss-body" });
  }
  await recordVerdict([keys[1]], { verdict: "failed", category: "blocked" });
  await prunePublisherBodies(new Set([keys[0]]), now);
  for (const key of keys) {
    const rows = await db.select().from(feedBodies).where(eq(feedBodies.urlKey, key));
    expect(rows.length).toBe(key === keys[2] ? 0 : 1);
  }
});

test("原站短期限流时，RSS 和重复点击显示同一等待时间，缓存到期时间单独保留", async () => {
  const c = candidate();
  const link = "https://www.later.example.org/story/";
  const item = { ...c.item, url: link, canonicalUrl: link, originalUrl: link };
  await storePublisherFeeds([item], [], Date.now());
  await mock(() => new Response("", { status: 429, headers: { "Retry-After": "60" } }), async calls => {
    const initial = await fetchArticle(link, { title, source });
    const repeated = await fetchArticle(link, { title, source }, { force: true });
    expect(initial.fullTextFailure).toContain("等待");
    expect(initial.fullTextFailure).toBe(repeated.fullTextFailure);
    expect(calls).toHaveLength(1);
    expect(initial.finalUrl).toBe(link);
    expect(repeated.finalUrl).toBe(link);
    const verdict = await getFreshVerdict(normalizeUrl(link));
    expect(verdict!.expiresAt).toBeGreaterThan(verdict!.retryAfterUntil!);
  });
});

test("旧 403 获得 RSS 正文，保留判定时间；较短摘要不覆盖，原站恢复仍优先", async () => {
  const c = candidate();
  const key = normalizeUrl(url);
  await recordVerdict([key], { verdict: "failed", category: "blocked", httpStatus: 403 });
  const before = await getFreshVerdict(key);
  const at = Date.now();
  await storePublisherFeeds([c.item], [c], at);
  await storePublisherFeeds([c.item], [], at + 1);
  const state = (await overlayVerdicts([c.item]))[0];
  expect(state).toMatchObject({ readerState: "summary-only", articleFeedBody: true, articleHttpStatus: 403 });
  expect((await getFreshVerdict(key))?.checkedAt).toBe(before?.checkedAt);
  await mock(() => new Response("<html><head><title>" + title + "</title></head><body><article>" + body + "</article></body></html>",
    { headers: { "content-type": "text/html" } }), async calls => {
    const r = await fetchArticle(url, { title, source });
    expect(r).toMatchObject({ contentStatus: "SUCCESS_SUMMARY", summaryOnly: true, summaryKind: "rss-body",
      paragraphs: paras, fetchedAt: new Date(at).toISOString(), fetchAttempts: ["negative-cache", "rss-body"] });
    await expect(fetchArticle(url, { title: "Different story", source })).rejects.toThrow();
    await expect(fetchArticle(url, { title, source: "Different news" })).rejects.toThrow();
    expect(calls).toHaveLength(0);
    const full = await fetchArticle(url, { title, source }, { force: true });
    expect(full.contentStatus).toBe("SUCCESS_FULL");
    expect(calls).toHaveLength(1);
    expect((await overlayVerdicts([state]))[0].articleFeedBody).toBeUndefined();
  });
});

test("Sky News 只使用匹配报道的官方订阅摘要，已有摘要或其他站点不发请求", async () => {
  const sky = "https://news.sky.com/story/regional-rail-12345678";
  const item = { ...candidate().item, source: "Sky News", url: sky, canonicalUrl: sky, originalUrl: sky };
  // The Sky UK feed carries a description and no content:encoded body.
  await mock(() => new Response(xml(sky, "")), async calls => {
    const end = Date.now() + 60_000;
    expect(await supplementalFeed([item, { ...item, summary: undefined, canonicalUrl: url }], end)).toEqual([]);
    expect(calls).toHaveLength(0);
    const missing = { ...item, summary: undefined, summaryKind: undefined };
    const extra = await supplementalFeed([missing], end);
    expect(calls).toEqual(["https://feeds.skynews.com/feeds/rss/uk.xml"]);
    expect(extra[0].encodedContent).toBeUndefined();
    expect(publisherContent(missing, extra[0], 1)?.summaryKind).toBe("rss-description");
    await recordVerdict([sky], { verdict: "failed", category: "blocked", httpStatus: 403 });
    await storePublisherFeeds([missing], extra, Date.now());
    const response = await fetchArticle(sky, { title, source: item.source });
    expect(response).toMatchObject({ summaryOnly: true, summaryKind: "rss-description", paragraphs: [summary] });
    expect(calls).toHaveLength(1);
  });
});

test("纽约时报旧失败按原址从栏目 RSS 补摘要，标题和来源须一致，保留 403 和时间", async () => {
  const news = "https://www.nytimes.com/2026/12/16/nyregion/railways.html";
  const media = "The New York Times";
  const key = normalizeUrl(news);
  await recordVerdict([key], { verdict: "failed", category: "blocked", httpStatus: 403, origin: "user" });
  const before = (await getFreshVerdict(key))!;
  await mock(() => new Response(xml(news + "?utm_source=feed", "")), async calls => {
    await expect(fetchReaderArticle(news, { title: "Different local market", source: media })).rejects.toThrow();
    await expect(fetchReaderArticle(news, { title, source: "Other newspaper" })).rejects.toThrow();
    const result = await fetchReaderArticle(news, { title, source: media });
    expect(result).toMatchObject({ contentStatus: "SUCCESS_SUMMARY", summaryKind: "rss-description",
      paragraphs: [summary], fetchAttempts: ["negative-cache", "publisher-feed", "summary"] });
    expect(await getFreshVerdict(key)).toMatchObject({ httpStatus: 403, checkedAt: before.checkedAt,
      expiresAt: before.expiresAt, verdict: "failed", summaryQualified: 1 });
    expect((await fetchReaderArticle(news, { title, source: media })).fetchAttempts).toEqual(["negative-cache", "summary"]);
    expect(calls).toEqual(["https://rss.nytimes.com/services/xml/rss/nyt/NYRegion.xml"]);
  });
});

test("SCMP 补充仅匹配已解析外交报道，多个频道共用请求，不把相似文章当原文", async () => {
  const scmpUrl = "https://www.scmp.com/news/china/diplomacy/article/1234567/story";
  const item = { ...candidate().item, url: scmpUrl, canonicalUrl: scmpUrl, originalUrl: scmpUrl,
    source: "South China Morning Post", summary: undefined, summaryKind: undefined };
  await mock(() => new Response(xml(scmpUrl, "")), async calls => {
    const end = Date.now() + 60_000;
    expect(await supplementalFeed([candidate().item], end)).toEqual([]);
    expect(await supplementalFeed([item], Date.now())).toEqual([]);
    expect(calls).toHaveLength(0);
    const [items] = await Promise.all([supplementalFeed([item], end), supplementalFeed([item], end)]);
    expect(calls).toEqual(["https://www.scmp.com/rss/318199/feed"]);
    await storePublisherFeeds([item], items, Date.now());
    const rows = await db.select().from(feedBodies).where(eq(feedBodies.urlKey, normalizeUrl(scmpUrl)));
    expect(rows[0].summaryKind).toBe("rss-description");
    expect(publisherContent({ ...item, canonicalUrl: scmpUrl + "-2" }, items[0], 0)).toBeNull();
  });
});
