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
      { source: "AP News", url: "https://apnews.com/c" },
    ];
    expect(filterBlockedSources(items).map((i) => i.source)).toEqual(["BBC", "AP News"]);
  });
});
