-- 0007: 正文翻译缓存（2026-12-10 翻译范围收窄新增）
-- 一篇文章一个 key（URL 归一化后 SHA-256 前 24 位），整篇译文以 JSON 数组存 translated_json；
-- 与标题缓存 translations 分开表，避免刷新剪枝（按快照标题键删）误删正文译文。
CREATE TABLE IF NOT EXISTS `article_translations` (
  `article_key` TEXT NOT NULL,
  `lang` TEXT NOT NULL,
  `translated_json` TEXT NOT NULL,
  `created_at` INTEGER NOT NULL,
  PRIMARY KEY (`article_key`, `lang`)
);
