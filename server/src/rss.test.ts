import { describe, expect, test } from "bun:test";
import { normalizeUrl, parseRssItems } from "./rss";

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
