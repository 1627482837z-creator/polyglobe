import type { XFeedItem } from "./types";

export type XCategoryId = "all" | "international" | "tech" | "ai" | "other";
export type XTimeWindowId = "all" | "1h" | "6h" | "24h";

export type XFilterState = {
  category: XCategoryId;
  handle: string;
  time: XTimeWindowId;
  unreadOnly: boolean;
  bookmarkedOnly: boolean;
  query: string;
};

export const DEFAULT_X_FILTER: XFilterState = {
  category: "all",
  handle: "all",
  time: "all",
  unreadOnly: false,
  bookmarkedOnly: false,
  query: "",
};

export const X_CATEGORY_OPTIONS: { id: XCategoryId; label: string }[] = [
  { id: "all", label: "全部动态" },
  { id: "international", label: "国际" },
  { id: "tech", label: "科技" },
  { id: "ai", label: "AI" },
  { id: "other", label: "其他" },
];

export const X_TIME_OPTIONS: { id: XTimeWindowId; label: string; hours: number | null }[] = [
  { id: "all", label: "全部时间", hours: null },
  { id: "1h", label: "近 1 小时", hours: 1 },
  { id: "6h", label: "近 6 小时", hours: 6 },
  { id: "24h", label: "近 24 小时", hours: 24 },
];

/**
 * 明确规则分类（不按正文语义或作者所在地猜测）：
 * - 国际：通讯社、国际新闻机构、国际组织（与现有 X_LEGACY_ACCOUNTS 对应）
 * - AI：专注 AI 模型/产品/研究的现有科技账号（含 NVIDIA 之外的 AI 机构；NVIDIA 归科技）
 * - 科技：航天/地球科学/芯片算力账号
 * - 其他：以上清单之外的任何账号（未来新增账号默认落到其他，等待人工更新规则）
 */
export const X_CATEGORY_RULES: Record<Exclude<XCategoryId, "all">, readonly string[]> = {
  international: ["reuters", "ap", "bbcbreaking", "bbcworld", "ajenglish", "afp", "un", "who"],
  ai: ["openai", "anthropicai", "googledeepmind", "xai", "aiatmeta", "googleai", "microsoftai", "huggingface", "deepseek_ai"],
  tech: ["nvidia", "nasa", "usgs_quakes"],
  other: [],
};

const CATEGORY_BY_HANDLE = new Map<string, Exclude<XCategoryId, "all">>();
for (const category of ["international", "ai", "tech"] as const) {
  for (const handle of X_CATEGORY_RULES[category]) CATEGORY_BY_HANDLE.set(handle.toLowerCase(), category);
}

export function categoryForHandle(handle: string): Exclude<XCategoryId, "all"> {
  return CATEGORY_BY_HANDLE.get(handle.trim().toLowerCase()) ?? "other";
}

export function categoryLabel(category: XCategoryId): string {
  return X_CATEGORY_OPTIONS.find((c) => c.id === category)?.label ?? "其他";
}

function parseMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function itemMatchesFilter(
  item: XFeedItem,
  filter: XFilterState,
  readIds: ReadonlySet<string>,
  nowMs: number,
  bookmarkedIds?: ReadonlySet<string>,
): boolean {
  if (filter.handle !== "all" && item.handle.toLowerCase() !== filter.handle.toLowerCase()) return false;
  if (filter.category !== "all" && categoryForHandle(item.handle) !== filter.category) return false;
  if (filter.unreadOnly && readIds.has(item.postId)) return false;
  if (filter.bookmarkedOnly && !bookmarkedIds?.has(item.postId)) return false;
  if (filter.time !== "all") {
    const opt = X_TIME_OPTIONS.find((o) => o.id === filter.time);
    if (opt?.hours) {
      const ms = parseMs(item.createdAt);
      if (ms === null || ms < nowMs - opt.hours * 3600_000) return false;
    }
  }
  const q = filter.query.trim().toLowerCase();
  if (q) {
    const haystack = [
      item.text,
      item.handle,
      item.authorName ?? "",
      item.quote?.text ?? "",
      item.quote?.handle ?? "",
      item.countries.map((c) => c.name).join(" "),
    ].join("\n").toLowerCase();
    if (!haystack.includes(q)) return false;
  }
  return true;
}

/** 只做过滤与保持原时间顺序，不重新编造排序。 */
export function filterXItems(
  items: readonly XFeedItem[],
  filter: XFilterState,
  readIds: ReadonlySet<string>,
  nowMs: number,
  bookmarkedIds?: ReadonlySet<string>,
): XFeedItem[] {
  return items.filter((item) => itemMatchesFilter(item, filter, readIds, nowMs, bookmarkedIds));
}

