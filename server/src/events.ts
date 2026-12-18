/**
 * 阶段1.4 事件聚类（保守、分层、精确率优先）。
 *
 * L1 同一文章：归一化真实 URL 相同，或严格标题归一化相同且同源
 *   → 全站只保留一条（已验证全文优先、国家频道优先于 global），
 *   其余出现频道记入 alsoIn，可追溯、不静默消失。
 * L2 同一事件不同报道：同语言脚本、发布时间窗 ≤48h、标题核心词
 *   Jaccard ≥0.45 且共享词达下限、不同媒体 → 同一 eventId，
 *   条目全部保留，只做聚合标注，独立报道零删除。
 * L3 不确定：不聚类，宁可并列不可误并。
 *
 * 聚类只在列表下发时派生（纯函数），不写库：误聚类可单独解除
 * （改阈值/加排除后下一次下发即生效），回滚 revert 本提交即可。
 * 每事件保留聚类依据 eventBasis（命中边：媒体对 + 相似度 + 共享词），
 * eventSources 为参与媒体，用户可见。
 */
import type { NewsItem } from "./schema";
import { normalizeUrl } from "./rss";

export const EVENT_JACCARD_THRESHOLD = 0.45;
export const EVENT_WINDOW_MS = 48 * 3600_000;

export type ChannelItems = { channelId: string; items: NewsItem[] };

/** 真实原文归一化 URL；Google News 中转链接不算真实地址，返回 null。 */
export function realUrlKey(item: NewsItem): string | null {
  const raw = item.canonicalUrl || item.originalUrl;
  if (!raw) return null;
  let host = "";
  try {
    host = new URL(raw).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (host === "news.google.com" || host.endsWith(".news.google.com")) return null;
  return normalizeUrl(raw);
}

/** 严格标题归一化（L1 同源判定）：NFKC、小写、剥来源后缀、去标点空白。 */
export function strictTitleKey(title: string): string {
  const nfkc = title.normalize("NFKC").toLowerCase();
  const noSuffix = nfkc.replace(/\s+[-|—–]\s+[^-|—–]{1,40}$/, "").trim();
  return noSuffix.replace(/[\p{P}\p{S}\s丨]/gu, "");
}

function l1Key(item: NewsItem): string | null {
  const url = realUrlKey(item);
  if (url) return `url:${url}`;
  const t = strictTitleKey(item.title);
  if (t.length >= 8) return `title:${item.source.trim().toLowerCase()}:${t}`;
  return null;
}

const STATE_RANK: Record<string, number> = {
  "verified-full": 0,
  "summary-only": 1,
  unverified: 2,
  "verified-failed": 3,
  unresolvable: 4,
};

/** L1 保留优先级：已验证全文 > 仅摘要 > 待验证 > 失败；国家频道 > global；rank 小者。 */
function keepScore(channelId: string, item: NewsItem): number {
  // An expired membership must never displace a current link to the same story.
  if (item.historical) return 100000 + (channelId === "global" ? 1000 : 0) + item.rank;
  const state = STATE_RANK[item.readerState ?? "unverified"] ?? 2;
  return state * 10000 + (channelId === "global" ? 1000 : 0) + item.rank;
}

const STOP = new Set(
  "the a an and or of to in on for with as at by from is are was were be been after over amid says say said new live updates update para por con del los las una uno".split(" "),
);

/** 标题核心词：拉丁词（≥3 字母、去停用词）、CJK/假名/谚文二元组、阿拉伯词。 */
export function titleTokens(title: string): Set<string> {
  const t = title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+[-|—–]\s+[^-|—–]{1,40}$/, "");
  const out = new Set<string>();
  for (const w of t.match(/[a-z0-9]+/g) ?? []) {
    if (w.length >= 3 && !STOP.has(w)) out.add(w);
  }
  for (const run of t.match(/[一-鿿぀-ヿ가-힯]+/g) ?? []) {
    for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2));
  }
  for (const w of t.match(/[؀-ۿ]{3,}/g) ?? []) out.add(w);
  for (const w of t.match(/[Ѐ-ӿ]{3,}/g) ?? []) out.add(w);
  return out;
}

/** 语言脚本桶：跨脚本不聚类（跨语言同事件首版接受漏聚，标注为已知限制）。 */
export function scriptBucket(title: string): string {
  if (/[぀-ヿ]/.test(title)) return "ja";
  if (/[가-힯]/.test(title)) return "ko";
  if (/[一-鿿]/.test(title)) return "cjk";
  if (/[؀-ۿ]/.test(title)) return "ar";
  if (/[Ѐ-ӿ]/.test(title)) return "cy";
  return "lat";
}

export type EventEdge = {
  aSource: string;
  bSource: string;
  jaccard: number;
  shared: string[];
};

/** L2 命中判定：返回依据边或 null（L3 不聚类）。 */
export function eventEdge(a: NewsItem, b: NewsItem): EventEdge | null {
  if (!a.publishedAt || !b.publishedAt) return null;
  const dt = Math.abs(Date.parse(a.publishedAt) - Date.parse(b.publishedAt));
  if (!Number.isFinite(dt) || dt > EVENT_WINDOW_MS) return null;
  return compareEventTitles(a, b);
}

