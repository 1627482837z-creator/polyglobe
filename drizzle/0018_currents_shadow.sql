-- 0018: Currents API 影子源并行测试（2026-12-15）
-- currents_shadow：每小时刷新后影子拉取 cn/global/tech 三频道各记一行，
-- 只记录对比数据（条数/中文标题数/带图数/最新发布时间/平均发布时间差/标题列表），
-- 不参与页面新闻展示。只保留 7 天，写入时剪枝。
-- 编号说明：原编号 0010 与远程 0010_google_news_resolution.sql 撞号，
-- 2026-12-15 快进合并时改编为 0018；db.ts 按文件名排序逐个应用。
CREATE TABLE IF NOT EXISTS `currents_shadow` (
  `id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  `channel_id` TEXT NOT NULL,
  `item_count` INTEGER NOT NULL DEFAULT 0,
  `chinese_title_count` INTEGER NOT NULL DEFAULT 0,
  `image_count` INTEGER NOT NULL DEFAULT 0,
  `latest_published_at` INTEGER,
  `avg_age_minutes` REAL,
  `titles_json` TEXT NOT NULL DEFAULT '[]',
  `error` TEXT,
  `created_at` INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS `currents_shadow_created_at_idx` ON `currents_shadow` (`created_at`);
CREATE INDEX IF NOT EXISTS `currents_shadow_channel_created_idx` ON `currents_shadow` (`channel_id`, `created_at`);
