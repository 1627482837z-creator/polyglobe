import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** 频道新闻快照：每频道当前 Top 10 头条（items_json 为 JSON 数组）。 */
export const channelSnapshots = sqliteTable("channel_snapshots", {
  channelId: text("channel_id").primaryKey(),
  fetchedAt: integer("fetched_at").notNull(),
  itemsJson: text("items_json").notNull(),
  hasNew: integer("has_new").notNull().default(0),
  /** 未读新内容键列表：归一化 URL 数组 JSON；读后清空，刷新时粘住未读项。 */
  newUrlsJson: text("new_urls_json").notNull().default("[]"),
});

/** ISS 两行轨道根数缓存，id 固定为 1。 */
export const tleCache = sqliteTable("tle_cache", {
  id: integer("id").primaryKey(),
  line1: text("line1").notNull(),
  line2: text("line2").notNull(),
  fetchedAt: integer("fetched_at").notNull(),
});

/** 翻译缓存，(item_key, lang) 复合主键。 */
export const translations = sqliteTable(
  "translations",
  {
    itemKey: text("item_key").notNull(),
    lang: text("lang").notNull(),
    translatedText: text("translated_text").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.itemKey, t.lang] })],
);

/** URL 解析记录：一次解析一个 URL，记规范地址、来源与状态（2026-12-10 加）。 */
export const urlResolutions = sqliteTable("url_resolutions", {
  urlKey: text("url_key").primaryKey(),
  canonicalUrl: text("canonical_url"),
  source: text("source"),
  status: text("status").notNull(),
  failureCode: text("failure_code"),
  resolvedAt: integer("resolved_at").notNull(),
});

/**
 * 热点发现历史（2026-12-10 加）：每次刷新成功写快照时，把该频道 items
 * 逐条写入（只保留最近 48 小时，刷新时剪枝）。topics_json 存该标题命中
 * 的关键词数组（词典词 + 引号短语），供 /api/hot-topics 按 3 小时 vs
 * 前 21 小时算突发分数。无历史表之前只有最新一份快照，算不出“突然变热”。
 */
export const snapshotHistory = sqliteTable("snapshot_history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  channelId: text("channel_id").notNull(),
  url: text("url").notNull(),
  title: text("title").notNull(),
  source: text("source").notNull().default(""),
  topicsJson: text("topics_json").notNull().default("[]"),
  /** 该条新闻的发布时间（毫秒）；算不出时用写快照的时间。 */
  publishedAt: integer("published_at").notNull(),
  /** 观测时间 = 写快照的 fetchedAt（毫秒），突发窗口按它算。 */
  createdAt: integer("created_at").notNull(),
});

/**
 * 浏览事件（2026-12-10 加）：用户点开单篇新闻时记一次。只存 channel_id /
 * url / title / topics_json（命中主题类别数组）/ created_at，不存 IP、
 * 不登录、不存任何用户标识。同一 URL 5 分钟内重复点只记一次。
 * 只保留最近 48 小时，刷新时剪枝。
 */
export const viewEvents = sqliteTable("view_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  channelId: text("channel_id").notNull(),
  url: text("url").notNull(),
  title: text("title").notNull(),
  topicsJson: text("topics_json").notNull().default("[]"),
  createdAt: integer("created_at").notNull(),
});

/** 正文翻译缓存，(article_key, lang) 复合主键；translated_json 为译文段落 JSON 数组。 */
export const articleTranslations = sqliteTable(
  "article_translations",
  {
    articleKey: text("article_key").notNull(),
    lang: text("lang").notNull(),
    translatedJson: text("translated_json").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.articleKey, t.lang] })],
);

export type NewsItem = {
  /** 稳定 id：归一化后的原文/跳转 URL */
  id?: string;
  rank: number;
  title: string;
  url: string;
  source: string;
  publishedAt: string;
  /**
   * 真实原文 URL（直连源条目才有；Google News 条目没有，url 仍是 CBMi 跳转链接）。
   * 站内阅读优先用 canonicalUrl，其次 originalUrl，绝不拿 Google News 链接当原文。
   */
  originalUrl?: string;
  /** 同站 canonical（解析成功时才有） */
  canonicalUrl?: string;
  /** URL 来源：google-news=Google News 跳转；direct-rss/direct-jsonp/direct-html=媒体官方直连 */
  urlSource?: string;
  /** URL 状态：direct=直连可读；google-news-unresolvable=Google News 链接解不开；resolved/failed=解析结果；
   * title-matched=Google News 条目靠标题匹配补上了直连源原文链接（可读，但不是原生直连条目） */
  urlStatus?: "direct" | "google-news-unresolvable" | "resolved" | "failed" | "title-matched";
  /** 是否可在站内读到正文（直连源为 true） */
  readable?: boolean;
  /** 每篇文章独立的阅读状态（与 readable 同义的显式字段） */
  readerStatus?: "readable" | "google-news-unresolvable" | "unknown";
  articleReadable?: boolean;
  /** 服务端临时字段：feed 全文 HTML（仅 feedBodyFallback 源），落库后剥离，永不下发 */
  feedBodyHtml?: string;
  feedDescriptionLength?: number;
  feedBodyFallback?: boolean;
};

/** feed 全文兜底正文（2026-12-11 th 遗留）：正文页对生产出口 403、
 * 但官方 RSS 带 content:encoded 全文的源，刷新时清洗落库，站内阅读按
 * 归一化 URL 反查。只存清洗后纯文本段落，不存原始 HTML。 */
export const feedBodies = sqliteTable("feed_bodies", {
  urlKey: text("url_key").primaryKey(),
  title: text("title").notNull(),
  source: text("source").notNull(),
  paragraphsJson: text("paragraphs_json").notNull(),
  imagesJson: text("images_json").notNull().default("[]"),
  fetchedAt: integer("fetched_at").notNull(),
});
