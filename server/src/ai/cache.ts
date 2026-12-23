/**
 * 结果缓存（B1）：ai_cache 表，key = sha256(promptVersion|model|temperature|identityHash)。
 * 命中直接返回，不打网络、不占预算、不计熔断。
 */
import type { Database } from "bun:sqlite";
import { sha256Hex } from "./receipts";

export function cacheKeyFor(parts: {
  promptVersion: string;
  model: string;
  temperature: number;
  identityHash: string;
}): string {
  return sha256Hex(
    `${parts.promptVersion}|${parts.model}|${parts.temperature}|${parts.identityHash}`,
  );
}

export function cacheGet<T>(sqlite: Database, key: string, now: number): T | null {
  const row = sqlite
    .query("SELECT value_json, expires_at FROM ai_cache WHERE key = ?")
    .get(key) as { value_json: string; expires_at: number } | null;
  if (!row) return null;
  if (row.expires_at <= now) {
    sqlite.query("DELETE FROM ai_cache WHERE key = ?").run(key);
    return null;
  }
  try {
    return JSON.parse(row.value_json) as T;
  } catch {
    sqlite.query("DELETE FROM ai_cache WHERE key = ?").run(key);
    return null;
  }
}

export function cacheSet(
  sqlite: Database,
  input: {
    key: string;
    purpose: string;
    promptVersion: string;
    model: string;
    value: unknown;
    now: number;
    ttlMs: number;
  },
): void {
  if (input.ttlMs <= 0) return;
  sqlite
    .query(
      `INSERT OR REPLACE INTO ai_cache (key, purpose, prompt_version, model, value_json, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.key,
      input.purpose,
      input.promptVersion,
      input.model,
      JSON.stringify(input.value),
      input.now,
      input.now + input.ttlMs,
    );
}

/** 清理过期缓存行，返回删除数量。 */
export function purgeExpiredCache(sqlite: Database, now: number): number {
  const res = sqlite.query("DELETE FROM ai_cache WHERE expires_at <= ?").run(now);
  return Number(res.changes ?? 0);
}