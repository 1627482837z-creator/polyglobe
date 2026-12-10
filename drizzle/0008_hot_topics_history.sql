-- 0008: 热点发现数据（2026-12-10）
-- snapshot_history：每次刷新写快照时逐条写入，topics_json 存命中关键词数组，
-- created_at 是观测时间（写快照的 fetchedAt），突发窗口按它算。只保留 48 小时。
CREATE TABLE IF NOT EXISTS `snapshot_history` (
  `id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  `channel_id` TEXT NOT NULL,
  `url` TEXT NOT NULL,
  `title` TEXT NOT NULL,
  `source` TEXT NOT NULL DEFAULT '',
  `topics_json` TEXT NOT NULL DEFAULT '[]',
  `published_at` INTEGER NOT NULL,
  `created_at` INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS `snapshot_history_created_at_idx` ON `snapshot_history` (`created_at`);
CREATE INDEX IF NOT EXISTS `snapshot_history_channel_created_idx` ON `snapshot_history` (`channel_id`, `created_at`);
-- view_events：点开单篇新闻记一次浏览，topics_json 存命中主题类别数组，
-- 不存 IP、不登录、不存用户标识。同一 URL 5 分钟内重复点只记一次。只保留 48 小时。
CREATE TABLE IF NOT EXISTS `view_events` (
  `id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  `channel_id` TEXT NOT NULL,
  `url` TEXT NOT NULL,
  `title` TEXT NOT NULL,
  `topics_json` TEXT NOT NULL DEFAULT '[]',
  `created_at` INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS `view_events_created_at_idx` ON `view_events` (`created_at`);
CREATE INDEX IF NOT EXISTS `view_events_url_created_idx` ON `view_events` (`url`, `created_at`);
