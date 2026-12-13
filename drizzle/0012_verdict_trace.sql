-- 阶段1.3第二批 判定留痕（加法迁移）：只记录，不改变判定结果；
-- parser_version 仅留痕，不启用版本失效机制（观察期后另行授权）。
ALTER TABLE article_verdicts ADD COLUMN parser_version INTEGER;
ALTER TABLE article_verdicts ADD COLUMN extraction_strategy TEXT;
ALTER TABLE article_verdicts ADD COLUMN paragraphs INTEGER;
ALTER TABLE article_verdicts ADD COLUMN chars INTEGER;
ALTER TABLE article_verdicts ADD COLUMN title_score REAL;
ALTER TABLE article_verdicts ADD COLUMN final_domain TEXT;
