-- Additive. Old verdicts retain their original expiry.
ALTER TABLE article_verdicts ADD COLUMN failure_streak INTEGER NOT NULL DEFAULT 0;
ALTER TABLE article_verdicts ADD COLUMN retry_after_until INTEGER;
CREATE INDEX IF NOT EXISTS article_verdicts_retry_after ON article_verdicts(retry_after_until);
