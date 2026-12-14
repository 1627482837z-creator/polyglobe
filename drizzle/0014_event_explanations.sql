-- 阶段2.1b 解释层落库（加法迁移）：逐句结构+被剔除句留痕+调用日志。
-- 开关 EXPLAIN_ENABLED 默认关、无 LLM key 时整层关闭，本表不写入；
-- 旧代码忽略新表，回滚 revert 单提交即可，无需回滚数据库。
CREATE TABLE IF NOT EXISTS event_explanations (
  event_key TEXT NOT NULL,
  material_hash TEXT NOT NULL,
  state TEXT NOT NULL,
  explanation_json TEXT,
  rejected_json TEXT NOT NULL,
  log_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (event_key, material_hash)
);