export function countActiveFilters(filter: XFilterState): number {
  let n = 0;
  if (filter.category !== "all") n++;
  if (filter.handle !== "all") n++;
  if (filter.time !== "all") n++;
  if (filter.unreadOnly) n++;
  if (filter.bookmarkedOnly) n++;
  if (filter.query.trim()) n++;
  return n;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

export function localDateKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export type XDateGroup = {
  key: string;
  title: string;
  subtitle: string;
  items: XFeedItem[];
};

/** 按原顺序按本地自然日分组；同日内保留接口返回的时间顺序。 */
export function groupXItemsByDate(items: readonly XFeedItem[], nowMs: number): XDateGroup[] {
  const groups = new Map<string, XFeedItem[]>();
  for (const item of items) {
    const ms = parseMs(item.createdAt);
    const key = ms === null ? "unknown" : localDateKey(ms);
    const bucket = groups.get(key);
    if (bucket) bucket.push(item);
    else groups.set(key, [item]);
  }
  const todayKey = localDateKey(nowMs);
  const yesterdayKey = localDateKey(nowMs - 24 * 3600_000);
  const nowDate = new Date(nowMs);
  const weekdays = ["日", "一", "二", "三", "四", "五", "六"];
  return Array.from(groups.entries()).map(([key, groupItems]) => {
    if (key === "unknown") return { key, title: "时间未知", subtitle: "原帖时间无法解析", items: groupItems };
    const [year, month, day] = key.split("-").map(Number);
    const d = new Date(nowMs);
    d.setHours(12, 0, 0, 0);
    const date = new Date(year, (month ?? 1) - 1, day ?? 1, 12, 0, 0, 0);
    const weekday = weekdays[date.getDay()] ?? "";
    const title = key === todayKey ? "今天" : key === yesterdayKey ? "昨天" : `${month}月${day}日`;
    const dateText = `${month}月${day}日 · 星期${weekday}`;
    const subtitle = key === todayKey || key === yesterdayKey
      ? dateText
      : year !== nowDate.getFullYear() ? `${year}年 · 星期${weekday}` : `星期${weekday}`;
    return { key, title, subtitle, items: groupItems };
  });
}

export function formatCardDateTime(iso: string | null | undefined): string {
  const ms = parseMs(iso);
  if (ms === null) return "—";
  const d = new Date(ms);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatFullDateTime(iso: string | null | undefined): string {
  const ms = parseMs(iso);
  if (ms === null) return "—";
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function formatRelativeTime(iso: string | null | undefined, nowMs: number): string {
  const ms = parseMs(iso);
  if (ms === null) return "—";
  const diff = nowMs - ms;
  if (diff < 60_000) return "刚刚";
  if (diff < 3600_000) return `${Math.max(1, Math.floor(diff / 60_000))} 分钟前`;
  if (diff < 24 * 3600_000) return `${Math.floor(diff / 3600_000)} 小时前`;
  return formatCardDateTime(iso);
}

export function formatLag(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `采集延迟 ${s}s`;
  if (s < 3600) return `采集延迟 ${Math.round(s / 60)} 分钟`;
  return `采集延迟 ${(s / 3600).toFixed(1)} 小时`;
}

export function formatMetricCount(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export function formatMetricValue(n: number | null | undefined): string {
  return n === null || n === undefined || !Number.isFinite(n) ? "—" : String(n);
}

/** 正文链接的友好展示：域名 + 截断路径；完整原始 URL 仍保存在 href/title/data-url。 */
export function friendlyUrlParts(url: string): { domain: string; path: string } {
  try {
    const parsed = new URL(url);
    const domain = parsed.hostname.replace(/^www\./i, "");
    const rawPath = `${parsed.pathname === "/" ? "" : parsed.pathname}${parsed.search}${parsed.hash}`;
    const path = rawPath.length > 26 ? `${rawPath.slice(0, 25).trimEnd()}…` : rawPath;
    return { domain: domain || url, path };
  } catch {
    return { domain: url, path: "" };
  }
}

export function friendlyUrlLabel(url: string): string {
  const { domain, path } = friendlyUrlParts(url);
  return `${domain}${path}`;
}

export function initialFor(name: string | null | undefined, handle: string | null | undefined): string {
  const source = (name?.trim() || handle?.trim() || "?").replace(/^@/, "");
  return Array.from(source)[0]?.toUpperCase() ?? "?";
}

export const X_READ_STORAGE_KEY = "polyglobe:x:read:v2";
export const X_BOOKMARK_STORAGE_KEY = "polyglobe:x:bookmarks:v2";

export function loadStoredIdSet(key: string): Set<string> {
  try {
    if (typeof window === "undefined") return new Set();
    const raw = window.localStorage.getItem(key);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is string => typeof v === "string").slice(-2000));
  } catch {
    return new Set();
  }
}

export function saveStoredIdSet(key: string, ids: ReadonlySet<string>): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(key, JSON.stringify(Array.from(ids).slice(-2000)));
  } catch {
    // localStorage 不可用时只影响本机已读/收藏记忆，不影响信息流阅读。
  }
}