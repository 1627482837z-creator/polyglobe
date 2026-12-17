/**
 * 热点发现 + 推荐理由（2026-12-10 加）。
 *
 * 现状前提（不要假装已有数据）：项目之前没有任何浏览量、点击、
 * 关键词数据，只有每小时刷新的各频道 Top 10 快照。所以本模块先采
 * 真实数据再算热点：
 *   A. 报道量：refreshNews 写快照成功时，把 items 逐条写入
 *      snapshot_history（只保留 48 小时）。
 *   B. 浏览量：前端点开单篇新闻时调 POST /api/track-view 记一次
 *      （只保留 48 小时，同一 URL 5 分钟内重复点只记一次）。
 * 上线初期数据不足时 /api/hot-topics 返回 []，前端明示“数据积累中”，
 * 绝不拿累计 Top 10 冒充突发热点。
 *
 * 关键词提取：不引新依赖、不装中文分词库。公开写在代码里的主题词典
 * （80 词，8 类）命中即打标签；同时把标题里引号/书名号内的短语作为
 * 候选关键词。词典优先，绝不谎称用了 NLP 分词。
 * GDELT 不参与热点源（云端调它全是 429）。
 */
import { gte, lt } from "drizzle-orm";
import { CHANNEL_MAP, CHANNELS } from "./channels";
import { db } from "./db";
import { normalizeUrl } from "./rss";
import { snapshotHistory, viewEvents, type NewsItem } from "./schema";

export type DB = typeof db;

/** 时间窗口（定死，写进报告）：近期 3 小时 vs 基线前 21 小时，共 24 小时。 */
export const HOT_RECENT_HOURS = 3;
export const HOT_BASELINE_HOURS = 21;
export const HOT_WINDOW_HOURS = HOT_RECENT_HOURS + HOT_BASELINE_HOURS;
/** 历史与浏览事件只保留 48 小时（Railway 免费盘只有 0.5GB，别无限涨）。 */
export const HOT_RETENTION_MS = 48 * 3600_000;
/** 突发门槛：近期计数 >=3 且突发分数 >=2 才算突发。 */
export const HOT_MIN_RECENT = 3;
export const HOT_MIN_SCORE = 2;
/** 热点列表取前 8 条。 */
export const HOT_LIMIT = 8;
/** 同一 URL 5 分钟内重复浏览只记一次。 */
export const VIEW_DEDUP_MS = 5 * 60_000;

export type TopicCategory =
  | "科技"
  | "经济"
  | "体育"
  | "娱乐"
  | "国际"
  | "军事"
  | "社会"
  | "健康";

/** 主题词典：80 词，8 类。term 是标题里要命中的词（中英文都有），
 *  英文词用词边界匹配（避免 "AI" 误命中 "said" 这类词内字母），
 *  中文词用子串匹配。 */
