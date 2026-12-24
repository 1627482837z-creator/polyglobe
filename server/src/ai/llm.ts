/**
 * AI 网关（B1）：一次 JSON 模式模型调用的完整生命周期。
 *
 *   无 key/禁用 → off（不发请求）
 *   缓存命中 → 直接返回（不计预算、不碰熔断）
 *   busy 冷却 / 熔断打开 → 诚实返回 unavailable（带 retryAfterSec）
 *   ai_budgets 预算 → 超限返回 budget（不发请求）
 *   并发闸门（默认并发 1、最小间隔 1.5s）
 *   ai_calls 先落 pending 占位（attempt 1..n）→ fetch（AbortSignal.timeout 25s，
 *   thinking:{type:"disabled"}，response_format json_object，temperature 0.2）
 *   → 结算回执 → 更新熔断状态 → 校验 JSON → 写 ai_cache
 *
 * 失败分类（对齐 AIHOT + B2 验收修正）：off | budget | busy | outage | unknown | refused | auth | unusable | other
 *   - 429 → busy（指数退避）
 *   - 5xx / 网络错误 / 超时 → outage（进入故障熔断；超时回执仍记 state=unknown，表示结果未知）
 *   - 401 → auth（鉴权失败）；403 → refused（权限不足）；两者都按被拒 Key 指纹暂停调用等待配置修复
 *   - off/budget/busy/outage/refused/auth 会让批量任务停批（stopsBatch）。
 */
import type { Database } from "bun:sqlite";
import type { z } from "zod";
import { aiConfig, type AiConfig, type AiEnv } from "./config";
import {
  authBlocked,
  circuitCheck,
  circuitOnAuthFailure,
  circuitOnBusy,
  circuitOnFailure,
  circuitOnSuccess,
  circuitTakeProbe,
  normalizeCircuitState,
  type CircuitState,
} from "./circuit";
import { budgetCheck, getBudget } from "./budget";
import { cacheGet, cacheKeyFor, cacheSet } from "./cache";
import { extractJson } from "./json";
import {
  identityHash,
  logicalKeyFor,
  settleAttempt,
  sha256Hex,
  startAttempt,
  sweepUnknown,
  type Receipt,
} from "./receipts";
import { AiGate, gateFor } from "./gate";

export type AiFailureKind =
  | "off"
  | "budget"
  | "busy"
  | "outage"
  | "unknown"
  | "refused"
  | "auth"
  | "unusable"
  | "other";

export type AiUsage = { promptTokens?: number; completionTokens?: number; totalTokens?: number };

export type AiCallOk<T> = {
  ok: true;
  data: T;
  cached: boolean;
  model: string;
  logicalKey: string;
  attempt: number | null;
  usage?: AiUsage;
};

export type AiCallFail = {
  ok: false;
  kind: AiFailureKind;
  retryAfterSec?: number;
  status?: number;
  logicalKey: string;
  message: string;
};

export type AiCallResult<T> = AiCallOk<T> | AiCallFail;

export type AiDeps = {
  env?: AiEnv;
  sqlite: Database;
  fetchFn?: typeof fetch;
  now?: () => number;
  gate?: AiGate;
  /** 仅测试用：跳过读缓存 */
  skipCache?: boolean;
};

export type ChatJsonOpts<S extends z.ZodType> = {
  /** 用途标签，进 logical_key 与回执，如 "selection" / "group_pair" / "briefing" */
  purpose: string;
  /** 可 JSON 化的输入身份（归一化后的新闻内容等）；不含任何前端不稳定字段 */
  identity: unknown;
  promptVersion: string;
  system: string;
  user: string;
  schema: S;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  cacheTtlMs?: number;
};

export const CIRCUIT_KEY = "model";

export function loadCircuit(sqlite: Database): CircuitState {
  const row = sqlite
    .query("SELECT state_json FROM ai_circuit WHERE key = ?")
    .get(CIRCUIT_KEY) as { state_json: string } | null;
  if (!row) return normalizeCircuitState(null);
  try {
    return normalizeCircuitState(JSON.parse(row.state_json));
  } catch {
    return normalizeCircuitState(null);
  }
}

export function saveCircuit(sqlite: Database, state: CircuitState, now: number): void {
  sqlite
    .query("INSERT OR REPLACE INTO ai_circuit (key, state_json, updated_at) VALUES (?, ?, ?)")
    .run(CIRCUIT_KEY, JSON.stringify(state), now);
}

