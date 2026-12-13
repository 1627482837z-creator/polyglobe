import { describe, expect, test } from "bun:test";
import { normalizeUrl, parseArabicFeedDate, parseFeedDate, parseRssItems } from "./rss";

describe("normalizeUrl", () => {
  test("统一 https、小写 host、去 www.、去末尾斜杠、去 fragment", () => {
    expect(normalizeUrl("HTTP://WWW.Example.COM/Path/?b=2&a=1#frag")).toBe(
      "https://example.com/Path?a=1&b=2",
    );
    expect(normalizeUrl("http://example.com/foo/")).toBe("https://example.com/foo");
  });
  test("去追踪参数，保留业务参数并排序", () => {
    expect(
      normalizeUrl("https://example.com/a?utm_source=x&fbclid=1&id=9&oc=abc"),
    ).toBe("https://example.com/a?id=9");
    expect(normalizeUrl("https://example.com/a?gclid=zzz")).toBe(
      "https://example.com/a",
    );
  });
  test("解析失败返回 trim 后的原串，不抛错", () => {
    expect(normalizeUrl("  not a url  ")).toBe("not a url");
  });
  test("同一篇文章换追踪参数归一化后相同（NEW 计算不误判）", () => {
    expect(
      normalizeUrl("https://news.example.com/p/1?utm_campaign=a"),
    ).toBe(normalizeUrl("https://news.example.com/p/1?fbclid=xyz"));
  });
});

describe("parseRssItems", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Test</title>
<item><title>标题一 - 中国新闻网</title><link>https://example.com/a1</link><source>中国新闻网</source><pubDate>Wed, 10 Dec 2026 08:00:00 GMT</pubDate></item>
<item><title>标题二</title><link>https://example.com/a2</link><source>BBC</source><pubDate>Wed, 10 Dec 2026 09:00:00 GMT</pubDate></item>
<item><title>无链接</title><source>BBC</source></item>
<item><title>非 http</title><link>ftp://example.com/a3</link></item>
</channel></rss>`;

  test("解析有效条目，去掉标题后的“ - 来源”后缀", () => {
    const items = parseRssItems(xml);
    expect(items).toHaveLength(2);
    expect(items[0].title).toBe("标题一");
    expect(items[0].url).toBe("https://example.com/a1");
    expect(items[0].source).toBe("中国新闻网");
    expect(items[1].title).toBe("标题二");
  });
  test("缺 link / 非 http 链接的条目丢弃", () => {
    const items = parseRssItems(xml);
    expect(items.some((i) => i.title.includes("无链接"))).toBe(false);
    expect(items.some((i) => i.title.includes("非 http"))).toBe(false);
  });
  test("空 XML 返回空数组", () => {
    expect(parseRssItems("")).toEqual([]);
    expect(parseRssItems("<rss></rss>")).toEqual([]);
  });
});

describe("阿拉伯语日期（Youm7）", () => {
  test("ص 上午 / م 下午，开罗冬时 +02", () => {
    // 2026-12-11 04:00 开罗 = 02:00 UTC
    expect(new Date(parseArabicFeedDate("الجمعة، 11 ديسمبر 2026 04:00 ص")).toISOString())
      .toBe("2026-12-11T02:00:00.000Z");
    // 2026-12-10 22:18 开罗 = 20:18 UTC
    expect(new Date(parseArabicFeedDate("الخميس، 10 ديسمبر 2026 10:18 م")).toISOString())
      .toBe("2026-12-10T20:18:00.000Z");
    // 12:05 ص = 00:05
    expect(new Date(parseArabicFeedDate("الجمعة، 11 ديسمبر 2026 12:05 ص")).toISOString())
      .toBe("2026-12-10T22:05:00.000Z");
  });
  test("parseFeedDate 标准格式优先，坏串返回 NaN 不抛错", () => {
    expect(parseFeedDate("Fri, 11 Dec 2026 02:00:00 GMT"))
      .toBe(Date.parse("Fri, 11 Dec 2026 02:00:00 GMT"));
    expect(Number.isNaN(parseFeedDate("不是日期"))).toBe(true);
  });
  test("Youm7 形态条目 publishedAt 为真实时间而非抓取时间", () => {
    const xml = `<rss><channel><item><title>عنوان الخبر هنا طويل بما يكفي</title><link><![CDATA[https://www.youm7.com/story/2026/12/11/x/1]]></link><pubDate>الجمعة، 11 ديسمبر 2026 04:00 ص</pubDate></item></channel></rss>`;
    const items = parseRssItems(xml);
    expect(items).toHaveLength(1);
    expect(items[0].publishedAt).toBe("2026-12-11T02:00:00.000Z");
  });
});

import { cleanFeedSummary } from "./rss";
describe("阶段2 RSS摘要", () => {
test("description 清洗为摘要", () => {
const xml = `<rss><channel><item><title>标题</title><link>https://example.com/a</link><description><![CDATA[<p>这是 RSS 摘要内容，讲述事件要点和各方反应，长度足够成为真实摘要供降级阅读使用。</p>]]></description></item></channel></rss>`;
const items = parseRssItems(xml);
expect(items[0].summary).toContain("RSS 摘要");
expect(items[0].summaryKind).toBe("rss-description");
});
test("链接列表型 description 拒绝（Google News 推荐污染）", () => {
const raw = `<a href="https://a.com">标题一</a> <a href="https://b.com">标题二</a> <a href="https://c.com">标题三</a> <a href="https://d.com">标题四</a> 相关报道列表文字足够长也不该当摘要`;
expect(cleanFeedSummary(raw, "标题")).toBeUndefined();
});
test("content:encoded 优先", () => {
const xml = `<rss xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><item><title>标题</title><link>https://example.com/a</link><description>短</description><content:encoded><![CDATA[<p>这是 content encoded 里的较长摘要文本，包含事件背景与后续安排等真实信息内容。</p>]]></content:encoded></item></channel></rss>`;
expect(parseRssItems(xml)[0].summaryKind).toBe("rss-content");
});
});
