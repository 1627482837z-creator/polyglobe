/**
 * 阅读响应层正文限长（2026-12-18 Ethan：意大利 Sky TG24 diretta 滚动
 * 直播页全文 57 段/53,768 字，太长且翻译耗额度）。
 *
 * 只作用于阅读响应与翻译输入，绝不作用于抓取/验证判定：发布门与
 * 队列仍看完整原文，截断后的短正文不会冒充完整全文过门；已验证
 * 条目也只在下发时截断并诚实标注。
 *
 * 规则：
 * - 滚动直播页（URL 路径含直播标记，或 ≥5 段以 HH:MM 时间戳开头）：
 *   只保留开头最新部分，上限 15 段且 ≤12,000 字（先到者），至少 5 段。
 * - 普通文章 >40,000 字：按段落边界截到约 30,000 字，不切半段。
 * - 其余不动。截断时带 truncated/liveBlog 与原始段数/字数，前端
 *   在正文末尾诚实提示并保留原文链接。
 */

export const LIVE_BLOG_MAX_PARAGRAPHS = 15;
export const LIVE_BLOG_MAX_CHARS = 12_000;
export const LIVE_BLOG_MIN_PARAGRAPHS = 5;
export const LONG_ARTICLE_TRIGGER_CHARS = 40_000;
export const LONG_ARTICLE_MAX_CHARS = 30_000;

/** URL 路径直播标记（按 token 匹配，避免 liverpool/alive 误伤） */
const LIVE_TOKENS = new Set([
  "diretta", // 意大利语直播（Sky TG24 等）
  "live",
  "liveblog",
  "liveblogging",
  "liveblogs",
  "en-direct", // 法语（token 化后为 en+direct，见下）
  "directo", // 西班牙语直播
  "minutoaminuto",
]);

export function urlLooksLiveBlog(rawUrl: string): boolean {
  let pathname: string;
  try {
    pathname = new URL(rawUrl).pathname.toLowerCase();
  } catch {
    return false;
  }
  if (pathname.includes("en-direct") || pathname.includes("live-updates") ||
      pathname.includes("live_updates") || pathname.includes("ao-vivo")) {
    return true;
  }
  const tokens = pathname.split(/[^a-z0-9]+/).filter(Boolean);
  return tokens.some((t) => LIVE_TOKENS.has(t));
}

/** 段首时间戳：16:04 / 16.04 / [16:04] / Ore 16:04 等直播更新常见形态 */
const TIMESTAMP_HEAD =
  /^\s*(?:\[|\(|ore\s+|h\s*)?(?:[01]?\d|2[0-3])[:.][0-5]\d(?:\s*(?:am|pm))?\b(?![./]\d)/i;

export function countTimestampHeads(paragraphs: string[]): number {
  return paragraphs.filter((p) => TIMESTAMP_HEAD.test(p)).length;
}

export function isLiveBlog(url: string, paragraphs: string[]): boolean {
  return urlLooksLiveBlog(url) || countTimestampHeads(paragraphs) >= 5;
}

export type ReadingTruncation = {
  paragraphs: string[];
  truncated?: boolean;
  liveBlog?: boolean;
  originalParagraphCount?: number;
  originalCharCount?: number;
};

function takeWithin(
  paragraphs: string[],
  maxParagraphs: number,
  maxChars: number,
  minParagraphs: number,
): string[] {
  const out: string[] = [];
  let chars = 0;
  for (const p of paragraphs) {
    if (out.length >= maxParagraphs) break;
    if (out.length >= minParagraphs && chars + p.length > maxChars) break;
    out.push(p);
    chars += p.length;
  }
  return out;
}

/**
 * 对阅读下发正文限长。未命中时原样返回（不带标记）；
 * 命中且确实截掉内容时带 truncated/liveBlog 与原始规模。
 */
export function truncateForReading(
  url: string,
  paragraphs: string[],
): ReadingTruncation {
  const totalChars = paragraphs.reduce((n, p) => n + p.length, 0);
  if (isLiveBlog(url, paragraphs)) {
    const kept = takeWithin(
      paragraphs,
      LIVE_BLOG_MAX_PARAGRAPHS,
      LIVE_BLOG_MAX_CHARS,
      LIVE_BLOG_MIN_PARAGRAPHS,
    );
    if (kept.length < paragraphs.length) {
      return {
        paragraphs: kept,
        truncated: true,
        liveBlog: true,
        originalParagraphCount: paragraphs.length,
        originalCharCount: totalChars,
      };
    }
    return { paragraphs, liveBlog: true };
  }
  if (totalChars > LONG_ARTICLE_TRIGGER_CHARS) {
    const kept = takeWithin(
      paragraphs,
      Number.POSITIVE_INFINITY,
      LONG_ARTICLE_MAX_CHARS,
      1,
    );
    if (kept.length < paragraphs.length) {
      return {
        paragraphs: kept,
        truncated: true,
        originalParagraphCount: paragraphs.length,
        originalCharCount: totalChars,
      };
    }
  }
  return { paragraphs };
}
