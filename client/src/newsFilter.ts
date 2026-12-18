import { getReaderState, type NewsItem, type ReaderState } from "./api";

/** 阶段3.1 纯前端筛选：只决定展示集合，不触碰翻译队列、未读与浏览上报。 */
export type TimeFilter = "all" | "1h" | "6h" | "24h" | "date-only" | "uncertain";
export type DetailSort = "readable" | "rank" | "latest";
export type LinkKindFilter =
  | "all"
  | "direct-unverified"
  | "resolved"
  | "title-matched"
  | "verified"
  | "unresolvable";

export interface NewsFilter {
  time: TimeFilter;
  /** 小时筛选时是否主动包含 estimated/unknown/seen（默认不包含，但明示计数） */
  includeUncertain: boolean;
  /** 空数组 = 全部来源 */
  sources: string[];
  linkKind: LinkKindFilter;
  /** 空数组 = 全部五态 */
  states: ReaderState[];
  sort: DetailSort;
}

export const DEFAULT_NEWS_FILTER: NewsFilter = {
  time: "all",
  includeUncertain: false,
  sources: [],
  linkKind: "all",
  states: [],
  sort: "readable",
};

const TIME_FILTERS: TimeFilter[] = ["all", "1h", "6h", "24h", "date-only", "uncertain"];
const SORTS: DetailSort[] = ["readable", "rank", "latest"];
const LINK_KINDS: LinkKindFilter[] = [
  "all",
  "direct-unverified",
  "resolved",
  "title-matched",
  "verified",
  "unresolvable",
];
const STATES: ReaderState[] = [
  "verified-full",
  "summary-only",
  "verified-failed",
  "unverified",
  "publisher-only",
  "unresolvable",
];

/** 旧偏好/损坏偏好兼容：未知值一律落回默认，不报错、不制造筛选。 */
export function sanitizeNewsFilter(raw: unknown): NewsFilter {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_NEWS_FILTER };
  const r = raw as Record<string, unknown>;
  return {
    time: TIME_FILTERS.includes(r.time as TimeFilter) ? (r.time as TimeFilter) : "all",
    includeUncertain: r.includeUncertain === true,
    sources: Array.isArray(r.sources)
      ? [...new Set(r.sources.filter((s): s is string => typeof s === "string" && s.length > 0))]
      : [],
    linkKind: LINK_KINDS.includes(r.linkKind as LinkKindFilter)
      ? (r.linkKind as LinkKindFilter)
      : "all",
    states: Array.isArray(r.states)
      ? [...new Set(r.states.filter((s): s is ReaderState => STATES.includes(s as ReaderState)))]
      : [],
    sort: SORTS.includes(r.sort as DetailSort) ? (r.sort as DetailSort) : "readable",
  };
}

export type TimeGroup = "exact" | "date-only" | "uncertain";

/** 时间五类归组：只有 exact 有小时级精度；date-only 单独组；
 * estimated/unknown/seen/无 kind 均为不确定，不冒充精确时间。 */
export function timeGroup(item: Pick<NewsItem, "publishedAtKind">): TimeGroup {
  if (item.publishedAtKind === "exact") return "exact";
  if (item.publishedAtKind === "date-only") return "date-only";
  return "uncertain";
}

const HOUR_MS = 3600_000;

export function matchesTime(item: NewsItem, filter: NewsFilter, now: number): boolean {
  if (filter.time === "all") return true;
  const group = timeGroup(item);
  if (filter.time === "date-only") return group === "date-only";
  if (filter.time === "uncertain") return group === "uncertain";
  // 小时筛选：只有 exact 参与精确判断；不确定组仅用户主动包含时进入，
  // date-only 永不进入小时筛选（不制造时间精度）。
  if (group === "uncertain") return filter.includeUncertain;
  if (group !== "exact" || !item.publishedAt) return false;
  const t = Date.parse(item.publishedAt);
  if (Number.isNaN(t)) return false;
  const hours = filter.time === "1h" ? 1 : filter.time === "6h" ? 6 : 24;
  // 未来 exact（时钟差）不算“近 N 小时”已发布，避免负年龄冒充新鲜。
  return t <= now && now - t <= hours * HOUR_MS;
}

export interface FilterResult {
  items: NewsItem[];
  total: number;
  /** 小时筛选时被排除的时间不确定条数（明示，不静默删除） */
  uncertainExcluded: number;
  /** 小时筛选时被排除的仅有日期条数 */
  dateOnlyExcluded: number;
}

export function filterNews(items: NewsItem[], filter: NewsFilter, now = Date.now()): FilterResult {
  const hourFilter = filter.time === "1h" || filter.time === "6h" || filter.time === "24h";
  let uncertainExcluded = 0;
  let dateOnlyExcluded = 0;
  const out = items.filter((it) => {
    if (hourFilter) {
      const g = timeGroup(it);
      if (g === "uncertain" && !filter.includeUncertain) uncertainExcluded++;
      if (g === "date-only") dateOnlyExcluded++;
    }
    if (!matchesTime(it, filter, now)) return false;
    if (filter.sources.length > 0 && !filter.sources.includes(it.source)) return false;
    if (filter.linkKind !== "all" && it.linkKind !== filter.linkKind) return false;
    if (filter.states.length > 0 && !filter.states.includes(getReaderState(it))) return false;
    return true;
  });
  return { items: sortNews(out, filter.sort), total: items.length, uncertainExcluded, dateOnlyExcluded };
}

export function sortNews(items: NewsItem[], sort: DetailSort): NewsItem[] {
  if (sort === "rank") return [...items].sort((a, b) => a.rank - b.rank);
  if (sort === "latest") {
    // 最新：exact 时间降序；非 exact 沉底并按 rank，不给不确定时间编造顺序依据。
    const t = (it: NewsItem) =>
      it.publishedAtKind === "exact" && it.publishedAt ? Date.parse(it.publishedAt) : NaN;
    return [...items].sort((a, b) => {
      const ta = t(a);
      const tb = t(b);
      if (!Number.isNaN(ta) && !Number.isNaN(tb)) return tb - ta || a.rank - b.rank;
      if (!Number.isNaN(ta)) return -1;
      if (!Number.isNaN(tb)) return 1;
      return a.rank - b.rank;
    });
  }
  const tier = (it: NewsItem) => {
    const st = getReaderState(it);
    return st === "verified-full" ? 0 : st === "unverified" ? 1 : 2;
  };
  return [...items].sort((a, b) => tier(a) - tier(b) || a.rank - b.rank);
}

/** 本频道来源清单（distinct source + 条数），按条数降序、名称升序稳定排序。 */
export function sourceCounts(items: NewsItem[]): { source: string; count: number }[] {
  const map = new Map<string, number>();
  for (const it of items) map.set(it.source, (map.get(it.source) ?? 0) + 1);
  return [...map.entries()]
    .map(([source, count]) => ({ source, count }))
    .sort((a, b) => b.count - a.count || a.source.localeCompare(b.source));
}

/** 相对时间仅 exact；其余返回空串，调用方保持原诚实展示。 */
export function relativeTime(item: NewsItem, now = Date.now()): string {
  if (item.publishedAtKind !== "exact" || !item.publishedAt) return "";
  const t = Date.parse(item.publishedAt);
  if (Number.isNaN(t) || t > now) return "";
  const mins = Math.floor((now - t) / 60000);
  if (mins < 1) return "刚刚";
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

export function isFilterActive(filter: NewsFilter): boolean {
  return (
    filter.time !== "all" ||
    filter.sources.length > 0 ||
    filter.linkKind !== "all" ||
    filter.states.length > 0
  );
}
