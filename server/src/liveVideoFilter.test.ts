import { describe, expect, test } from "bun:test";
import { filterLiveVideoItems, isLiveVideoItem } from "./liveVideoFilter";

describe("直播/视频条目过滤（2026-12-19 Ethan 指令）", () => {
  test("ABC News 直播条目被过滤（URL 与标题双命中）", () => {
    expect(isLiveVideoItem({ title: "LIVE: ABC News Live", url: "https://abcnews.com/video/41463246/" })).toBe(true);
  });
  test("视频页 URL 被过滤：/video/、/videos/、live-stream 等路径段", () => {
    expect(isLiveVideoItem({ title: "Some clip", url: "https://www.rainews.it/video/2026/12/x.html" })).toBe(true);
    expect(isLiveVideoItem({ title: "Clip", url: "https://example.com/videos/123" })).toBe(true);
    expect(isLiveVideoItem({ title: "Stream", url: "https://example.com/live-stream" })).toBe(true);
    expect(isLiveVideoItem({ title: "Stream", url: "https://example.com/watch-live/abc" })).toBe(true);
    // canonical/original 任一命中即过滤
    expect(isLiveVideoItem({ title: "Clip", url: "https://news.google.com/x", canonicalUrl: "https://abcnews.com/video/1/" })).toBe(true);
  });
  test("直播流标题被过滤，即使 URL 不带视频段", () => {
    expect(isLiveVideoItem({ title: "LIVE: ABC News Live", url: "https://abcnews.com/live" })).toBe(true);
    expect(isLiveVideoItem({ title: "Watch live: election night coverage", url: "https://example.com/election" })).toBe(true);
  });
  test("文字直播博客保留：liveblog / live-updates", () => {
    expect(isLiveVideoItem({
      title: "Iran war updates: IRGC says 2 tankers on fire in Hormuz",
      url: "https://www.aljazeera.com/news/liveblog/2026/12/18/iran-war-live-eight-oil-tankers-hit",
    })).toBe(false);
    expect(isLiveVideoItem({
      title: "West Bengal mine explosion LIVE: CM Adhikari says bodies likely handed over",
      url: "https://www.thehindu.com/news/national/x-live-updates-december-19-2026/article1.ece",
    })).toBe(false);
  });
  test("普通文章保留：标题含 live 一词、来源 Live Law、路径含 live 子串", () => {
    expect(isLiveVideoItem({
      title: "Delhi Court Orders FIR Against Sonia Gandhi",
      url: "https://www.livelaw.in/news-updates/delhi-court-orders-fir-563371",
    })).toBe(false);
    expect(isLiveVideoItem({ title: "How live music venues are surviving", url: "https://example.com/news/live-music" })).toBe(false);
    expect(isLiveVideoItem({ title: "Suspended watchdog boss challenges powers", url: "https://www.timeslive.co.za/news/x/" })).toBe(false);
    expect(isLiveVideoItem({ title: "El Niño's grip on winter weather is tightening", url: "https://www.usatoday.com/story/news/weather/1/" })).toBe(false);
    // videography 之类含 video 子串的正常路径段不误杀
    expect(isLiveVideoItem({ title: "A videographer profile", url: "https://example.com/videography/profile" })).toBe(false);
  });
  test("filterLiveVideoItems 保留顺序只删直播/视频", () => {
    const items = [
      { title: "Normal story", url: "https://example.com/a" },
      { title: "LIVE: ABC News Live", url: "https://abcnews.com/video/41463246/" },
      { title: "Liveblog text", url: "https://www.aljazeera.com/news/liveblog/2026/12/18/x" },
    ];
    expect(filterLiveVideoItems(items).map((i) => i.title)).toEqual(["Normal story", "Liveblog text"]);
  });
});