/** Title evidence alone never creates an event. Recent reader suggestions
 * can also use this comparison with an independent observation window. */
export function compareEventTitles(a: NewsItem, b: NewsItem): EventEdge | null {
  if (a.source.trim().toLowerCase() === b.source.trim().toLowerCase()) return null;
  if (scriptBucket(a.title) !== scriptBucket(b.title)) return null;
  const A = titleTokens(a.title);
  const B = titleTokens(b.title);
  if (A.size < 3 || B.size < 3) return null;
  const shared = [...A].filter((x) => B.has(x));
  const jaccard = shared.length / (A.size + B.size - shared.length);
  if (jaccard < EVENT_JACCARD_THRESHOLD) return null;
  // 共享词下限：防短标题偶然高重合误并
  const minShared = scriptBucket(a.title) === "cjk" ? 6 : 4;
  if (shared.length < minShared) return null;
  return {
    aSource: a.source,
    bSource: b.source,
    jaccard: Math.round(jaccard * 100) / 100,
    shared: shared.slice(0, 8),
  };
}

function hashId(parts: string[]): string {
  let h = 5381;
  const s = parts.slice().sort().join("\n");
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return `ev-${h.toString(16)}`;
}

type Entry = { channelId: string; item: NewsItem; index: number };

/**
 * 全站聚类派生：输入各频道条目（已叠加五态判定），输出同结构。
 * L1 重复条目被移除并记 alsoIn；L2 只标注不删。rank 按频道内重排。
 */
export function clusterChannels(channels: ChannelItems[]): ChannelItems[] {
  const entries: Entry[] = [];
  channels.forEach((c) =>
    c.items.forEach((item, index) => entries.push({ channelId: c.channelId, item, index })),
  );

  // ---- L1 ----
  const groups = new Map<string, Entry[]>();
  for (const e of entries) {
    const k = l1Key(e.item);
    if (!k) continue;
    const g = groups.get(k) ?? [];
    g.push(e);
    groups.set(k, g);
  }
  const removed = new Set<Entry>();
  const alsoIn = new Map<Entry, string[]>();
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const sorted = g.slice().sort((x, y) => keepScore(x.channelId, x.item) - keepScore(y.channelId, y.item));
    const keep = sorted[0];
    const others = [...new Set(sorted.slice(1).map((e) => e.channelId))].filter(
      (id) => id !== keep.channelId,
    );
    if (others.length) alsoIn.set(keep, others);
    for (const e of sorted.slice(1)) removed.add(e);
  }
  const kept = entries.filter((e) => !removed.has(e));

  // ---- L2（并查集，边依据全保留）----
  const parent = new Map<Entry, Entry>();
  const find = (e: Entry): Entry => {
    let r = e;
    while (parent.get(r) && parent.get(r) !== r) r = parent.get(r)!;
    return r;
  };
  for (const e of kept) parent.set(e, e);
  const edges: { a: Entry; b: Entry; edge: EventEdge }[] = [];
  for (let i = 0; i < kept.length; i++) {
    for (let j = i + 1; j < kept.length; j++) {
      const edge = eventEdge(kept[i].item, kept[j].item);
      if (!edge) continue;
      edges.push({ a: kept[i], b: kept[j], edge });
      const ra = find(kept[i]);
      const rb = find(kept[j]);
      if (ra !== rb) parent.set(ra, rb);
    }
  }
  const clusters = new Map<Entry, Entry[]>();
  for (const e of kept) {
    const r = find(e);
    const g = clusters.get(r) ?? [];
    g.push(e);
    clusters.set(r, g);
  }

  const annotated = new Map<Entry, NewsItem>();
  for (const g of clusters.values()) {
    if (g.length < 2) continue;
    const sources = [...new Set(g.map((e) => e.item.source))];
    const basis = edges
      .filter((x) => g.includes(x.a) && g.includes(x.b))
      .map(
        (x) =>
          `${x.edge.aSource}×${x.edge.bSource} 相似度${x.edge.jaccard} 共享词:${x.edge.shared.join("/")}`,
      )
      .join("；");
    const eventId = hashId(g.map((e) => realUrlKey(e.item) ?? `${e.channelId}:${e.item.title}`));
    for (const e of g) {
      annotated.set(e, {
        ...e.item,
        eventId,
        eventSize: sources.length,
        eventSources: sources,
        eventBasis: basis,
      });
    }
  }

  return channels.map((c) => {
    const items = kept
      .filter((e) => e.channelId === c.channelId)
      .sort((a, b) => a.index - b.index)
      .map((e, i) => {
        const base = annotated.get(e) ?? e.item;
        const also = alsoIn.get(e);
        return {
          ...base,
          rank: i + 1,
          ...(also ? { alsoIn: also } : {}),
        };
      });
    return { channelId: c.channelId, items };
  });
}
