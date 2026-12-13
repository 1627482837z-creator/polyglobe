import { describe, expect, test } from "bun:test";
import { classifyPublishedTime, TIME_EVIDENCE_REGISTRY } from "./publishedTime";
import { parseRssItems, parseTuoiTreFeedDate } from "./rss";
import { classifyFreshness } from "./directSources";
import { gdeltArticlesToItems } from "./gdelt";

const NOW = Date.parse("2026-12-13T15:00:00Z");
describe("阶段1.2 时间可信度", () => {
  test("登记源带时区原生字段才 exact，保留原始/解析/展示", () => {
    const r = classifyPublishedTime({ sourceId: "yonhap-rss", raw: "Sun, 13 Dec 2026 23:46:13 +0900", parsedMs: Date.parse("2026-12-13T14:46:13Z"), fetchedAtMs: NOW });
    expect(r.publishedAtKind).toBe("exact");
    expect(r.publishedAtRaw).toContain("+0900");
    expect(r.publishedAtParsed).toBe("2026-12-13T14:46:13.000Z");
    expect(r.publishedAt).toBe(r.publishedAtParsed);
  });
  test("未登记源不标 exact（格式不是证据）", () => {
    const r = classifyPublishedTime({ sourceId: "franceinfo-rss", raw: "Sun, 13 Dec 2026 14:00:00 GMT", parsedMs: Date.parse("2026-12-13T14:00:00Z"), fetchedAtMs: NOW });
    expect(r.publishedAtKind).toBe("estimated");
    expect(r.publishedAtDowngradeReason).toBe("source-not-registered");
  });
  test("缺失/非法 unknown，展示 null，不用抓取时刻冒充", () => {
    for (const raw of [null, "不是日期"]) {
      const r = classifyPublishedTime({ sourceId: "hankyoreh-rss", raw, parsedMs: NaN, fetchedAtMs: NOW });
      expect(r.publishedAtKind).toBe("unknown");
      expect(r.publishedAt).toBeNull();
    }
    const items = parseRssItems(`<rss><channel><item><title>한겨레 기사 제목입니다</title><link>https://example.com/h</link></item></channel></rss>`, { sourceId: "hankyoreh-rss", fetchedAtMs: NOW });
    expect(items[0].publishedAtKind).toBe("unknown");
    expect(items[0].publishedAt).toBeNull();
  });
  test("Tuổi Trẻ 无时区串按 +07 解析，不再未来", () => {
    expect(new Date(parseTuoiTreFeedDate("12/13/2026 9:57:00 PM")).toISOString()).toBe("2026-12-13T14:57:00.000Z");
    const items = parseRssItems(`<rss><channel><item><title>Tin tức Việt Nam hôm nay</title><link>https://example.com/v</link><pubDate>12/13/2026 9:57:00 PM</pubDate></item></channel></rss>`, { sourceId: "tuoi-tre-rss", fetchedAtMs: NOW });
    expect(items[0].publishedAt).toBe("2026-12-13T14:57:00.000Z");
    expect(items[0].publishedAtKind).toBe("exact");
  });
  test("未来时间钳制降级 estimated，原始与解析保留不覆盖", () => {
    const r = classifyPublishedTime({ sourceId: "yonhap-rss", raw: "Mon, 14 Dec 2026 05:00:00 +0900", parsedMs: Date.parse("2026-12-13T20:00:00Z"), fetchedAtMs: NOW });
    expect(r.publishedAtKind).toBe("estimated");
    expect(r.publishedAtDowngradeReason).toBe("future-clamped");
    expect(r.publishedAtParsed).toBe("2026-12-13T20:00:00.000Z");
    expect(r.publishedAt).toBe("2026-12-13T15:00:00.000Z");
    expect(classifyFreshness(Date.parse("2026-12-13T20:00:00Z"), NOW)).not.toBe("fresh");
  });
  test("date-only 与 seen", () => {
    const d = classifyPublishedTime({ sourceId: "xinhua-home", raw: "2026-12-13", parsedMs: Date.UTC(2026, 11, 13), dateOnly: true, fetchedAtMs: NOW });
    expect(d.publishedAtKind).toBe("date-only");
    expect(d.publishedAtPrecision).toBe("day");
    const g = gdeltArticlesToItems({ articles: [{ title: "A sufficiently long headline", url: "https://example.com/g", seendate: "20261213T140000Z", domain: "example.com" }] });
    expect(g[0].publishedAtKind).toBe("seen");
    const g2 = gdeltArticlesToItems({ articles: [{ title: "A sufficiently long headline", url: "https://example.com/g2", domain: "example.com" }] });
    expect(g2[0].publishedAtKind).toBe("unknown");
    expect(g2[0].publishedAt).toBeNull();
  });
  test("登记表含三类实证源", () => {
    expect(TIME_EVIDENCE_REGISTRY["hankyoreh-rss"].field).toBe("none");
    expect(TIME_EVIDENCE_REGISTRY["tuoi-tre-rss"].timezone).toContain("Ho_Chi_Minh");
    expect(TIME_EVIDENCE_REGISTRY["xinhua-home"].precision).toBe("day");
  });
});
