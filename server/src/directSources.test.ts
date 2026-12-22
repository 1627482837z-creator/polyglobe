import { beforeEach, describe, expect, test } from "bun:test";
import {
  DIRECT_RSS_SOURCES,
  classifyFreshness,
  fetchCandidatesFromSpecs,
  getSourceHealth,
  hasDirectRssConfig,
  resetSourceHealthForTest,
  validateDirectRssConfig,
  type DirectItem,
  type SupplementSpec,
} from "./directSources";
import { mergeSupplements } from "./news";
import { parseRssItems } from "./rss";
import type { NewsItem } from "./schema";

const NOW = Date.parse("2026-12-11T04:00:00.000Z");

function directItem(title: string, url: string, ageMs = 3600_000): DirectItem {
  return {
    rank: 0, title, url, source: "Src",
    publishedAt: new Date(NOW - ageMs).toISOString(),
    originalUrl: url, canonicalUrl: url, urlSource: "test-rss",
    urlStatus: "direct", readable: true, readerStatus: "readable",
    articleReadable: true, id: url,
  };
}

function spec(label: string, run: SupplementSpec["run"], priority = 1): SupplementSpec {
  return { label, name: label, url: `https://example.com/${label}`, language: "en", priority, run };
}

beforeEach(() => resetSourceHealthForTest());

describe("配置化直连源（第一阶段第一、二批 + 部分健康第一批）", () => {
  test("配置校验通过：31 频道各 1-3 源（us 例外 5 源），id 唯一、https、优先级不重复", () => {
    expect(validateDirectRssConfig()).toEqual([]);
    expect(Object.keys(DIRECT_RSS_SOURCES).sort()).toEqual(
      ["ar", "au", "br", "ca", "cl", "de", "eg", "es", "fr", "id", "in", "ir", "it", "jp", "ke", "kr", "kz", "mn", "mx", "ng", "nz", "pk", "pl", "ru", "sa", "th", "tr", "ua", "us", "vn", "za"],
    );
    for (const [channelId, sources] of Object.entries(DIRECT_RSS_SOURCES))
      expect(sources).toHaveLength(
        channelId === "us" ? 5 : ["au", "ru", "it", "ir", "mx"].includes(channelId) ? 3 : ["fr", "ca", "ng", "ar", "ua"].includes(channelId) ? 1 : 2,
      );
  });

  test("部分健康第一批兼容项：ANSA 广告/Masry 信息图过滤、沙特英文标注、NHK 不接", () => {
    expect(DIRECT_RSS_SOURCES.it.find((s) => s.id === "ansa-rss")?.excludeUrlContains)
      .toEqual(["/native/"]);
    expect(DIRECT_RSS_SOURCES.eg[1].excludeUrlContains).toEqual(["/news/infographics/"]);
    // 沙特阿语优先，英文源明示补充
    expect(DIRECT_RSS_SOURCES.sa[0].language).toBe("ar");
    expect(DIRECT_RSS_SOURCES.sa[1].language).toBe("en");
    expect(DIRECT_RSS_SOURCES.sa[1].name).toContain("英文补充");
    // NHK robots 禁止不接
    expect(DIRECT_RSS_SOURCES.jp.map((s) => s.url).join()).not.toContain("nhk");
  });

  test("配置校验能抓出坏配置", () => {
    const problems = validateDirectRssConfig({
      xx: [
        { id: "a", name: "A", url: "http://example.com/rss", language: "en", priority: 1 },
        { id: "a", name: "", url: "not-a-url", language: "", priority: 1 },
      ],
    });
    expect(problems.length).toBeGreaterThanOrEqual(4);
  });

  test("配置化直供覆盖其余国家，旧版专用源不重复配置", () => {
    for (const id of ["cn", "gb", "global"])
      expect(hasDirectRssConfig(id)).toBe(false);
    for (const id of ["kr", "pk", "id", "au", "tr", "de", "pl", "us", "fr", "br", "in", "th", "vn", "nz", "es", "kz", "ru", "jp", "ir", "sa", "eg", "it", "mx", "ca", "ng", "ar", "ua", "mn", "za", "ke", "cl"])
      expect(hasDirectRssConfig(id)).toBe(true);
  });
});

