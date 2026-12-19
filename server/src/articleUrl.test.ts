import { describe, expect, test } from "bun:test";
import { sameArticleUrl } from "./articleUrl";

describe("sameArticleUrl（阅读钉住：翻译成员校验规范化）", () => {
  test("www 与裸域、协议差异视为同一篇", () => {
    expect(sameArticleUrl("https://www.bbc.com/news/articles/x", "https://bbc.com/news/articles/x")).toBe(true);
    expect(sameArticleUrl("http://bbc.com/news/articles/x/", "https://www.bbc.com/news/articles/x")).toBe(true);
  });
  test("不同路径/域名/查询不是同一篇", () => {
    expect(sameArticleUrl("https://www.bbc.com/news/articles/x", "https://bbc.com/news/articles/y")).toBe(false);
    expect(sameArticleUrl("https://www.bbc.com/a?id=1", "https://bbc.com/a?id=2")).toBe(false);
    expect(sameArticleUrl("https://example.com/a", "https://bbc.com/a")).toBe(false);
  });
  test("非法 URL 回退字符串相等", () => {
    expect(sameArticleUrl("not a url", "not a url")).toBe(true);
    expect(sameArticleUrl("not a url", "other")).toBe(false);
  });
});
