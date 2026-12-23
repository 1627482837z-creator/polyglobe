-- AI 精选层基础设施（2026-12-23，B1）：全部为加法表，不改既有表。
-- 回执/预算/熔断思路借鉴 AIHOT（MIT，Copyright (c) 2026 数字生命卡兹克，
-- 见仓库根 THIRD-PARTY-NOTICES.md），按 SQLite 与本项目字段重写。
--
-- 一次"逻辑请求"= logical_key（service:purpose:model:sha256(identity)）；每次真正
-- 发出的 HTTP 请求是一行 ai_calls（attempt 1..n）。预算按 attempt 计数，重试不能
-- 绕过预算；崩溃残留的 pending 超过 30 分钟视为 unknown 自动放行。

CREATE TABLE IF NOT EXISTS ai_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  logical_key TEXT NOT NULL,
  purpose TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_version TEXT NOT NULL DEFAULT '',
  attempt INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'ok', 'failed', 'unknown')),
  http_status INTEGER,
  error_kind TEXT,
  latency_ms INTEGER,
  tokens_in INTEGER,
  tokens_out INTEGER,
  created_at INTEGER NOT NULL,
  settled_at INTEGER,
  UNIQUE (logical_key, attempt)
);
CREATE INDEX IF NOT EXISTS ai_calls_state_idx ON ai_calls (state, created_at);
CREATE INDEX IF NOT EXISTS ai_calls_created_idx ON ai_calls (created_at);

-- 原文结果缓存：key = sha256(promptVersion|model|temperature|sha256(identity))
CREATE TABLE IF NOT EXISTS ai_cache (
  key TEXT PRIMARY KEY,
  purpose TEXT NOT NULL DEFAULT '',
  prompt_version TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  value_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ai_cache_expires_idx ON ai_cache (expires_at);

-- 新闻分析结果（B2 写入，/api/ai/selection 只读）
CREATE TABLE IF NOT EXISTS ai_analyses (
  item_key TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  source_tier INTEGER NOT NULL DEFAULT 2,
  content_hash TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  score INTEGER NOT NULL DEFAULT 0,
  selected INTEGER NOT NULL DEFAULT 0,
  title_zh TEXT NOT NULL DEFAULT '',
  summary_zh TEXT NOT NULL DEFAULT '',
  reason_zh TEXT NOT NULL DEFAULT '',
  countries_json TEXT NOT NULL DEFAULT '[]',
  evidence_json TEXT NOT NULL DEFAULT '[]',
  prompt_version TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  analyzed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ai_analyses_selected_idx ON ai_analyses (selected, score);

-- 语义事件卡（B3 写入，/api/ai/hot 只读）
CREATE TABLE IF NOT EXISTS ai_events (
  event_key TEXT PRIMARY KEY,
  title_zh TEXT NOT NULL DEFAULT '',
  summary_zh TEXT NOT NULL DEFAULT '',
  heat REAL NOT NULL DEFAULT 0,
  participants INTEGER NOT NULL DEFAULT 0,
  item_keys_json TEXT NOT NULL DEFAULT '[]',
  countries_json TEXT NOT NULL DEFAULT '[]',
  window_end INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 国家 AI 简报（B4 写入，/api/ai/briefing/:iso 只读）
CREATE TABLE IF NOT EXISTS ai_briefings (
  iso TEXT PRIMARY KEY,
  as_of TEXT NOT NULL DEFAULT '',
  brief_zh TEXT NOT NULL DEFAULT '',
  stats_json TEXT NOT NULL DEFAULT '{}',
  model TEXT NOT NULL DEFAULT '',
  prompt_version TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

-- 预算熔断：任一窗口 <= 0 视为停用该服务（与 AIHOT 语义一致）。
CREATE TABLE IF NOT EXISTS ai_budgets (
  scope TEXT PRIMARY KEY,
  per_minute INTEGER NOT NULL DEFAULT 0,
  per_hour INTEGER NOT NULL DEFAULT 0,
  per_day INTEGER NOT NULL DEFAULT 0
);

-- 熔断状态持久化（进程重启后不丢冷却）：key='model' 一行。
CREATE TABLE IF NOT EXISTS ai_circuit (
  key TEXT PRIMARY KEY,
  state_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 默认预算（智谱免费档：无日上限但限并发，这里按低水位保守设；可用
-- AI_BUDGET_PER_MINUTE / AI_BUDGET_PER_HOUR / AI_BUDGET_PER_DAY 覆盖，0=停用）
INSERT OR IGNORE INTO ai_budgets (scope, per_minute, per_hour, per_day)
VALUES ('global', 2, 20, 200);