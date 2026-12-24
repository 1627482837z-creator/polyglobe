/**
 * 预算熔断（B1）。语义对齐 AIHOT budgets（MIT）：per_minute / per_hour / per_day
 * 任一 <= 0 视为停用该服务；按 ai_calls 里已落库的 attempt 行数计数（固定窗口），
 * 所以重试也算数、并发也不会超发（并发 1 + 先落占位再请求）。
 */
import type { Database } from "bun:sqlite";
import { countAttemptsSince } from "./receipts";
import type { AiConfig, AiEnv } from "./config";

export type Budget = { perMinute: number; perHour: number; perDay: number };

export type BudgetDenied = { ok: false; window: "minute" | "hour" | "day"; retryAfterMs: number };
export type BudgetDecision = { ok: true } | BudgetDenied;

function envInt(env: AiEnv, name: string): number | null {
  const raw = env[name]?.trim();
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

/** 预算来源优先级：环境变量（显式设置）> ai_budgets 行 > 配置默认值。 */
export function getBudget(sqlite: Database, scope: string, cfg: AiConfig, env: AiEnv = process.env): Budget {
  const row = sqlite
    .query("SELECT per_minute, per_hour, per_day FROM ai_budgets WHERE scope = ?")
    .get(scope) as { per_minute: number; per_hour: number; per_day: number } | null;
  return {
    perMinute: envInt(env, "AI_BUDGET_PER_MINUTE") ?? row?.per_minute ?? cfg.budgetPerMinute,
    perHour: envInt(env, "AI_BUDGET_PER_HOUR") ?? row?.per_hour ?? cfg.budgetPerHour,
    perDay: envInt(env, "AI_BUDGET_PER_DAY") ?? row?.per_day ?? cfg.budgetPerDay,
  };
}

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

export function budgetCheck(sqlite: Database, budget: Budget, now: number): BudgetDecision {
  if (budget.perMinute <= 0 || budget.perHour <= 0 || budget.perDay <= 0) {
    // 停用：与 AIHOT 一致，任一窗口为 0 即停
    return { ok: false, window: "minute", retryAfterMs: MINUTE };
  }
  const minuteStart = Math.floor(now / MINUTE) * MINUTE;
  if (countAttemptsSince(sqlite, minuteStart) >= budget.perMinute) {
    return { ok: false, window: "minute", retryAfterMs: minuteStart + MINUTE - now };
  }
  const hourStart = Math.floor(now / HOUR) * HOUR;
  if (countAttemptsSince(sqlite, hourStart) >= budget.perHour) {
    return { ok: false, window: "hour", retryAfterMs: hourStart + HOUR - now };
  }
  const dayStart = Math.floor(now / DAY) * DAY;
  if (countAttemptsSince(sqlite, dayStart) >= budget.perDay) {
    return { ok: false, window: "day", retryAfterMs: dayStart + DAY - now };
  }
  return { ok: true };
}
/** X shares the existing global quota; every real provider attempt, including fallback, counts. */
export function xBudgetCheck(sqlite: Database, budget: Budget, now: number): BudgetDecision {
  for (const [window, cap, label] of [
    [HOUR, Math.min(8, Math.max(1, Math.floor(budget.perHour * 0.4))), "hour"],
    [DAY, Math.min(80, Math.max(1, Math.floor(budget.perDay * 0.4))), "day"],
  ] as const) {
    const start = Math.floor(now / window) * window;
    const used = sqlite.query("SELECT COUNT(*) AS n FROM ai_calls WHERE purpose = 'x_summary' AND created_at >= ?").get(start) as {n:number};
    if (used.n >= cap) return {ok:false, window:label, retryAfterMs:start+window-now};
  }
  return {ok:true};
}