export const TOPIC_DICT: { term: string; topic: TopicCategory }[] = [
  // 科技 24
  { term: "AI", topic: "科技" },
  { term: "人工智能", topic: "科技" },
  { term: "芯片", topic: "科技" },
  { term: "半导体", topic: "科技" },
  { term: "机器人", topic: "科技" },
  { term: "量子", topic: "科技" },
  { term: "卫星", topic: "科技" },
  { term: "火箭", topic: "科技" },
  { term: "航天", topic: "科技" },
  { term: "5G", topic: "科技" },
  { term: "互联网", topic: "科技" },
  { term: "电动车", topic: "科技" },
  { term: "新能源", topic: "科技" },
  { term: "电池", topic: "科技" },
  { term: "苹果", topic: "科技" },
  { term: "微软", topic: "科技" },
  { term: "谷歌", topic: "科技" },
  { term: "英伟达", topic: "科技" },
  { term: "OpenAI", topic: "科技" },
  { term: "ChatGPT", topic: "科技" },
  { term: "大模型", topic: "科技" },
  { term: "算力", topic: "科技" },
  { term: "自动驾驶", topic: "科技" },
  { term: "无人机", topic: "科技" },
  // 经济 20
  { term: "股市", topic: "经济" },
  { term: "股票", topic: "经济" },
  { term: "利率", topic: "经济" },
  { term: "通胀", topic: "经济" },
  { term: "经济", topic: "经济" },
  { term: "GDP", topic: "经济" },
  { term: "贸易", topic: "经济" },
  { term: "关税", topic: "经济" },
  { term: "美元", topic: "经济" },
  { term: "黄金", topic: "经济" },
  { term: "油价", topic: "经济" },
  { term: "央行", topic: "经济" },
  { term: "美联储", topic: "经济" },
  { term: "降息", topic: "经济" },
  { term: "加息", topic: "经济" },
  { term: "投资", topic: "经济" },
  { term: "财政", topic: "经济" },
  { term: "消费", topic: "经济" },
  { term: "房地产", topic: "经济" },
  { term: "房价", topic: "经济" },
  // 体育 8
  { term: "足球", topic: "体育" },
  { term: "世界杯", topic: "体育" },
  { term: "篮球", topic: "体育" },
  { term: "NBA", topic: "体育" },
  { term: "奥运会", topic: "体育" },
  { term: "网球", topic: "体育" },
  { term: "马拉松", topic: "体育" },
  { term: "冠军", topic: "体育" },
  // 娱乐 8
  { term: "电影", topic: "娱乐" },
  { term: "音乐", topic: "娱乐" },
  { term: "演唱会", topic: "娱乐" },
  { term: "明星", topic: "娱乐" },
  { term: "综艺", topic: "娱乐" },
  { term: "游戏", topic: "娱乐" },
  { term: "票房", topic: "娱乐" },
  { term: "演员", topic: "娱乐" },
  // 国际 8
  { term: "联合国", topic: "国际" },
  { term: "峰会", topic: "国际" },
  { term: "外交", topic: "国际" },
  { term: "制裁", topic: "国际" },
  { term: "谈判", topic: "国际" },
  { term: "选举", topic: "国际" },
  { term: "总统", topic: "国际" },
  { term: "停火", topic: "国际" },
  // 军事 6
  { term: "军演", topic: "军事" },
  { term: "导弹", topic: "军事" },
  { term: "战机", topic: "军事" },
  { term: "航母", topic: "军事" },
  { term: "军队", topic: "军事" },
  { term: "国防", topic: "军事" },
  // 社会 3
  { term: "地震", topic: "社会" },
  { term: "洪水", topic: "社会" },
  { term: "台风", topic: "社会" },
  // 健康 3
  { term: "疫苗", topic: "健康" },
  { term: "癌症", topic: "健康" },
  { term: "医疗", topic: "健康" },
];

const TOPIC_BY_TERM = new Map(TOPIC_DICT.map((d) => [d.term, d.topic]));

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isAsciiWord(term: string): boolean {
  return /^[A-Za-z0-9]+$/.test(term);
}

/**
 * 标题提取关键词与主题（纯函数，导出供测试）：
 * keywords = 命中的词典词（按词典顺序）+ 引号/书名号内 2-12 字短语
 * （按出现顺序，词典词优先，已命中的不再重复）；topics = 命中词典词
 * 的类别（按首次出现顺序）。空标题返回空数组，不崩。
 */