/** 失败分类里会让批量任务立即停批的几类（对齐 AIHOT stopsBatchRun；refused/auth 停批等待配置修复）。 */
export function stopsBatch(kind: AiFailureKind): boolean {
  return (
    kind === "off" ||
    kind === "budget" ||
    kind === "busy" ||
    kind === "outage" ||
    kind === "refused" ||
    kind === "auth"
  );
}

/** 当前 API Key 的短指纹：用于把鉴权暂停绑定到"被拒的那把 Key"，换 Key 立即解除。 */
export function keyFingerprint(apiKey: string): string {
  return sha256Hex(apiKey).slice(0, 24);
}

/** 从智谱错误体里取错误码（1302 速率限制 / 1305 模型过载 等）。 */
export function extractApiCode(bodyText: string): string | null {
  try {
    const j = JSON.parse(bodyText) as { code?: unknown; error?: { code?: unknown } };
    const code = j?.code ?? j?.error?.code;
    return code === undefined || code === null ? null : String(code);
  } catch {
    return null;
  }
}

function usageFrom(raw: unknown): AiUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const promptTokens = num(u.prompt_tokens);
  const completionTokens = num(u.completion_tokens);
  const totalTokens = num(u.total_tokens);
  if (promptTokens === undefined && completionTokens === undefined && totalTokens === undefined) return undefined;
  return { promptTokens, completionTokens, totalTokens };
}

