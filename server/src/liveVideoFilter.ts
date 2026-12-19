/**
 * 直播/视频类条目过滤（2026-12-19 Ethan 指令：直播不要进列表）。
 * ABC News 的 “LIVE: ABC News Live”（abcnews.com/video/...）混入美国频道，
 * 阅读器抓到的是直播页垃圾文本。这类条目不是文章，在入选层与下发层排除，
 * 与来源拉黑（sourceBlocklist.ts）同路子；不改判定/质量门。
 *
 * 保守原则：宁可漏过边缘情况，不误杀正常文章。
 * - URL 路径段命中 video/videos/live-stream/livestream/live-tv/watch-live → 视频/直播流页。
 * - 标题形如 “LIVE: xxx Live” / “Watch live: xxx” → 直播流条目。
 * - 文字直播博客（liveblog / live-updates / live-blog）是文字报道，保留，
 *   阅读器已有直播截断处理（readerTruncate.ts）；除非 URL 同时是视频页。
 * - 标题里普通出现 live 一词（如来源 Live Law、含 live 的正常标题）保留。
 */
const VIDEO_SEGMENTS = new Set(["video", "videos", "live-stream", "livestream", "live-tv", "livetv", "watch-live"]);
const TEXT_LIVEBLOG = /live-?blog|live-?updates/i;

function pathOf(value: string | undefined | null): string {
  if (!value) return "";
  try {
    return new URL(value).pathname.toLowerCase();
  } catch {
    return value.toLowerCase();
  }
}

function isVideoPath(path: string): boolean {
  return path.split("/").some((seg) => VIDEO_SEGMENTS.has(seg));
}

function isLiveStreamTitle(title: string): boolean {
  const t = title.trim();
  if (!t || TEXT_LIVEBLOG.test(t)) return false;
  // “LIVE: ABC News Live” —— 以 LIVE: 开头且后文再出现 live 的直播流条目；
  // “LIVE: xxx updates” 这类文字直播标题后文无第二个 live，不命中。
  if (/^live\s*[:：|]\s+.*\blive\b/i.test(t)) return true;
  // “Watch live: ...” / “Watch Live | ...” 直播流入口。
  if (/^watch\s+live\s*[:：|]/i.test(t)) return true;
  return false;
}

export function isLiveVideoItem(item: {
  title?: string | null;
  url?: string | null;
  canonicalUrl?: string | null;
  originalUrl?: string | null;
}): boolean {
  const paths = [item.url, item.canonicalUrl, item.originalUrl].map(pathOf).filter(Boolean);
  if (paths.some(isVideoPath)) return true;
  // 文字直播博客 URL 明确是 liveblog/live-updates 时，标题再像直播也保留。
  if (paths.some((p) => TEXT_LIVEBLOG.test(p))) return false;
  return isLiveStreamTitle(item.title ?? "");
}

export function filterLiveVideoItems<T extends Parameters<typeof isLiveVideoItem>[0]>(items: T[]): T[] {
  return items.filter((i) => !isLiveVideoItem(i));
}
