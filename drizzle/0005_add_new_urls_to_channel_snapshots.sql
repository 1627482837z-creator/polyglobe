-- 0005: 快照表增加未读新内容键列表（new_urls_json：归一化 URL 数组 JSON，默认 []）
ALTER TABLE `channel_snapshots` ADD COLUMN `new_urls_json` TEXT NOT NULL DEFAULT '[]';
