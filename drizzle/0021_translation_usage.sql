-- 官方翻译源月度字符记账（2026-12-19 火山机器翻译保底接入）：
-- 火山文本翻译每月前 200 万字符免费、超出后付费，本地预留式记账
-- 到 180 万字符（90%）硬停该源，绝不超额扣费；month 为
-- Asia/Shanghai 自然月 YYYY-MM，跨月新行自动重置。
CREATE TABLE translation_usage (
  provider TEXT NOT NULL,
  month TEXT NOT NULL,
  chars INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, month)
);