function isTimeoutError(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

/**
 * 发一次 JSON 模式模型调用。任何失败都返回 {ok:false, kind}，不抛异常（除数据库自身故障）。
 */
export async function aiChatJson<S extends z.ZodType>(
  opts: ChatJsonOpts<S>,
  deps: AiDeps,
): Promise<AiCallResult<z.infer<S>>> {
  const env = deps.env ?? process.env;
  const cfg: AiConfig = aiConfig(env);
  const nowFn = deps.now ?? Date.now;
  const model = cfg.model;
  const idHash = identityHash(opts.identity ?? "");
  const logicalKey = logicalKeyFor({ purpose: opts.purpose, model, identityHash: idHash });
  const temperature = opts.temperature ?? cfg.temperature;
  const maxTokens = opts.maxTokens ?? cfg.maxTokens;
  const ttlMs = opts.cacheTtlMs ?? cfg.cacheTtlMs;

  if (!cfg.enabled) {
    return { ok: false, kind: "off", logicalKey, message: "AI 未配置（缺少 AI_API_KEY 或 AI_ENABLED=false）" };
  }

  const t0 = nowFn();
  // 崩溃/断电残留的 pending 回执超过 30 分钟改判 unknown 放行
  sweepUnknown(deps.sqlite, t0, cfg.unknownAfterMs);

  // 缓存：命中不占预算、不碰熔断
  const cacheKey = cacheKeyFor({ promptVersion: opts.promptVersion, model, temperature, identityHash: idHash });
  if (!deps.skipCache) {
    const hit = cacheGet<unknown>(deps.sqlite, cacheKey, t0);
    if (hit !== null) {
      const parsed = opts.schema.safeParse(hit);
      if (parsed.success) {
        return { ok: true, data: parsed.data, cached: true, model, logicalKey, attempt: null };
      }
    }
  }

  const keyHash = keyFingerprint(cfg.apiKey);
  const checkAdmission = (started: number): AiCallFail | {ok:true;state:CircuitState;isProbe:boolean} => {
    // 熔断 / busy 冷却 / 鉴权暂停（鉴权优先：被拒的 Key 在暂停期内不再发请求）
    const state = loadCircuit(deps.sqlite);
    const auth = authBlocked(state, keyHash, started);
    if (auth.blocked) {
      return {
        ok: false,
        kind: auth.status === 401 ? "auth" : "refused",
        status: auth.status,
        retryAfterSec: Math.max(1, Math.ceil(auth.retryAfterMs / 1000)),
        logicalKey,
        message: `AI 鉴权失败（HTTP ${auth.status}），已暂停调用，等待修复配置`,
      };
    }
    const decision = circuitCheck(state, started);
    if (!decision.allow) {
      const retryAfterSec = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
      return {
        ok: false,
        kind: decision.kind,
        retryAfterSec,
        logicalKey,
        message: decision.kind === "busy" ? "模型限流冷却中" : "熔断打开中",
      };
    }
    // 预算（按 attempt 行数）
    const budget = getBudget(deps.sqlite, "global", cfg, env);
    const b = budgetCheck(deps.sqlite, budget, started);
    if (!b.ok) {
      return {
        ok: false,
        kind: "budget",
        retryAfterSec: Math.max(1, Math.ceil(b.retryAfterMs / 1000)),
        logicalKey,
        message: `预算已用尽（${b.window}）`,
      };
    }

    return {ok:true, state, isProbe:decision.probe};
  };
  // Fast rejection (including an active half-open probe) before queuing.
  const preflight=checkAdmission(t0);
  if(!preflight.ok) return preflight;

  // 并发闸门
  const gate =
    deps.gate ??
    gateFor(`${cfg.baseUrl}|${model}`, {
      maxConcurrency: cfg.maxConcurrency,
      minIntervalMs: cfg.minIntervalMs,
    });
  const release = await gate.acquire();
  let receipt: Receipt | null = null;
  try {
    const started = nowFn();
    // 在共享闸门内重新判断预算/熔断，避免新闻与 X 并行等待时超发。
    const admission=checkAdmission(started);
    if(!admission.ok) return admission;
    let state=admission.state;
    const isProbe=admission.isProbe;
    if (isProbe) {
      state = circuitTakeProbe(state, `probe-${started}`, started, cfg.probeLeaseMs);
      saveCircuit(deps.sqlite, state, started);
    }

    receipt = startAttempt(deps.sqlite, {
      logicalKey,
      purpose: opts.purpose,
      model,
      promptVersion: opts.promptVersion,
      now: started,
    });

    let res: Response;
    try {
      res = await (deps.fetchFn ?? fetch)(`${cfg.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: opts.system },
            { role: "user", content: opts.user },
          ],
          temperature,
          max_tokens: maxTokens,
          response_format: { type: "json_object" },
          thinking: { type: "disabled" },
          stream: false,
        }),
        signal: AbortSignal.timeout(opts.timeoutMs ?? cfg.timeoutMs),
      });
    } catch (err) {
      const at = nowFn();
      if (isTimeoutError(err)) {
        // 超时：结果未知（回执记 unknown/timeout），按 outage 计入故障熔断并停批
        settleAttempt(deps.sqlite, receipt.id, {
          state: "unknown",
          errorKind: "timeout",
          latencyMs: at - started,
          now: at,
        });
        state = circuitOnFailure(state, {
          probe: isProbe,
          now: at,
          windowMs: cfg.circuitWindowMs,
          limit: cfg.circuitFailureLimit,
          openMs: cfg.circuitOpenMs,
        });
        saveCircuit(deps.sqlite, state, at);
        return { ok: false, kind: "outage", logicalKey, message: "请求超时（结果未知），计入故障熔断" };
      }
      settleAttempt(deps.sqlite, receipt.id, {
        state: "failed",
        errorKind: "outage",
        latencyMs: at - started,
        now: at,
      });
      state = circuitOnFailure(state, {
        probe: isProbe,
        now: at,
        windowMs: cfg.circuitWindowMs,
        limit: cfg.circuitFailureLimit,
        openMs: cfg.circuitOpenMs,
      });
      saveCircuit(deps.sqlite, state, at);
      return { ok: false, kind: "outage", logicalKey, message: `网络错误：${String(err).slice(0, 160)}` };
    }

    const status = res.status;
    let bodyText = "";
    try {
      bodyText = await res.text();
    } catch {
      bodyText = "";
    }
    const at = nowFn();
    const latencyMs = at - started;

    if (status === 429) {
      const code = extractApiCode(bodyText);
      state = circuitOnBusy(state, {
        now: at,
        threshold: cfg.busyThreshold,
        baseMs: cfg.busyBaseMs,
        maxMs: cfg.busyMaxMs,
      });
      saveCircuit(deps.sqlite, state, at);
      settleAttempt(deps.sqlite, receipt.id, {
        state: "failed",
        httpStatus: 429,
        errorKind: code ? `busy_${code}` : "busy",
        latencyMs,
        now: at,
      });
      const retryAfterSec =
        state.busyUntil > at ? Math.max(1, Math.ceil((state.busyUntil - at) / 1000)) : undefined;
      return {
        ok: false,
        kind: "busy",
        status: 429,
        retryAfterSec,
        logicalKey,
        message: `HTTP 429${code ? ` code=${code}` : ""}`,
      };
    }

    if (status === 401 || status === 403) {
      // 401 鉴权失败 / 403 权限不足：独立分类，按 Key 指纹暂停等待配置修复；不计故障熔断、不计 busy
      const blockMs = cfg.authBlockMs;
      state = circuitOnAuthFailure(state, { keyHash: keyHash, status, now: at, blockMs });
      saveCircuit(deps.sqlite, state, at);
      settleAttempt(deps.sqlite, receipt.id, {
        state: "failed",
        httpStatus: status,
        errorKind: status === 401 ? "auth_error" : "refused",
        latencyMs,
        now: at,
      });
      return {
        ok: false,
        kind: status === 401 ? "auth" : "refused",
        status,
        retryAfterSec: Math.max(1, Math.ceil(blockMs / 1000)),
        logicalKey,
        message:
          status === 401
            ? "HTTP 401（鉴权失败：API Key 无效或未授权），暂停调用等待修复配置"
            : "HTTP 403（权限不足），暂停调用等待修复配置",
      };
    }

    if (status >= 500) {
      state = circuitOnFailure(state, {
        probe: isProbe,
        now: at,
        windowMs: cfg.circuitWindowMs,
        limit: cfg.circuitFailureLimit,
        openMs: cfg.circuitOpenMs,
      });
      saveCircuit(deps.sqlite, state, at);
      settleAttempt(deps.sqlite, receipt.id, {
        state: "failed",
        httpStatus: status,
        errorKind: "outage",
        latencyMs,
        now: at,
      });
      return { ok: false, kind: "outage", status, logicalKey, message: `HTTP ${status}` };
    }

    if (status < 200 || status >= 300) {
      settleAttempt(deps.sqlite, receipt.id, {
        state: "failed",
        httpStatus: status,
        errorKind: "other",
        latencyMs,
        now: at,
      });
      return { ok: false, kind: "other", status, logicalKey, message: `HTTP ${status}` };
    }

    let envelope: Record<string, unknown>;
    try {
      const parsed = JSON.parse(bodyText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not object");
      envelope = parsed as Record<string, unknown>;
    } catch {
      settleAttempt(deps.sqlite, receipt.id, {
        state: "failed",
        httpStatus: status,
        errorKind: "unusable",
        latencyMs,
        now: at,
      });
      return { ok: false, kind: "unusable", status, logicalKey, message: "响应体不是 JSON 对象" };
    }

    const choices = envelope.choices as Array<{ message?: { content?: unknown }; finish_reason?: string }> | undefined;
    const choice = Array.isArray(choices) ? choices[0] : undefined;
    const finish = choice?.finish_reason;
    const usage = usageFrom(envelope.usage);

    if (finish === "content_filter" || finish === "sensitive") {
      settleAttempt(deps.sqlite, receipt.id, {
        state: "failed",
        httpStatus: status,
        errorKind: "refused",
        latencyMs,
        tokensIn: usage?.promptTokens ?? null,
        tokensOut: usage?.completionTokens ?? null,
        now: at,
      });
      return { ok: false, kind: "refused", status, logicalKey, message: `finish_reason=${finish}` };
    }

    const content = typeof choice?.message?.content === "string" ? choice.message.content : "";
    let data: z.infer<S>;
    try {
      data = opts.schema.parse(extractJson(content));
    } catch (err) {
      // 输出不可用：记回执，不计熔断；返回 unusable 让上层决定是否重试（重试会算新 attempt）
      settleAttempt(deps.sqlite, receipt.id, {
        state: "failed",
        httpStatus: status,
        errorKind: "unusable",
        latencyMs,
        tokensIn: usage?.promptTokens ?? null,
        tokensOut: usage?.completionTokens ?? null,
        now: at,
      });
      return {
        ok: false,
        kind: "unusable",
        status,
        logicalKey,
        message: `模型输出不可用：${String(err).slice(0, 160)}`,
      };
    }

    settleAttempt(deps.sqlite, receipt.id, {
      state: "ok",
      httpStatus: status,
      latencyMs,
      tokensIn: usage?.promptTokens ?? null,
      tokensOut: usage?.completionTokens ?? null,
      now: at,
    });
    state = circuitOnSuccess(state);
    saveCircuit(deps.sqlite, state, at);
    if (!deps.skipCache) {
      cacheSet(deps.sqlite, {
        key: cacheKey,
        purpose: opts.purpose,
        promptVersion: opts.promptVersion,
        model,
        value: data,
        now: at,
        ttlMs,
      });
    }
    return { ok: true, data, cached: false, model, logicalKey, attempt: receipt.attempt, usage };
  } finally {
    release();
  }
}