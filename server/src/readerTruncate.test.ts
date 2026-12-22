import { describe, expect, test } from "bun:test";
import {
  countTimestampHeads,
  isLiveBlog,
  truncateForReading,
  urlLooksLiveBlog,
} from "./readerTruncate";

// 2026-12-18 Ethan：Sky TG24 diretta 滚动直播 57 段/53,768 字太长。
// 阅读层限长：直播保留最新部分，超长兜底，正常长文不动。

const para = (n: number, ch = "x") => ch.repeat(n);

describe("直播识别", () => {
  test("URL 直播标记命中", () => {
    expect(urlLooksLiveBlog(
      "https://tg24.sky.it/mondo/2026/12/18/guerra-ucraina-russia-ultime-notizie-diretta",
    )).toBe(true);
    expect(urlLooksLiveBlog(
      "https://www.aljazeera.com/news/liveblog/2026/12/18/iran-war-live",
    )).toBe(true);
    expect(urlLooksLiveBlog(
      "https://www.thehindu.com/news/x-live-updates-december-18/article1.ece",
    )).toBe(true);
    expect(urlLooksLiveBlog("https://example.com/news/live/123")).toBe(true);
  });

  test("普通 URL 不误伤（liverpool/alive）", () => {
    expect(urlLooksLiveBlog("https://example.com/sport/liverpool-wins")).toBe(false);
    expect(urlLooksLiveBlog("https://example.com/news/still-alive-after-crash")).toBe(false);
    expect(urlLooksLiveBlog("https://example.com/world/2026/12/18/story")).toBe(false);
    expect(urlLooksLiveBlog("not a url")).toBe(false);
  });

  test("≥5 段时间戳开头判直播，4 段不判", () => {
    const ts = ["16:04 - update", "15:58 update", "[15:30] update",
      "Ore 15:12 update", "14.45 - update"];
    expect(countTimestampHeads(ts)).toBe(5);
    expect(isLiveBlog("https://example.com/story", ts)).toBe(true);
    expect(isLiveBlog("https://example.com/story", ts.slice(0, 4))).toBe(false);
  });
});

describe("直播截断", () => {
  test("57 段直播截到 15 段内且带标记与原始规模", () => {
    const paras = Array.from({ length: 57 }, () => para(900));
    const r = truncateForReading(
      "https://tg24.sky.it/mondo/x-diretta", paras);
    expect(r.truncated).toBe(true);
    expect(r.liveBlog).toBe(true);
    expect(r.paragraphs.length).toBeLessThanOrEqual(15);
    expect(r.paragraphs.join("").length).toBeLessThanOrEqual(12_000);
    expect(r.originalParagraphCount).toBe(57);
    expect(r.originalCharCount).toBe(57 * 900);
    expect(r.paragraphs[0]).toBe(paras[0]);
  });

  test("字数上限先到：大段落至少保留 5 段", () => {
    const paras = Array.from({ length: 20 }, () => para(4_000));
    const r = truncateForReading("https://example.com/live/x", paras);
    expect(r.paragraphs.length).toBe(5);
    expect(r.truncated).toBe(true);
  });

  test("短直播不截断、不谎报 truncated", () => {
    const paras = [para(500), para(500), para(500)];
    const r = truncateForReading("https://example.com/live/x", paras);
    expect(r.paragraphs).toEqual(paras);
    expect(r.truncated).toBeUndefined();
    expect(r.liveBlog).toBe(true);
  });
});

describe("超长兜底与正常文", () => {
  test(">40,000 字普通文按段截到约 30,000 字", () => {
    const paras = Array.from({ length: 50 }, () => para(1_000));
    const r = truncateForReading("https://example.com/story", paras);
    expect(r.truncated).toBe(true);
    expect(r.liveBlog).toBeUndefined();
    expect(r.paragraphs.length).toBe(30);
    expect(r.paragraphs.join("").length).toBe(30_000);
    expect(r.originalParagraphCount).toBe(50);
    expect(r.originalCharCount).toBe(50_000);
  });

  test("≤40,000 字正常长文原样不动", () => {
    const paras = Array.from({ length: 40 }, () => para(1_000));
    const r = truncateForReading("https://example.com/story", paras);
    expect(r.paragraphs).toEqual(paras);
    expect(r.truncated).toBeUndefined();
    expect(r.liveBlog).toBeUndefined();
  });

  test("短文不动", () => {
    const paras = [para(300), para(300)];
    const r = truncateForReading("https://example.com/story", paras);
    expect(r).toEqual({ paragraphs: paras });
  });
});

test("dates in ordinary German reports do not count as live timestamps or truncate body",()=>{
  const dates=["12.06.2026","21.08.2026","15.05.2026","19.08.2026","03.06.2026","12.06.2026"];
  const paras=[...Array.from({length:43},(_,i)=>"A complete ordinary news paragraph "+i),...dates];
  expect(countTimestampHeads(dates)).toBe(0);
  expect(truncateForReading("https://www.tagesschau.de/ausland/europa/example-100.html",paras)).toEqual({paragraphs:paras});
  expect(countTimestampHeads(["14.45 - update","14:45 update","[15:30] update"])).toBe(3);
});
