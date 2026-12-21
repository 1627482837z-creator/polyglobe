import { describe, expect, test } from "bun:test";
import { filterBlockedSources, isBlockedSource } from "./sourceBlocklist";

describe("路透社拉黑（2026-12-19 Ethan 指令）", () => {
  test("来源名 Reuters/路透社命中", () => {
    expect(isBlockedSource({ source: "Reuters", url: "https://news.google.com/x" })).toBe(true);
    expect(isBlockedSource({ source: "路透社", url: "https://example.com/x" })).toBe(true);
  });
  test("reuters.com 及子域命中，仿冒域名不命中", () => {
    expect(isBlockedSource({ source: "X", url: "https://www.reuters.com/world/a" })).toBe(true);
    expect(isBlockedSource({ source: "X", canonicalUrl: "https://api.reuters.com/a" })).toBe(true);
    expect(isBlockedSource({ source: "X", url: "https://notreuters.com/a" })).toBe(false);
    expect(isBlockedSource({ source: "X", url: "https://reuters.com.evil.example/a" })).toBe(false);
  });
  test("其他媒体不受影响，过滤保留顺序", () => {
    const items = [
      { source: "BBC", url: "https://www.bbc.com/a" },
      { source: "Reuters", url: "https://www.reuters.com/b" },
      { source: "Dawn", url: "https://www.dawn.com/c" },
    ];
    expect(filterBlockedSources(items).map((i) => i.source)).toEqual(["BBC", "Dawn"]);
  });
});

describe("全失败源拉黑（2026-12-19 审计）", () => {
  test("403/付费墙/JS挑战域名命中，混合成功源不命中", () => {
    for (const u of ["https://apnews.com/a","https://www.iol.co.za/a","https://www.lemonde.fr/a","https://ura.news/a","https://www.chosun.com/a"])
      expect(isBlockedSource({ source: "X", url: u })).toBe(true);
    for (const u of ["https://www.theguardian.com/a","https://www.dawn.com/a","https://www.bbc.com/a","https://news.cctv.com/a"])
      expect(isBlockedSource({ source: "X", url: u })).toBe(false);
  });
});

describe("USA Today 拉黑（2026-12-19 Guardian US 替代）", () => {
  test("usatoday.com 命中，Guardian US 不命中", () => {
    expect(isBlockedSource({ source: "USA Today", url: "https://www.usatoday.com/story/news/1/" })).toBe(true);
    expect(isBlockedSource({ source: "The Guardian US", url: "https://www.theguardian.com/us-news/2026/dec/19/x" })).toBe(false);
  });
});

describe("Politico 拉黑（2026-12-21 线上 403 实测，Roll Call 替代）", () => {
  test("politico.com 及来源名命中，Roll Call 不命中", () => {
    expect(isBlockedSource({ source: "Politico", url: "https://www.politico.com/news/2026/12/21/x" })).toBe(true);
    expect(isBlockedSource({ source: "Politico", url: "https://news.google.com/rss/articles/x" })).toBe(true);
    expect(isBlockedSource({ source: "Roll Call", url: "https://rollcall.com/2026/12/21/x" })).toBe(false);
    expect(isBlockedSource({ source: "X", url: "https://notpolitico.com/a" })).toBe(false);
  });
});
