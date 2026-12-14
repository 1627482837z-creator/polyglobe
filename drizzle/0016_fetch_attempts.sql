-- P0.2-1 失败路径留痕（加法迁移）：判定表记真实获取路径 JSON 数组
-- （primary/alternate:<域名>/summary），成功与失败判定都记；
-- 旧判定 fetch_attempts_json 为 null，不伪造历史路径。
-- 负缓存/熔断命中不回写此列，原始记录不被缓存命中覆盖。
ALTER TABLE article_verdicts ADD COLUMN fetch_attempts_json TEXT;