describe("新鲜度分档与过滤", () => {
  test("分档：<6h fresh，6-48h aging，48h-7d stale，>7d dead", () => {
    expect(classifyFreshness(NOW - 3600_000, NOW)).toBe("fresh");
    expect(classifyFreshness(NOW - 24 * 3600_000, NOW)).toBe("aging");
    expect(classifyFreshness(NOW - 72 * 3600_000, NOW)).toBe("stale");
    expect(classifyFreshness(NOW - 30 * 24 * 3600_000, NOW)).toBe("dead");
  });

  test("僵尸 feed（最新 >7 天）本轮停用，健康记录记 dead", async () => {
    const zombie = spec("zombie", async () => [
      directItem("旧闻标题一二三四五六", "https://example.com/old", 30 * 24 * 3600_000),
    ]);
    const out = await fetchCandidatesFromSpecs("xx", [zombie], 80, NOW);
    expect(out).toHaveLength(0);
    const h = getSourceHealth().find((x) => x.sourceLabel === "zombie");
    expect(h?.freshness).toBe("dead");
    expect(h?.lastHttpStatus).toBe(200);
    expect(h?.itemCount).toBe(1);
  });

  test("单条 >72h 丢弃，stale 源降权排到 fresh 源之后", async () => {
    const stale = spec("stale-src", async () => [
      directItem("三天前的标题一二三四", "https://example.com/s1", 60 * 3600_000),
      directItem("四天前的标题一二三四", "https://example.com/s2", 96 * 3600_000),
    ], 1);
    const fresh = spec("fresh-src", async () => [
      directItem("新鲜的标题一二三四五", "https://example.com/f1", 3600_000),
    ], 2);
    const out = await fetchCandidatesFromSpecs("xx", [stale, fresh], 80, NOW);
    expect(out.map((c) => c.item.url)).toEqual([
      "https://example.com/f1",
      "https://example.com/s1",
    ]);
  });
});

describe("单源失败降级与熔断", () => {
  test("一源抛错另一源正常：候选只剩正常源，健康记录记失败", async () => {
    const bad = spec("bad", async () => { throw new Error("HTTP 403"); }, 1);
    const good = spec("good", async () => [
      directItem("正常源标题一二三四五", "https://example.com/g1"),
    ], 2);
    const out = await fetchCandidatesFromSpecs("xx", [bad, good], 80, NOW);
    expect(out).toHaveLength(1);
    const h = getSourceHealth().find((x) => x.sourceLabel === "bad");
    expect(h?.lastHttpStatus).toBe(403);
    expect(h?.consecutiveFailures).toBe(1);
  });

  test("连续失败 3 次熔断：之后本轮跳过不再调用源", async () => {
    let calls = 0;
    const bad = spec("flaky", async () => { calls++; throw new Error("HTTP 500"); });
    // 退避 1/2 分钟：用推进的时间绕过退避、累计失败到熔断阈值
    await fetchCandidatesFromSpecs("xx", [bad], 80, NOW);
    await fetchCandidatesFromSpecs("xx", [bad], 80, NOW + 2 * 60_000);
    await fetchCandidatesFromSpecs("xx", [bad], 80, NOW + 6 * 60_000);
    expect(calls).toBe(3);
    const out = await fetchCandidatesFromSpecs("xx", [bad], 80, NOW + 30 * 60_000);
    expect(calls).toBe(3); // 熔断中，未再调用
    expect(out).toHaveLength(0);
    const h = getSourceHealth().find((x) => x.sourceLabel === "flaky");
    expect(h?.circuitOpenUntil).not.toBeNull();
  });
});

