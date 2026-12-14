-- 阶段3.3 verified-full 一周只读观察（加法迁移）：只记录五态分布与
-- verified-full 条目进出/状态变化，不改变判定、TTL 或质量门。
-- 旧代码忽略新表，回滚 revert 单提交即可，无需回滚数据库。
CREATE TABLE IF NOT EXISTS reader_observation_snapshots (
  version TEXT PRIMARY KEY,
  snapshot_at INTEGER NOT NULL,
  total INTEGER NOT NULL,
  counts_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reader_observation_items (
  item_key TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  title TEXT NOT NULL,
  source TEXT NOT NULL,
  current_state TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  last_change_at INTEGER NOT NULL,
  exited_at INTEGER,
  change_reason TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reader_observation_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  item_key TEXT NOT NULL,
  url TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT,
  reason TEXT NOT NULL
);
