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

export type NewsItem = {
  rank: number;
  title: string;
  url: string;
  source: string;
  publishedAt: string;
  /**
   * 真实原文 URL（直连源条目才有；Google News 条目没有，url 仍是 CBMi 跳转链接）。
   * 站内阅读优先用 originalUrl，绝不拿 Google News 链接当原文。
   */
  originalUrl?: string;
  /** 同站 canonical（解析成功时才有） */
  canonicalUrl?: string;
  /** URL 来源：google-news=Google News 跳转；direct-rss/direct-jsonp/direct-html=媒体官方直连 */
  urlSource?: string;
  /** URL 状态：direct=直连可读；google-news-unresolvable=Google News 链接解不开；resolved/failed=解析结果 */
  urlStatus?: "direct" | "google-news-unresolvable" | "resolved" | "failed";
  /** 是否可在站内读到正文（直连源为 true） */
  readable?: boolean;
};
