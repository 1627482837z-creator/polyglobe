-- 0001: 新闻快照基础表
CREATE TABLE IF NOT EXISTS `channel_snapshots` (
  `channel_id` TEXT PRIMARY KEY NOT NULL,
  `fetched_at` INTEGER NOT NULL,
  `items_json` TEXT NOT NULL
);
