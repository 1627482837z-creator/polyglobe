/**
 * 阶段1.2 时间可信度：kind 五类 + 逐源证据登记。
 * exact 仅限已登记原始字段/时区/精度/证据样本的来源；未登记默认降级，
 * ISO/RFC 格式本身不是证据。estimated 必须有明确依据（未来钳制、时区缺失
 * 但有原生字段、未登记源的原生字段），无依据用 unknown。
 * 原始串、解析结果、展示时间、降级原因四者分离保留，钳制不覆盖原始证据。
 */
export type PublishedAtKind = "exact" | "date-only" | "seen" | "estimated" | "unknown";
export type PublishedAtPrecision = "second" | "minute" | "hour" | "day" | "unknown";
export type TimeEvidence = {
  field: string; timezone: string; precision: PublishedAtPrecision;
  evidence: string; verifiedAt: string;
};
/** 逐源登记（2026-12-13 实抓 feed 原文样本核对；未登记者见报告未核清单）。 */
export const TIME_EVIDENCE_REGISTRY: Record<string, TimeEvidence> = {
  "yonhap-rss": { field: "pubDate", timezone: "+0900", precision: "second", evidence: "Sun, 13 Dec 2026 23:46:13 +0900", verifiedAt: "2026-12-13" },
  "dawn-rss": { field: "pubDate", timezone: "+0500", precision: "second", evidence: "Sun, 13 Dec 2026 19:13:26 +0500", verifiedAt: "2026-12-13" },
  "express-tribune-rss": { field: "pubDate", timezone: "+0500", precision: "second", evidence: "Sun, 13 Dec 26 08:59:50 +0500", verifiedAt: "2026-12-13" },
  "antara-rss": { field: "pubDate", timezone: "+0700", precision: "second", evidence: "Sun, 13 Dec 2026 21:53:35 +0700", verifiedAt: "2026-12-13" },
  "detik-rss": { field: "pubDate", timezone: "+0700", precision: "second", evidence: "Sun, 13 Dec 2026 21:55:06 +0700", verifiedAt: "2026-12-13" },
  "abc-au-rss": { field: "pubDate", timezone: "+0000", precision: "second", evidence: "Sun, 13 Dec 2026 08:41:23 +0000", verifiedAt: "2026-12-13" },
  "sbs-au-rss": { field: "pubDate", timezone: "+0000", precision: "second", evidence: "Tue, 22 Dec 2026 05:15:06 +0000", verifiedAt: "2026-12-22" },
  "guardian-au-rss": { field: "pubDate", timezone: "GMT", precision: "second", evidence: "Sun, 13 Dec 2026 14:00:10 GMT", verifiedAt: "2026-12-13" },
  "smh-rss": { field: "pubDate", timezone: "+1100", precision: "second", evidence: "Mon, 14 Dec 2026 00:00:00 +1100", verifiedAt: "2026-12-13" },
  "trt-haber-rss": { field: "pubDate", timezone: "+0300", precision: "minute", evidence: "Sun, 13 Dec 2026 17:47:00 +0300", verifiedAt: "2026-12-13" },
  "tagesschau-rss": { field: "pubDate", timezone: "+0100", precision: "second", evidence: "Sun, 13 Dec 2026 15:50:43 +0100", verifiedAt: "2026-12-13" },
  "dw-de-rss": { field: "dc:date", timezone: "none", precision: "minute", evidence: "2026-12-13T13:10:00Z", verifiedAt: "2026-12-13" },
  "onet-rss": { field: "pubDate", timezone: "GMT", precision: "second", evidence: "Sun, 13 Dec 2026 14:54:09 GMT", verifiedAt: "2026-12-13" },
  "interia-rss": { field: "pubDate", timezone: "GMT", precision: "second", evidence: "Sun, 13 Dec 2026 14:24:42 GMT", verifiedAt: "2026-12-13" },
  "npr-rss": { field: "pubDate", timezone: "-0500", precision: "second", evidence: "Sun, 13 Dec 2026 07:45:12 -0500", verifiedAt: "2026-12-13" },
  "pbs-rss": { field: "pubDate", timezone: "-0500", precision: "second", evidence: "Sat, 12 Dec 2026 19:00:36 -0500", verifiedAt: "2026-12-13" },
  "abc-us-rss": { field: "pubDate", timezone: "-0500", precision: "second", evidence: "Sun, 13 Dec 2026 00:14:51 -0500", verifiedAt: "2026-12-13" },
  "rollcall-rss": { field: "pubDate", timezone: "+0000", precision: "second", evidence: "Mon, 21 Dec 2026 06:24:20 +0000", verifiedAt: "2026-12-21" },
  "indian-express-rss": { field: "pubDate", timezone: "+0000", precision: "second", evidence: "Sun, 13 Dec 2026 14:24:36 +0000", verifiedAt: "2026-12-13" },
  "the-hindu-rss": { field: "pubDate", timezone: "+0530", precision: "second", evidence: "Sun, 13 Dec 2026 20:28:38 +0530", verifiedAt: "2026-12-13" },
  "matichon-rss": { field: "pubDate", timezone: "+0000", precision: "second", evidence: "Sun, 13 Dec 2026 14:20:21 +0000", verifiedAt: "2026-12-13" },
  "bangkok-post-rss": { field: "pubDate", timezone: "+0700", precision: "second", evidence: "Tue, 22 Dec 2026 13:37:00 +0700", verifiedAt: "2026-12-22" },
  "thairath-rss": { field: "pubDate", timezone: "+0700", precision: "second", evidence: "Sun, 13 Dec 2026 21:16:00 +0700", verifiedAt: "2026-12-13" },
  "vtv-rss": { field: "pubDate", timezone: "+07", precision: "minute", evidence: "Sun, 13 Dec 2026 21:44:00 +07", verifiedAt: "2026-12-13" },
  "rnz-rss": { field: "pubDate", timezone: "+1300", precision: "second", evidence: "Sun, 13 Dec 2026 21:45:54 +1300", verifiedAt: "2026-12-13" },
  "nz-herald-rss": { field: "pubDate", timezone: "+0000", precision: "second", evidence: "Sun, 13 Dec 2026 07:58:10 +0000", verifiedAt: "2026-12-13" },
  "20minutos-rss": { field: "pubDate", timezone: "+0100", precision: "second", evidence: "Sun, 13 Dec 2026 13:40:43 +0100", verifiedAt: "2026-12-13" },
  "el-pais-rss": { field: "pubDate", timezone: "GMT", precision: "second", evidence: "Sun, 13 Dec 2026 04:30:01 GMT", verifiedAt: "2026-12-13" },
  "astana-times-rss": { field: "pubDate", timezone: "+0000", precision: "second", evidence: "Sun, 13 Dec 2026 05:30:33 +0000", verifiedAt: "2026-12-13" },
  "interfax-rss": { field: "pubDate", timezone: "+0300", precision: "minute", evidence: "Sun, 13 Dec 2026 17:48:00 +0300", verifiedAt: "2026-12-13" },
  "meduza-rss": { field: "pubDate", timezone: "+0300", precision: "second", evidence: "Sun, 13 Dec 2026 17:52:34 +0300", verifiedAt: "2026-12-13" },
  "ria-rss": { field: "pubDate", timezone: "+0300", precision: "second", evidence: "Sun, 13 Dec 2026 18:00:46 +0300", verifiedAt: "2026-12-13" },
  "asahi-rss": { field: "dc:date", timezone: "+09:00", precision: "second", evidence: "2026-12-13T20:33:04+09:00", verifiedAt: "2026-12-13" },
  "bbc-persian-rss": { field: "pubDate", timezone: "GMT", precision: "second", evidence: "Sun, 13 Dec 2026 12:29:39 GMT", verifiedAt: "2026-12-13" },
  "tehran-times-rss": { field: "pubDate", timezone: "GMT", precision: "second", evidence: "Sun, 13 Dec 2026 14:51:46 GMT", verifiedAt: "2026-12-13" },
  "mehr-en-rss": { field: "pubDate", timezone: "GMT", precision: "second", evidence: "Sun, 13 Dec 2026 13:33:33 GMT", verifiedAt: "2026-12-13" },
  "asharq-rss": { field: "pubDate", timezone: "+0000", precision: "second", evidence: "Sun, 13 Dec 2026 15:00:16 +0000", verifiedAt: "2026-12-13" },
  "almasryalyoum-rss": { field: "pubDate", timezone: "+0200", precision: "second", evidence: "Sun, 13 Dec 2026 13:33:37 +0200", verifiedAt: "2026-12-13" },
  "rainews-rss": { field: "pubDate", timezone: "GMT", precision: "minute", evidence: "Sun, 13 Dec 2026 14:42:00 GMT", verifiedAt: "2026-12-13" },
  "repubblica-rss": { field: "pubDate", timezone: "+0000", precision: "second", evidence: "Sun, 13 Dec 2026 14:19:28 +0000", verifiedAt: "2026-12-13" },
  "ansa-rss": { field: "pubDate", timezone: "+0100", precision: "second", evidence: "Sun, 13 Dec 2026 08:57:11 +0100", verifiedAt: "2026-12-13" },
  "chinanews-rss": { field: "pubDate", timezone: "+0800", precision: "second", evidence: "Sun, 13 Dec 2026 21:56:00 +0800", verifiedAt: "2026-12-13" },
  "bbc-rss": { field: "pubDate", timezone: "GMT", precision: "second", evidence: "Sun, 13 Dec 2026 06:01:25 GMT", verifiedAt: "2026-12-13" },
  "google-news": { field: "pubDate", timezone: "GMT", precision: "second", evidence: "Sun, 13 Dec 2026 12:04:23 GMT", verifiedAt: "2026-12-13" },
  "arab-news-rss": { field: "pubDate", timezone: "GMT", precision: "second", evidence: "Sun, 13 Dec 2026 14:41:16 GMT", verifiedAt: "2026-12-13" },
  "tuoi-tre-rss": { field: "pubDate", timezone: "Asia/Ho_Chi_Minh (+07, 原串无时区)", precision: "minute", evidence: "12/13/2026 9:57:00 PM（无时区；当 UTC 解析晚于抓取 4-5h，实证为越南本地时间）", verifiedAt: "2026-12-13" },
  "youm7-rss": { field: "pubDate", timezone: "Africa/Cairo (阿拉伯语本地串)", precision: "minute", evidence: "الأحد، 13 ديسمبر 2026 05:00 م", verifiedAt: "2026-12-13" },
  "cctv-jsonp": { field: "focus_date", timezone: "Asia/Shanghai (+08, 原串无时区)", precision: "minute", evidence: "央视 JSONP list[].focus_date 本地时间串，代码按 +08:00 解析", verifiedAt: "2026-12-13" },
  "xinhua-home": { field: "url-date", timezone: "Asia/Shanghai (URL 日期段)", precision: "day", evidence: "新华网文章 URL /YYYYMMDD/ 日期段，无时分", verifiedAt: "2026-12-13" },
  "hankyoreh-rss": { field: "none", timezone: "none", precision: "unknown", evidence: "实抓 feed 30 条均无 pubDate/dc:date/published/updated", verifiedAt: "2026-12-13" },
  "gdelt": { field: "seendate", timezone: "UTC (Z)", precision: "second", evidence: "GDELT seendate 为收录/看到时间，非发布时间", verifiedAt: "2026-12-13" },
};
export const FUTURE_TOLERANCE_MS = 30 * 60_000;
export type ClassifiedTime = {
  publishedAt: string | null;
  publishedAtKind: PublishedAtKind;
  publishedAtRaw: string | null;
  publishedAtParsed: string | null;
  publishedAtPrecision: PublishedAtPrecision;
  publishedAtDowngradeReason: string | null;
  publishedAtEvidenceSource: string | null;
};
const iso = (ms: number) => new Date(ms).toISOString();
export function classifyPublishedTime(input: {
  sourceId?: string; raw?: string | null; parsedMs?: number;
  fetchedAtMs?: number; dateOnly?: boolean; seen?: boolean;
}): ClassifiedTime {
  const raw = input.raw?.trim() ? input.raw.trim() : null;
  const fetchedAtMs = input.fetchedAtMs ?? Date.now();
  const ev = input.sourceId ? TIME_EVIDENCE_REGISTRY[input.sourceId] : undefined;
  const base = { publishedAtRaw: raw, publishedAtEvidenceSource: input.sourceId ?? null };
  if (!raw || input.parsedMs === undefined || !Number.isFinite(input.parsedMs)) {
    return { ...base, publishedAt: null, publishedAtKind: "unknown",
      publishedAtParsed: null, publishedAtPrecision: "unknown",
      publishedAtDowngradeReason: raw ? "invalid-date" : "missing-date" };
  }
  const parsed = iso(input.parsedMs);
  if (input.seen) return { ...base, publishedAt: parsed, publishedAtKind: "seen",
    publishedAtParsed: parsed, publishedAtPrecision: ev?.precision ?? "second",
    publishedAtDowngradeReason: null };
  if (input.dateOnly || /^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return { ...base, publishedAt: parsed, publishedAtKind: "date-only",
      publishedAtParsed: parsed, publishedAtPrecision: "day",
      publishedAtDowngradeReason: null };
  }
  if (input.parsedMs > fetchedAtMs + FUTURE_TOLERANCE_MS) {
    return { ...base, publishedAt: iso(fetchedAtMs), publishedAtKind: "estimated",
      publishedAtParsed: parsed, publishedAtPrecision: ev?.precision ?? "unknown",
      publishedAtDowngradeReason: "future-clamped" };
  }
  const hasTz = /(GMT|UTC|Z|[+-]\d{2}:?\d{2})$/i.test(raw) ||
    Boolean(ev && ev.timezone !== "none");
  if (ev && ev.field !== "none" && hasTz) {
    return { ...base, publishedAt: parsed, publishedAtKind: "exact",
      publishedAtParsed: parsed, publishedAtPrecision: ev.precision,
      publishedAtDowngradeReason: null };
  }
  return { ...base, publishedAt: parsed, publishedAtKind: "estimated",
    publishedAtParsed: parsed, publishedAtPrecision: ev?.precision ?? "unknown",
    publishedAtDowngradeReason: ev ? "timezone-missing" : "source-not-registered" };
}