describe("直连优先合并构成", () => {
  function google(i: number): NewsItem {
    return {
      rank: i + 1, title: `谷歌标题第${i}号一二三四五六七八九`,
      url: `https://news.google.com/rss/articles/CBMi${i}`,
      source: "Src", publishedAt: new Date(NOW).toISOString(),
      urlSource: "google-news", urlStatus: "google-news-unresolvable",
      readable: false, readerStatus: "google-news-unresolvable",
      articleReadable: false,
    };
  }
  function cands(n: number, label: string, offset = 0) {
    return Array.from({ length: n }, (_, i) => ({
      item: directItem(
        `直连标题${label}第${i + offset}号一二三四五六`,
        `https://example.com/${label}/${i + offset}`,
      ),
      sourceLabel: label,
    }));
  }

  test("供给充足：Google 前 5 + 直连 12（每源 6），可读率 ≥70%", () => {
    const items = Array.from({ length: 10 }, (_, i) => google(i));
    const out = mergeSupplements(items, [...cands(10, "a"), ...cands(10, "b")], { directFirst: true });
    expect(out).toHaveLength(17);
    const readable = out.filter((i) => i.readable).length;
    expect(readable).toBe(12);
    expect(readable / out.length).toBeGreaterThanOrEqual(0.7);
  });

  test("供给不足（<6）回退旧构成：Google 10 条全保留", () => {
    const items = Array.from({ length: 10 }, (_, i) => google(i));
    const out = mergeSupplements(items, cands(3, "a"), { directFirst: true });
    expect(out).toHaveLength(13);
    expect(out.slice(0, 10).every((i) => i.url.includes("news.google.com"))).toBe(true);
  });

  test("去重：同 URL / 同标题候选只追加一次", () => {
    const items = Array.from({ length: 10 }, (_, i) => google(i));
    const dup = [...cands(8, "a"), ...cands(8, "a")];
    const out = mergeSupplements(items, dup, { directFirst: true });
    const urls = out.map((i) => i.url);
    expect(new Set(urls).size).toBe(urls.length);
  });

  test("单源供给（另一源被拦）次轮补满 12，可读率仍 ≥70%", () => {
    const items = Array.from({ length: 10 }, (_, i) => google(i));
    const out = mergeSupplements(items, cands(20, "only"), { directFirst: true });
    expect(out).toHaveLength(17);
    expect(out.filter((i) => i.readable).length).toBe(12);
  });

  test("不启用 directFirst 时旧构成不变（cn/global/gb）", () => {
    const items = Array.from({ length: 10 }, (_, i) => google(i));
    const out = mergeSupplements(items, [...cands(10, "a"), ...cands(10, "b")]);
    expect(out).toHaveLength(20); // 10 + 每源 5×2
  });
});

describe("RSS 日期兼容", () => {
  test("dc:date（DW RDF）可解析；坏日期不抛错", () => {
    const xml = `<rdf><item rdf:about="https://example.com/1"><title>标题一二三四五六</title><link>https://example.com/1</link><dc:date>2026-12-11T01:00:00Z</dc:date></item>
    <item><title>标题二三四五六七</title><link>https://example.com/2</link><pubDate>不是日期</pubDate></item></rdf>`;
    const items = parseRssItems(xml);
    expect(items).toHaveLength(2);
    expect(items[0].publishedAt).toBe("2026-12-11T01:00:00.000Z");
    expect(items[1].publishedAt).toBeNull();
    expect(items[1].publishedAtKind).toBe("unknown");
  });
});

describe("P0.1 墨西哥直连源", () => {
  test("mx 三源：全文源优先、La Jornada 摘要层最后", () => {
    expect(DIRECT_RSS_SOURCES.mx.map((x) => x.id)).toEqual(
      ["el-financiero-rss", "sinembargo-rss", "la-jornada-rss"]);
    expect(DIRECT_RSS_SOURCES.mx[2].url).toContain("jornada.com.mx/rss/edicion.xml");
  });
});

test("Pakistan prefers Express Tribune while retaining mixed-success Dawn",()=>{ expect(DIRECT_RSS_SOURCES.pk.map(s=>s.id)).toEqual(["express-tribune-rss","dawn-rss"]); expect(DIRECT_RSS_SOURCES.pk.map(s=>s.priority)).toEqual([1,2]); });

test("Thailand one-for-one feed replacement and Mongolia priority preserve request counts",()=>{
  expect(DIRECT_RSS_SOURCES.th.map(s=>s.id)).toEqual(["matichon-rss","bangkok-post-rss"]);
  expect(DIRECT_RSS_SOURCES.th[1].language).toBe("en");
  expect(DIRECT_RSS_SOURCES.mn.map(s=>s.id)).toEqual(["mnb-rss","ikon-mn-rss"]);
  expect(DIRECT_RSS_SOURCES.ng).toHaveLength(1);
  expect(DIRECT_RSS_SOURCES.au.map(s=>s.id)).toEqual(["abc-au-rss","sbs-au-rss","smh-rss"]);
});
