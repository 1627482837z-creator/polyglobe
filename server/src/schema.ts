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

export type NewsItem = {
  rank: number;
  title: string;
  url: string;
  source: string;
  publishedAt: string;
};
