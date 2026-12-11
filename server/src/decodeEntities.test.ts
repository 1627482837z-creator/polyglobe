import { describe, expect, test } from "bun:test";
import { decodeEntities } from "./decodeEntities";
import { parseRssItems } from "./rss";

// 文章详情页乱码修复（2026-12-10）：截图正文残留字面量 &ldquo;，
// 根因是双重编码 &amp;ldquo;——旧代码先解命名实体、后解 &amp;。

describe("decodeEntities（单次编码）", () => {
  test("命名实体 &ldquo; &rdquo; &mdash; &hellip; 解成中文标点", () => {
    expect(decodeEntities("&ldquo;突出位置&rdquo;")).toBe("\u201c突出位置\u201d");
    expect(decodeEntities("经济工作&mdash;&mdash;稳中求进")).toBe("经济工作\u2014\u2014稳中求进");
    expect(decodeEntities("还有很多&hellip;")).toBe("还有很多\u2026");
    expect(decodeEntities("2026&ndash;2027年")).toBe("2026\u20132027年");
    expect(decodeEntities("&lsquo;统筹&rsquo;")).toBe("\u2018统筹\u2019");
  });
  test("数字实体 &#8220; / &#x201c; 解成 “", () => {
    expect(decodeEntities("&#8220;统筹协调&#8221;")).toBe("\u201c统筹协调\u201d");
    expect(decodeEntities("&#x201c;统筹协调&#x201d;")).toBe("\u201c统筹协调\u201d");
  });
  test("&quot; &amp; &nbsp; 单次解码", () => {
    expect(decodeEntities("&quot;组合拳&quot;")).toBe('"组合拳"');
    expect(decodeEntities("A&nbsp;B")).toBe("A B");
    expect(decodeEntities("A&amp;B")).toBe("A&B");
  });
});

describe("decodeEntities（双重/三重编码——截图根因）", () => {
  test("双重编码 &amp;ldquo; &amp;rdquo; 解干净，不残留字面量", () => {
    expect(decodeEntities("&amp;ldquo;突出位置&amp;rdquo;")).toBe("\u201c突出位置\u201d");
  });
  test("双重编码 &amp;mdash; &amp;ndash; &amp;hellip; &amp;quot;", () => {
    expect(decodeEntities("经济工作&amp;mdash;&amp;mdash;稳中求进")).toBe("经济工作\u2014\u2014稳中求进");
    expect(decodeEntities("2026&amp;ndash;2027年")).toBe("2026\u20132027年");
    expect(decodeEntities("还有很多&amp;hellip;")).toBe("还有很多\u2026");
    expect(decodeEntities("&amp;quot;组合拳&amp;quot;")).toBe('"组合拳"');
  });
  test("双重编码数字实体 &amp;#8220; / &amp;#x201c;", () => {
    expect(decodeEntities("&amp;#8220;统筹协调&amp;#8221;")).toBe("\u201c统筹协调\u201d");
    expect(decodeEntities("&amp;#x201c;统筹协调&amp;#x201d;")).toBe("\u201c统筹协调\u201d");
  });
  test("三重编码 &amp;amp;ldquo; 也解干净", () => {
    expect(decodeEntities("&amp;amp;ldquo;突出位置&amp;amp;rdquo;")).toBe("\u201c突出位置\u201d");
  });
  test("&amp;lt; 解成 < 文本（不是标签：调用方先 stripTags 再解码）", () => {
    expect(decodeEntities("比较 3 &amp;lt; 5")).toBe("比较 3 < 5");
  });
});

describe("decodeEntities（不破坏正常内容）", () => {
  test("正常中文段落原样返回", () => {
    const s = "稳中求进工作总基调是做好2027年经济工作的重要遵循。";
    expect(decodeEntities(s)).toBe(s);
  });
  test("未知实体原样保留，无效数字实体不抛错", () => {
    expect(decodeEntities("&unknown;")).toBe("&unknown;");
    expect(decodeEntities("&#999999999;")).toBe("");
    expect(decodeEntities("")).toBe("");
  });
});

describe("parseRssItems 也走同一入口（标题双重编码）", () => {
  test("RSS 标题里的 &amp;ldquo; 解干净", () => {
    const xml = `<?xml version="1.0"?><rss><channel><item><title>&amp;ldquo;突出位置&amp;rdquo;做好经济工作 - 央视网</title><link>https://example.com/a1</link><source>央视网</source><pubDate>Wed, 10 Dec 2026 08:00:00 GMT</pubDate></item></channel></rss>`;
    const items = parseRssItems(xml);
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe("\u201c突出位置\u201d做好经济工作");
  });
});

describe("decodeEntities（完整命名实体，2026-12-11 补全）", () => {
  test("欧洲语言实体 &eacute; &agrave; &szlig; &rarr; 不再残留", () => {
    expect(decodeEntities("caf&eacute;")).toBe("café");
    expect(decodeEntities("&agrave; la carte")).toBe("à la carte");
    expect(decodeEntities("Stra&szlig;e")).toBe("Straße");
    expect(decodeEntities("A &rarr; B")).toBe("A → B");
  });
  test("双重编码的欧洲实体也解干净", () => {
    expect(decodeEntities("caf&amp;eacute;")).toBe("café");
  });
});
