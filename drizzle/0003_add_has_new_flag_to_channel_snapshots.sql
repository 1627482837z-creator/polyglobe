-- 0003: 快照表增加 has_new 新内容标记（0=无新内容，1=有新内容）
ALTER TABLE `channel_snapshots` ADD COLUMN `has_new` INTEGER NOT NULL DEFAULT 0;
