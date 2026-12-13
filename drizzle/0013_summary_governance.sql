-- 阶段1.3第三批 摘要治理（加法迁移）：
-- feed_bodies 记 summary_kind（rss-description/rss-content，旧行 null 不伪造）；
-- article_verdicts 记 summary_qualified（全文失败但有合格摘要=1，summary-only 回写）
-- 与 summary_kind。旧判定 null=未回写摘要状态，不伪造历史数据。
ALTER TABLE feed_bodies ADD COLUMN summary_kind TEXT;
ALTER TABLE article_verdicts ADD COLUMN summary_qualified INTEGER;
ALTER TABLE article_verdicts ADD COLUMN summary_kind TEXT;