export function extractTopics(title: string): {
  keywords: string[];
  topics: TopicCategory[];
} {
  if (!title || typeof title !== "string") return { keywords: [], topics: [] };
  const keywords: string[] = [];
  const topics: TopicCategory[] = [];
  for (const { term, topic } of TOPIC_DICT) {
    const hit = isAsciiWord(term)
      ? new RegExp(`\\b${escapeRegExp(term)}\\b`, "i").test(title)
      : title.includes(term);
    if (!hit) continue;
    if (!keywords.includes(term)) keywords.push(term);
    if (!topics.includes(topic)) topics.push(topic);
  }
  // 引号 / 书名号内的短语：2-12 字，纯数字、纯标点、已是词典词的不要。
  const quoted = title.match(/[“"《]([^”"》]{2,12})[”"》]/g) ?? [];
  for (const q of quoted) {
    const phrase = q.slice(1, -1).trim();
    if (!phrase || keywords.includes(phrase)) continue;
    if (/^[\d\s.,，。；：！？]+$/.test(phrase)) continue;
    keywords.push(phrase);
  }
  return { keywords, topics };
}

/** 词典词对应的类别（引号短语没有，返回 undefined）。 */
export function topicOfKeyword(keyword: string): TopicCategory | undefined {
  return TOPIC_BY_TERM.get(keyword);
}

/**
 * 突发分数（纯函数，导出供测试）：
 *   score = 近期小时均速 / 基线小时均速
 *         = ((recent+0.5)/recentHours) / ((baseline+0.5)/baselineHours)
 * 拉普拉斯平滑 +0.5 避免除零。累计总数不参与排序。
 * 例：近期 3 小时 12 次、基线 21 小时 2 次 → (12.5/3)/(2.5/21) ≈ 35。
 */
export function computeBurstScore(
  recentCount: number,
  baselineCount: number,
  recentHours: number = HOT_RECENT_HOURS,
  baselineHours: number = HOT_BASELINE_HOURS,
): number {
  const recent = Math.max(0, recentCount);
  const baseline = Math.max(0, baselineCount);
  return (recent + 0.5) / recentHours / ((baseline + 0.5) / baselineHours);
}

export function isBurst(recentCount: number, score: number): boolean {
  return recentCount >= HOT_MIN_RECENT && score >= HOT_MIN_SCORE;
}

export type ReasonKind = "views" | "coverage" | "warming";

export type ReasonInput = {
  /** 该热点关键词的首要主题类别（引号短语无类别时为空）。 */
  topic: string;
  /** 热点关键词（无类别时浏览理由按关键词表述）。 */
  keyword?: string;
  /** 该热点关键词在最近 3 小时内的真实浏览计数（本库，无用户标识）。 */
  viewCount: number;
  recentCount: number;
  baselineCount: number;
  channelCount: number;
  /** 涉及频道名（最多 3 个，按 CHANNELS 顺序）。 */
  channelNames: string[];
};

/**
 * 推荐理由（纯函数，导出供测试）：理由必须是算出来的，不许写死谎称个性化。
 * 优先级：浏览驱动（viewCount>=1）> 多频道同时出现（channelCount>=3）
 * > 快速升温。viewCount=0 时绝不用“你最近常看…”那句。
 */
export function buildReason(input: ReasonInput): {
  reason: string;
  reasonKind: ReasonKind;
} {
  if (input.viewCount >= 1 && (input.topic || input.keyword)) {
    return {
      reasonKind: "views",
      reason: input.topic
        ? `你最近 3 小时内看了 ${input.viewCount} 条${input.topic}类新闻`
        : `你最近 3 小时内看了 ${input.viewCount} 条「${input.keyword}」相关新闻`,
    };
  }
  if (input.channelCount >= 3) {
    return {
      reasonKind: "coverage",
      reason: `这条在${input.channelNames.join("、")}等 ${input.channelCount} 个频道同时出现`,
    };
  }
  return {
    reasonKind: "warming",
    reason: `最近 3 小时出现 ${input.recentCount} 次，之前 21 小时只有 ${input.baselineCount} 次，正在快速升温`,
  };
}

export type HotTopic = {
  keyword: string;
  /** 该关键词代表标题命中的主题类别（可能多个）。 */
  topics: TopicCategory[];
  /** 首要主题类别（用于浏览驱动理由；无类别时为空字符串）。 */
  topic: string;
  /** 突发分数（保留 2 位小数）。 */
  score: number;
  recentCount: number;
  baselineCount: number;
  channelCount: number;
  channelNames: string[];
  /** 该热点关键词最近 3 小时真实浏览计数（标题关键词命中）。 */
  viewCount: number;
  representativeTitle: string;
  representativeUrl: string;
  channelId: string;
  /** 阶段3.3 信号明细：近期窗口内参与媒体数（distinct source）。 */
  sourceCount: number;
  /** 阶段3.3 代表文章回连结果（enrichHotTopics 填充；未回连为 null）。 */
  representative: HotRepresentative | null;
  reason: string;
  reasonKind: ReasonKind;
};

function parseJsonArray(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** 刷新写快照成功后，把该频道 items 逐条记入历史（无关键词的标题不记，
 *  记了也进不了热点榜）。fetchedAt 是观测时间。 */
export async function recordSnapshotHistory(
  dbLike: DB,
  channelId: string,
  items: NewsItem[],
  fetchedAtMs: number,
): Promise<void> {
  const rows = items
    .map((it) => {
      const { keywords } = extractTopics(it.title ?? "");
      if (keywords.length === 0) return null;
      const pub = Date.parse(it.publishedAt ?? "");
      return {
        channelId,
        url: normalizeUrl(it.url),
        title: (it.title ?? "").slice(0, 200),
        source: (it.source ?? "").slice(0, 80),
        topicsJson: JSON.stringify(keywords),
        publishedAt: Number.isFinite(pub) ? pub : fetchedAtMs,
        createdAt: fetchedAtMs,
      };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null);
  if (rows.length === 0) return;
  await dbLike.insert(snapshotHistory).values(rows);
}

/** 记一次浏览：同一 URL 5 分钟内重复点只记一次。返回是否真的记入。 */
export async function recordView(
  dbLike: DB,
  channelId: string,
  url: string,
  title: string,
  nowMs: number = Date.now(),
): Promise<{ recorded: boolean }> {
  const norm = normalizeUrl(url);
  // 5 分钟窗口内同一 URL 只记一次（窗口内事件很少，JS 里比对 URL 即可）。
  const dup = await dbLike
    .select({ url: viewEvents.url })
    .from(viewEvents)
    .where(gte(viewEvents.createdAt, nowMs - VIEW_DEDUP_MS));
  if (dup.some((r) => normalizeUrl(r.url) === norm)) {
    return { recorded: false };
  }
  const { topics } = extractTopics(title);
  await dbLike.insert(viewEvents).values({
    channelId,
    url: norm,
    title: title.slice(0, 200),
    topicsJson: JSON.stringify(topics),
    createdAt: nowMs,
  });
  return { recorded: true };
}

/** 剪枝：删 48 小时前的历史与浏览事件（每次刷新后调一次）。 */
export async function pruneHotData(dbLike: DB, nowMs: number = Date.now()): Promise<void> {
  const cutoff = nowMs - HOT_RETENTION_MS;
  await dbLike.delete(snapshotHistory).where(lt(snapshotHistory.createdAt, cutoff));
  await dbLike.delete(viewEvents).where(lt(viewEvents.createdAt, cutoff));
}

/** 某主题最近 3 小时内的真实浏览计数（本库，无用户标识）。 */
export async function countTopicViews(
  dbLike: DB,
  topic: string,
  nowMs: number,
  visible?: Visible,
): Promise<number> {
  if (!topic) return 0;
  const rows = await dbLike
    .select()
    .from(viewEvents)
    .where(gte(viewEvents.createdAt, nowMs - HOT_RECENT_HOURS * 3600_000));
  return rows.filter((r) => (!visible || visible(r.channelId,r.url,r.title)) && parseJsonArray(r.topicsJson).includes(topic)).length;
}

/**
 * 某热点关键词最近 3 小时内的真实浏览计数（3.3-HF1）。
 * 根因修复：此前 viewCount 按主题类别统计，引号短语热点（如「隐形铠甲」）
 * 无类别（topic=""）时恒为 0，浏览明明已落库却聚合不到。
 * 口径：浏览事件标题提取的关键词包含该热点关键词即计一次；
 * 同一 URL 5 分钟内去重在 recordView 写入侧完成，窗口为最近 3 小时。
 * 旧事件靠已存 title 重新提取，无需迁移。
 */
export async function countKeywordViews(
  dbLike: DB,
  keyword: string,
  nowMs: number,
  visible?: Visible,
): Promise<number> {
  if (!keyword) return 0;
  const rows = await dbLike
    .select()
    .from(viewEvents)
    .where(gte(viewEvents.createdAt, nowMs - HOT_RECENT_HOURS * 3600_000));
  return rows.filter((r) => (!visible || visible(r.channelId,r.url,r.title)) && extractTopics(r.title).keywords.includes(keyword)).length;
}

/**
 * 热点列表：按关键词聚合 snapshot_history（最近 24 小时），
 * 近期 3 小时 vs 基线前 21 小时算突发分数，取前 8 条。
 * 无数据 / 无突发时返回 []（前端显示空态，不编假榜单）。
 */
type Visible = (channel:string,url:string,title:string,source?:string|null)=>boolean;
export async function getHotTopics(
  dbLike: DB = db,
  nowMs: number = Date.now(),
  visible?: Visible,
): Promise<HotTopic[]> {
  const windowStart = nowMs - HOT_WINDOW_HOURS * 3600_000;
  const recentStart = nowMs - HOT_RECENT_HOURS * 3600_000;
  const rows = await dbLike
    .select()
    .from(snapshotHistory)
    .where(gte(snapshotHistory.createdAt, windowStart));
  type Agg = {
    keyword: string;
    topics: TopicCategory[];
    recent: number;
    baseline: number;
    channels: Set<string>;
    sources: Set<string>;
    repTitle: string;
    repUrl: string;
    repChannel: string;
    repAt: number;
  };
  const byKeyword = new Map<string, Agg>();
  for (const row of rows) {
    if (visible && !visible(row.channelId,row.url,row.title,row.source)) continue;
    const keywords = parseJsonArray(row.topicsJson);
    const topics = keywords
      .map((k) => topicOfKeyword(k))
      .filter((t): t is TopicCategory => Boolean(t));
    for (const kw of keywords) {
      let agg = byKeyword.get(kw);
      if (!agg) {
        agg = {
          keyword: kw,
          topics: [...new Set(topics)],
          recent: 0,
          baseline: 0,
          channels: new Set(),
          sources: new Set(),
          repTitle: row.title,
          repUrl: row.url,
          repChannel: row.channelId,
          repAt: row.createdAt,
        };
        byKeyword.set(kw, agg);
      }
      if (row.createdAt >= recentStart) {
        agg.recent += 1;
        agg.channels.add(row.channelId);
        if (row.source) agg.sources.add(row.source);
        if (row.createdAt >= agg.repAt) {
          agg.repTitle = row.title;
          agg.repUrl = row.url;
          agg.repChannel = row.channelId;
          agg.repAt = row.createdAt;
        }
      } else {
        agg.baseline += 1;
      }
      for (const t of topics) if (!agg.topics.includes(t)) agg.topics.push(t);
    }
  }
  const scored: (Agg & { score: number })[] = [];
  for (const agg of byKeyword.values()) {
    const score = computeBurstScore(agg.recent, agg.baseline);
    if (!isBurst(agg.recent, score)) continue;
    scored.push({ ...agg, score });
  }
  scored.sort((a, b) => b.score - a.score || b.recent - a.recent);
  const out: HotTopic[] = [];
  for (const agg of scored.slice(0, HOT_LIMIT)) {
    const topic = agg.topics[0] ?? "";
    // 卡片「浏览 N 次」= 该热点关键词的浏览；理由文案的类别计数单独算，
    // 两者口径不同不混用（3.3-HF1）。
    const viewCount = await countKeywordViews(dbLike, agg.keyword, nowMs, visible);
    const categoryViewCount = topic ? await countTopicViews(dbLike, topic, nowMs, visible) : viewCount;
    const channelNames = CHANNELS.filter((c) => agg.channels.has(c.id))
      .slice(0, 3)
      .map((c) => c.name);
    const { reason, reasonKind } = buildReason({
      topic,
      keyword: agg.keyword,
      viewCount: categoryViewCount,
      recentCount: agg.recent,
      baselineCount: agg.baseline,
      channelCount: agg.channels.size,
      channelNames,
    });
    out.push({
      keyword: agg.keyword,
      topics: agg.topics,
      topic,
      score: Math.round(agg.score * 100) / 100,
      recentCount: agg.recent,
      baselineCount: agg.baseline,
      channelCount: agg.channels.size,
      channelNames,
      viewCount,
      representativeTitle: agg.repTitle,
      representativeUrl: agg.repUrl,
      channelId: agg.repChannel,
      sourceCount: agg.sources.size,
      representative: null,
      reason,
      reasonKind,
    });
  }
  // 分数相同时浏览多的排前面（不改变分数，只做平局排序）。
  out.sort((a, b) => b.score - a.score || b.viewCount - a.viewCount);
  return out;
}


/** 阶段3.3：热点代表文章回连真实条目。 */
export type HotRepresentative = {
  channelId: string;
  item: NewsItem;
  /** 真实原文地址；中转链接永不充当此字段，无真实地址为 null。 */
  realUrl: string | null;
  /** 可一次点击直达站内阅读（已回连且有真实地址）。 */
  direct: boolean;
  degradeReason: string | null;
};

function realUrlOf(item: NewsItem): string | null {
  for (const cand of [item.canonicalUrl, item.originalUrl, item.url]) {
    if (!cand) continue;
    try {
      const u = new URL(cand);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      if (u.hostname.toLowerCase().includes("news.google.com")) continue;
      return cand;
    } catch { continue; }
  }
  return null;
}

/**
 * 把热点代表链接回连到当前 globe-data 真实条目（纯函数供测试）：
 * 按归一化 url/googleNewsUrl/canonicalUrl/originalUrl/id 匹配，
 * 优先同频道、其次有真实地址者。回连不到或只有中转链接时
 * direct=false 并给出降级原因，绝不拿中转链接冒充原文直达。
 */
export function enrichHotTopics(
  topics: HotTopic[],
  channels: { id: string; items: NewsItem[] }[],
): HotTopic[] {
  return topics.map((t) => {
    const target = normalizeUrl(t.representativeUrl);
    const matches: { channelId: string; item: NewsItem }[] = [];
    for (const c of channels) for (const item of c.items) {
      const keys = [item.url, item.googleNewsUrl, item.canonicalUrl, item.originalUrl, item.id]
        .filter((x): x is string => Boolean(x)).map(normalizeUrl);
      if (keys.includes(target)) matches.push({ channelId: c.id, item });
    }
    if (matches.length === 0) {
      return { ...t, representative: null };
    }
    matches.sort((a, b) =>
      Number(b.channelId === t.channelId) - Number(a.channelId === t.channelId) ||
      Number(Boolean(realUrlOf(b.item))) - Number(Boolean(realUrlOf(a.item))));
    const m = matches[0];
    const realUrl = realUrlOf(m.item);
    return { ...t, representative: {
      channelId: m.channelId, item: m.item, realUrl,
      direct: realUrl !== null,
      degradeReason: realUrl ? null : "代表文章真实地址尚未解析，已打开所属频道",
    } };
  });
}

/** 频道名（理由里用），未知 id 原样返回。 */
export function channelName(channelId: string): string {
  return CHANNEL_MAP[channelId]?.name ?? channelId;
}
