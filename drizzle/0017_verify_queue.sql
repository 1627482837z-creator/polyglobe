-- P0.2-2 后台验证队列（加法迁移）：判定来源归因 + 持久化派发事件。
-- verdict_origin: user=用户主动触发的实际抓取 / queue=后台队列触发 /
-- null=历史记录或来源无法确认。旧记录保持 null，不回填不猜测。
-- Singleflight 合并时以真正发起底层网络请求的一方为来源。
ALTER TABLE article_verdicts ADD COLUMN verdict_origin TEXT;
-- 持久化派发事件：队列真实派发且 attempts 命中 primary/alternate 时落一条，
-- 用于滚动预算（150/h、1500/日）重启恢复，24h 滚动清理。
-- verdict_origin 只做归因，预算恢复以本表为准（用户覆盖判定不漏计）。
CREATE TABLE IF NOT EXISTS verify_dispatch_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dispatched_at INTEGER NOT NULL,
  task_key TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_verify_dispatch_at ON verify_dispatch_events (dispatched_at);
