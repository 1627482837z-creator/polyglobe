-- 正文抓取判定（2026-12-13 修复 B）：失败回写 + 负缓存。
-- 独立于频道快照存储，刷新覆盖条目后下发时按 URL 叠加判定。
CREATE TABLE IF NOT EXISTS article_verdicts (
  url_key TEXT PRIMARY KEY,
  canonical_url TEXT,
  verdict TEXT NOT NULL,
  category TEXT,
  http_status INTEGER,
  reason TEXT,
  checked_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_article_verdicts_expires ON article_verdicts (expires_at);
