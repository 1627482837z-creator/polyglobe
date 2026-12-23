/**
 * 模型请求回执（B1）。思路借鉴 AIHOT providers/receipts.ts（MIT），按 SQLite 重写：
 *   - logical_key = ai:<purpose>:<model>:<sha256(identity)>，同一逻辑请求重试复用该 key；
 *   - 每次真正发出的 HTTP 请求先落一行 pending 占位（attempt 1..n），拿到结果再结算；
 *   - 崩溃/断电残留的 pending 超过 unknownAfterMs（30 分钟）自动改判 unknown 放行；
 *   - 预算按 ai_calls 的 attempt 行数统计，重试不能绕过预算。
 */
import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";

export type CallState = "pending" | "ok" | "failed" | "unknown";

export type Receipt = {
  id: number;
  logicalKey: string;
  attempt: number;
};

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** 确定性 JSON 序列化（对象 key 排序），保证同一 identity 任意字段顺序都得到同一哈希。 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

/** identity 的规范哈希：输入是任意可 JSON 化的对象（不含任何前端不稳定字段）。 */
export function identityHash(identity: unknown): string {
  return sha256Hex(typeof identity === "string" ? identity : stableStringify(identity));
}

export function logicalKeyFor(parts: { purpose: string; model: string; identityHash: string }): string {
  return `ai:${parts.purpose}:${parts.model}:${parts.identityHash}`;
}

/** 下一个 attempt 号（ai_calls 中同 key 的最大 attempt + 1）。 */
export function nextAttemptNumber(sqlite: Database, logicalKey: string): number {
  const row = sqlite
    .query("SELECT COALESCE(MAX(attempt), 0) AS max_attempt FROM ai_calls WHERE logical_key = ?")
    .get(logicalKey) as { max_attempt: number } | null;
  return (row?.max_attempt ?? 0) + 1;
}

/** 先落占位行再发请求：state=pending。 */
export function startAttempt(
  sqlite: Database,
  input: { logicalKey: string; purpose: string; model: string; promptVersion: string; now: number },
): Receipt {
  const attempt = nextAttemptNumber(sqlite, input.logicalKey);
  const res = sqlite
    .query(
      `INSERT INTO ai_calls (logical_key, purpose, model, prompt_version, attempt, state, created_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
    )
    .run(input.logicalKey, input.purpose, input.model, input.promptVersion, attempt, input.now);
  return { id: Number(res.lastInsertRowid), logicalKey: input.logicalKey, attempt };
}

export type SettlePatch = {
  state: Exclude<CallState, "pending">;
  httpStatus?: number | null;
  errorKind?: string | null;
  latencyMs?: number | null;
  tokensIn?: number | null;
  tokensOut?: number | null;
  now: number;
};

export function settleAttempt(sqlite: Database, id: number, patch: SettlePatch): void {
  sqlite
    .query(
      `UPDATE ai_calls
          SET state = ?, http_status = ?, error_kind = ?, latency_ms = ?, tokens_in = ?, tokens_out = ?, settled_at = ?
        WHERE id = ?`,
    )
    .run(
      patch.state,
      patch.httpStatus ?? null,
      patch.errorKind ?? null,
      patch.latencyMs ?? null,
      patch.tokensIn ?? null,
      patch.tokensOut ?? null,
      patch.now,
      id,
    );
}

/** 把超时未结算的 pending 行改判 unknown（结果未知，自动放行），返回改动行数。 */
export function sweepUnknown(sqlite: Database, now: number, unknownAfterMs: number): number {
  const res = sqlite
    .query(
      `UPDATE ai_calls
          SET state = 'unknown', error_kind = COALESCE(error_kind, 'stale_pending'), settled_at = ?
        WHERE state = 'pending' AND created_at < ?`,
    )
    .run(now, now - unknownAfterMs);
  return Number(res.changes ?? 0);
}

/** 预算统计用：窗口内（created_at >= since）的 attempt 行数。 */
export function countAttemptsSince(sqlite: Database, since: number): number {
  const row = sqlite
    .query("SELECT COUNT(*) AS n FROM ai_calls WHERE created_at >= ?")
    .get(since) as { n: number } | null;
  return Number(row?.n ?? 0);
}