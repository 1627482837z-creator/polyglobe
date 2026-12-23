/**
 * B1 单测：AI 网关（回执/预算/熔断/缓存/闸门/JSON 容错）。
 * 全部用内存 SQLite + mock fetch，不打真实网络、不读 .env。
 */
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  aiChatJson,
  extractApiCode,
  loadCircuit,
  saveCircuit,
  stopsBatch,
  type AiDeps,
} from "./llm";
import { AiGate } from "./gate";
import {
  circuitCheck,
  circuitOnBusy,
  circuitOnFailure,
  circuitOnSuccess,
  circuitTakeProbe,
  closedCircuitState,
  normalizeCircuitState,
} from "./circuit";
import { cacheGet, cacheKeyFor, cacheSet, purgeExpiredCache } from "./cache";
import { getBudget, budgetCheck } from "./budget";
import { extractJson, escapeControlCharsInStrings, ModelOutputError } from "./json";
import { identityHash, logicalKeyFor, stableStringify, sweepUnknown, countAttemptsSince } from "./receipts";
import { aiConfig } from "./config";

// ---------- helpers ----------
function memDb(): Database {
  const db = new Database(":memory:");
  const sql = readFileSync(join(import.meta.dir, "../../../drizzle/0022_ai_intel.sql"), "utf-8");
  db.exec(sql);
  return db;
}

const BASE_ENV: Record<string, string | undefined> = {
  AI_API_KEY: "test-key-not-real",
  AI_API_BASE: "https://glm.test/api/paas/v4",
  AI_MODEL: "glm-4.7-flash",
  AI_MIN_INTERVAL_MS: "0",
  AI_BUDGET_PER_MINUTE: "1000",
  AI_BUDGET_PER_HOUR: "10000",
  AI_BUDGET_PER_DAY: "100000",
};

const ScoreSchema = z.object({ score: z.number().int().min(0).max(100) });

type FetchCall = { url: string; init: RequestInit; body: Record<string, unknown> };

function okResponse(content: unknown, usage = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 }): Response {
  const text = typeof content === "string" ? content : JSON.stringify(content);
  return new Response(
    JSON.stringify({ choices: [{ message: { content: text }, finish_reason: "stop" }], usage }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function statusResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function mockFetch(responses: (() => Response)[]): { fn: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  let i = 0;
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ url: String(url), init: init ?? {}, body });
    const make = responses[Math.min(i, responses.length - 1)];
    i++;
    return make();
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const T0 = 1_700_000_000_000; // 固定时钟起点（避免依赖真实时间）

function deps(db: Database, fn: typeof fetch, extra: Partial<AiDeps> = {}): AiDeps {
  return { sqlite: db, fetchFn: fn, env: BASE_ENV, ...extra };
}

const callOpts = {
  purpose: "selection",
  identity: { itemKey: "cn|https://example.com/a", title: "测试标题" },
  promptVersion: "t1",
  system: "你是测试",
  user: "打分",
  schema: ScoreSchema,
};

// ---------- JSON 容错 ----------
describe("json 容错（extractJson）", () => {
  test("剥 ```json 围栏并取首尾大括号", () => {
    expect(extractJson('```json\n{"score": 80}\n```')).toEqual({ score: 80 });
    expect(extractJson('前缀 {"score": 5} 后缀')).toEqual({ score: 5 });
  });
  test("字符串内裸换行/制表符自动转义", () => {
    const raw = '{"summary": "第一行\n第二行\t制表"}';
    expect(extractJson(raw)).toEqual({ summary: "第一行\n第二行\t制表" });
    expect(escapeControlCharsInStrings('{"a":"b\nc"}')).toBe('{"a":"b\\nc"}');
  });
  test("没有 JSON 对象抛 ModelOutputError", () => {
    expect(() => extractJson("完全不是 JSON")).toThrow(ModelOutputError);
  });
});

// ---------- 身份哈希 / 回执 key ----------
describe("identity 哈希与 logical_key", () => {
  test("字段顺序无关的确定性哈希", () => {
    const a = identityHash({ a: 1, b: { c: 2, d: [1, 2] } });
    const b = identityHash({ b: { d: [1, 2], c: 2 }, a: 1 });
    expect(a).toBe(b);
    expect(a).toHaveLength(64);
    expect(stableStringify({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });
  test("logicalKey 形如 ai:purpose:model:sha256", () => {
    const k = logicalKeyFor({ purpose: "selection", model: "glm-4.7-flash", identityHash: identityHash({ x: 1 }) });
    expect(k.startsWith("ai:selection:glm-4.7-flash:")).toBe(true);
    expect(k.split(":").pop()).toHaveLength(64);
  });
});

// ---------- 成功路径 / 请求规范 / 缓存 ----------
describe("aiChatJson 成功路径", () => {
  test("200 → ok：请求体含 thinking disabled / json_object / temperature 0.2；回执 ok；写缓存；二次命中缓存不发请求", async () => {
    const db = memDb();
    let clock = T0;
    const { fn, calls } = mockFetch([() => okResponse({ score: 88 })]);
    const d = deps(db, fn, { now: () => clock });

    const r1 = await aiChatJson(callOpts, d);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.data).toEqual({ score: 88 });
    expect(r1.cached).toBe(false);
    expect(r1.attempt).toBe(1);
    expect(r1.usage).toEqual({ promptTokens: 120, completionTokens: 30, totalTokens: 150 });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://glm.test/api/paas/v4/chat/completions");
    expect(calls[0]!.body.model).toBe("glm-4.7-flash");
    expect(calls[0]!.body.temperature).toBe(0.2);
    expect(calls[0]!.body.thinking).toEqual({ type: "disabled" });
    expect(calls[0]!.body.response_format).toEqual({ type: "json_object" });
    expect(calls[0]!.body.stream).toBe(false);
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer test-key-not-real");
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);

    const row = db.query("SELECT * FROM ai_calls").get() as Record<string, unknown>;
    expect(row.state).toBe("ok");
    expect(row.http_status).toBe(200);
    expect(row.tokens_in).toBe(120);
    expect(row.tokens_out).toBe(30);
    expect(row.attempt).toBe(1);

    // 第二次同 identity：命中缓存，不请求、不占预算
    clock = T0 + 60_000;
    const r2 = await aiChatJson(callOpts, d);
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.cached).toBe(true);
      expect(r2.attempt).toBeNull();
      expect(r2.data).toEqual({ score: 88 });
    }
    expect(calls).toHaveLength(1);
    expect(countAttemptsSince(db, 0)).toBe(1);
  });

  test("超时/网络失败后重试：attempt 递增 1,2,3，第 3 次成功", async () => {
    const db = memDb();
    const { fn } = mockFetch([
      () => {
        throw Object.assign(new Error("boom"), { name: "Error" });
      },
      () => statusResponse(503, { error: "unavailable" }),
      () => okResponse({ score: 61 }),
    ]);
    const d = deps(db, fn, { now: () => T0 });
    const r1 = await aiChatJson(callOpts, d);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.kind).toBe("outage");
    const r2 = await aiChatJson(callOpts, d);
    if (!r2.ok) expect(r2.kind).toBe("outage");
    const r3 = await aiChatJson(callOpts, d);
    expect(r3.ok).toBe(true);
    if (r3.ok) expect(r3.attempt).toBe(3);
    const rows = db.query("SELECT attempt, state FROM ai_calls ORDER BY attempt").all() as { attempt: number; state: string }[];
    expect(rows).toEqual([
      { attempt: 1, state: "failed" },
      { attempt: 2, state: "failed" },
      { attempt: 3, state: "ok" },
    ]);
  });

  test("无 key → off，不发请求", async () => {
    const db = memDb();
    const { fn, calls } = mockFetch([() => okResponse({ score: 1 })]);
    const r = await aiChatJson(callOpts, {
      sqlite: db,
      fetchFn: fn,
      env: { ...BASE_ENV, AI_API_KEY: "" },
      now: () => T0,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("off");
    expect(calls).toHaveLength(0);
    expect(aiConfig({ AI_API_KEY: "" }).enabled).toBe(false);
    expect(aiConfig({ ...BASE_ENV, AI_ENABLED: "false" }).enabled).toBe(false);
  });

  test("200 但 JSON 坏 / schema 不过 → unusable，不计熔断（连 12 次也不开）", async () => {
    const db = memDb();
    const { fn } = mockFetch([
      () => okResponse("这里没有 JSON"),
      () => okResponse('```json\n{"score": 999}\n```'),
    ]);
    const d = deps(db, fn, { now: () => T0 });
    for (let i = 0; i < 4; i++) {
      const r = await aiChatJson(callOpts, d);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.kind).toBe("unusable");
    }
    const state = loadCircuit(db);
    expect(state.circuit.failures).toBe(0);
    expect(state.circuit.openUntil).toBe(0);
    const failed = db.query("SELECT state, error_kind FROM ai_calls").all() as { state: string; error_kind: string }[];
    expect(failed.every((r) => r.state === "failed" && r.error_kind === "unusable")).toBe(true);
  });

  test("content_filter → refused，不计熔断", async () => {
    const db = memDb();
    const { fn } = mockFetch([
      () => new Response(JSON.stringify({ choices: [{ message: { content: "" }, finish_reason: "content_filter" }] }), { status: 200 }),
    ]);
    const r = await aiChatJson(callOpts, deps(db, fn, { now: () => T0 }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("refused");
    expect(loadCircuit(db).circuit.failures).toBe(0);
  });
});

// ---------- 429 busy 指数退避 ----------
describe("429（busy）与指数退避", () => {
  test("连续 3 次 429/1302 → 冷却 60s，期间不发请求；再失败一次 → 120s", async () => {
    const db = memDb();
    let clock = T0;
    const { fn, calls } = mockFetch([
      () => statusResponse(429, { code: "1302", message: "您的账户已达到速率限制" }),
    ]);
    const d = deps(db, fn, { now: () => clock });

    for (let i = 0; i < 3; i++) {
      const r = await aiChatJson(callOpts, d);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.kind).toBe("busy");
        expect(r.status).toBe(429);
        // 前两次未到阈值不冷却；第 3 次触发 60s 冷却
        expect(r.retryAfterSec).toBe(i < 2 ? undefined : 60);
      }
    }
    expect(calls).toHaveLength(3);
    let state = loadCircuit(db);
    expect(state.busyStreak).toBe(3);
    expect(state.busyUntil).toBe(T0 + 60_000);

    // 冷却期内：直接拒绝，不发请求
    clock = T0 + 10_000;
    const blocked = await aiChatJson(callOpts, d);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.kind).toBe("busy");
      expect(blocked.retryAfterSec).toBe(50);
    }
    expect(calls).toHaveLength(3);

    // 冷却结束后再 429 → 退避 120s
    clock = T0 + 60_001;
    const again = await aiChatJson(callOpts, d);
    expect(again.ok).toBe(false);
    if (!again.ok) {
      expect(again.kind).toBe("busy");
      expect(again.retryAfterSec).toBe(120);
    }
    state = loadCircuit(db);
    expect(state.busyStreak).toBe(4);
    expect(state.busyUntil).toBe(T0 + 60_001 + 120_000);

    const kinds = db.query("SELECT error_kind FROM ai_calls ORDER BY id").all() as { error_kind: string }[];
    expect(kinds.map((k) => k.error_kind)).toEqual(["busy_1302", "busy_1302", "busy_1302", "busy_1302"]);
  });

  test("429/1305 → busy；之后成功一次 busyStreak 清零", async () => {
    const db = memDb();
    let clock = T0;
    const { fn } = mockFetch([
      () => statusResponse(429, { code: "1305", message: "该模型当前访问量过大" }),
      () => okResponse({ score: 70 }),
    ]);
    const d = deps(db, fn, { now: () => clock });
    const r1 = await aiChatJson(callOpts, d);
    if (!r1.ok) expect(r1.kind).toBe("busy");
    expect(loadCircuit(db).busyStreak).toBe(1);
    clock = T0 + 5_000;
    const r2 = await aiChatJson(callOpts, d);
    expect(r2.ok).toBe(true);
    const state = loadCircuit(db);
    expect(state.busyStreak).toBe(0);
    expect(state.busyUntil).toBe(0);
    expect(extractApiCode('{"code":"1302"}')).toBe("1302");
    expect(extractApiCode("not json")).toBeNull();
  });

  test("busy 退避封顶 900s", () => {
    let s = closedCircuitState();
    for (let i = 0; i < 12; i++) {
      s = circuitOnBusy(s, { now: T0 + i * 1_000_000, threshold: 3, baseMs: 60_000, maxMs: 900_000 });
    }
    const last = s.busyUntil - (T0 + 11 * 1_000_000);
    expect(last).toBe(900_000);
  });
});

// ---------- 熔断状态机 ----------
describe("熔断状态机（5min 窗口 10 次失败 → 打开 5min → 半开单探针）", () => {
  test("10 次超时 → 打开；打开期拒绝；半开只放一个探针；探针成功即闭合", async () => {
    const db = memDb();
    let clock = T0;
    let pendingResolve: ((r: Response) => void) | null = null;
    let mode: "timeout" | "deferred" | "ok" = "timeout";
    let fetchCount = 0;
    const fn = (async () => {
      fetchCount++;
      if (mode === "timeout") throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
      if (mode === "deferred") return await new Promise<Response>((resolve) => (pendingResolve = resolve));
      return okResponse({ score: 77 });
    }) as unknown as typeof fetch;
    const d = deps(db, fn, { now: () => clock });

    for (let i = 0; i < 9; i++) {
      const r = await aiChatJson(callOpts, d);
      expect(r.ok).toBe(false);
      // B2 验收修正：超时归类为 outage（进入故障熔断并停批），回执仍记 state=unknown（结果未知）
      if (!r.ok) expect(r.kind).toBe("outage");
    }
    expect(loadCircuit(db).circuit.openUntil).toBe(0);
    // 第 10 次失败 → 打开 5 分钟
    await aiChatJson(callOpts, d);
    let state = loadCircuit(db);
    expect(state.circuit.failures).toBe(10);
    expect(state.circuit.openUntil).toBe(T0 + 300_000);
    const unknownRows = db.query("SELECT state, error_kind FROM ai_calls").all() as { state: string; error_kind: string }[];
    expect(unknownRows.every((r) => r.state === "unknown" && r.error_kind === "timeout")).toBe(true);

    // 打开期：直接拒绝，不发请求
    clock = T0 + 100_000;
    const denied = await aiChatJson(callOpts, d);
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.kind).toBe("outage");
      expect(denied.retryAfterSec).toBe(200);
    }
    const callsAtOpen = fetchCount;
    expect(callsAtOpen).toBe(10);

    // 冷却结束 → 半开：放一个探针（挂起中），第二个调用被拒（探针租约）
    clock = T0 + 300_001;
    mode = "deferred";
    const probe = aiChatJson(callOpts, d);
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchCount).toBe(11);
    const duringProbe = await aiChatJson(callOpts, d);
    expect(duringProbe.ok).toBe(false);
    if (!duringProbe.ok) {
      expect(duringProbe.kind).toBe("outage");
      expect(duringProbe.retryAfterSec).toBe(30);
    }
    expect(fetchCount).toBe(11);

    pendingResolve!(okResponse({ score: 77 }));
    const probeResult = await probe;
    expect(probeResult.ok).toBe(true);
    state = loadCircuit(db);
    expect(state.circuit.failures).toBe(0);
    expect(state.circuit.openUntil).toBe(0);
    expect(state.circuit.probe).toBeNull();
    expect(circuitCheck(state, clock).allow).toBe(true);
  });

  test("探针失败 → 立即重新打开 5 分钟", async () => {
    const db = memDb();
    const open = closedCircuitState();
    open.circuit = { failures: 10, firstFailureAt: T0 - 400_000, openUntil: T0 - 1, probe: null, probeUntil: 0 };
    saveCircuit(db, open, T0 - 1);
    const { fn } = mockFetch([() => statusResponse(502, { error: "bad gateway" })]);
    const r = await aiChatJson(callOpts, deps(db, fn, { now: () => T0 }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("outage");
    const state = loadCircuit(db);
    expect(state.circuit.openUntil).toBe(T0 + 300_000);
    expect(state.circuit.probe).toBeNull();
  });

  test("纯函数：窗口过期后失败计数重置；探针失败立即打开；normalize 防御坏数据", () => {
    let s = closedCircuitState();
    for (let i = 0; i < 4; i++) {
      s = circuitOnFailure(s, { probe: false, now: T0, windowMs: 300_000, limit: 10, openMs: 300_000 });
    }
    expect(s.circuit.failures).toBe(4);
    // 窗口过期 → 重新从 1 计
    s = circuitOnFailure(s, { probe: false, now: T0 + 300_001, windowMs: 300_000, limit: 10, openMs: 300_000 });
    expect(s.circuit.failures).toBe(1);
    expect(s.circuit.firstFailureAt).toBe(T0 + 300_001);
    // 探针失败立即打开
    s = circuitOnFailure(s, { probe: true, now: T0 + 400_000, windowMs: 300_000, limit: 10, openMs: 300_000 });
    expect(s.circuit.openUntil).toBe(T0 + 700_000);
    // 半开时 takeProbe 写租约；租约期内 circuitCheck 拒绝
    const half = { ...closedCircuitState(), circuit: { failures: 10, firstFailureAt: T0, openUntil: T0 + 100, probe: null, probeUntil: 0 } };
    const taken = circuitTakeProbe(half, "p1", T0 + 200, 30_000);
    expect(taken.circuit.probe).toBe("p1");
    const denied = circuitCheck(taken, T0 + 201);
    expect(denied.allow).toBe(false);
    if (!denied.allow) expect(denied.retryAfterMs).toBe(29_999);
    // 成功清空
    expect(circuitOnSuccess(taken).circuit.failures).toBe(0);
    // 坏数据归一
    expect(normalizeCircuitState("oops")).toEqual(closedCircuitState());
    expect(normalizeCircuitState({ circuit: { failures: -1, openUntil: "x" }, busyStreak: "y" })).toEqual(closedCircuitState());
  });
});

// ---------- 预算 ----------
describe("预算熔断（按 attempt 计数）", () => {
  test("per_minute=2：第 3 次 budget 且不发请求；返回 retryAfterSec", async () => {
    const db = memDb();
    const clock = Math.floor(T0 / 60_000) * 60_000 + 10_000; // 分钟内第 10 秒
    const { fn, calls } = mockFetch([() => okResponse({ score: 50 })]);
    const env = { ...BASE_ENV, AI_BUDGET_PER_MINUTE: "2", AI_BUDGET_PER_HOUR: "100", AI_BUDGET_PER_DAY: "1000" };
    const d: AiDeps = { sqlite: db, fetchFn: fn, env, now: () => clock };
    const r1 = await aiChatJson({ ...callOpts, identity: { n: 1 } }, d);
    const r2 = await aiChatJson({ ...callOpts, identity: { n: 2 } }, d);
    expect(r1.ok && r2.ok).toBe(true);
    const r3 = await aiChatJson({ ...callOpts, identity: { n: 3 } }, d);
    expect(r3.ok).toBe(false);
    if (!r3.ok) {
      expect(r3.kind).toBe("budget");
      expect(r3.retryAfterSec).toBe(50);
    }
    expect(calls).toHaveLength(2);
    expect(db.query("SELECT COUNT(*) AS n FROM ai_calls").get()).toEqual({ n: 2 });
  });

  test("任一窗口 <= 0 → 视为停用（budget）", async () => {
    const db = memDb();
    const { fn, calls } = mockFetch([() => okResponse({ score: 50 })]);
    const d = deps(db, fn, { env: { ...BASE_ENV, AI_BUDGET_PER_DAY: "0" }, now: () => T0 });
    const r = await aiChatJson(callOpts, d);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("budget");
    expect(calls).toHaveLength(0);
  });

  test("getBudget：环境变量优先于 ai_budgets 行；默认行 2/20/200", () => {
    const db = memDb();
    const cfg = aiConfig(BASE_ENV);
    const envNoBudget = { ...BASE_ENV, AI_BUDGET_PER_MINUTE: undefined, AI_BUDGET_PER_HOUR: undefined, AI_BUDGET_PER_DAY: undefined };
    expect(getBudget(db, "global", cfg, envNoBudget)).toEqual({ perMinute: 2, perHour: 20, perDay: 200 });
    expect(getBudget(db, "global", cfg, { ...envNoBudget, AI_BUDGET_PER_MINUTE: "5" })).toEqual({ perMinute: 5, perHour: 20, perDay: 200 });
    expect(budgetCheck(db, { perMinute: 0, perHour: 20, perDay: 200 }, T0).ok).toBe(false);
  });
});

// ---------- 回执 / 缓存 / 闸门 ----------
describe("回执、缓存、闸门", () => {
  test("sweepUnknown：只有超过 30 分钟的 pending 改判 unknown", () => {
    const db = memDb();
    db.query(
      "INSERT INTO ai_calls (logical_key, purpose, model, attempt, state, created_at) VALUES ('k1','p','m',1,'pending',?), ('k2','p','m',1,'pending',?), ('k3','p','m',1,'ok',?)",
    ).run(T0 - 31 * 60_000, T0 - 5 * 60_000, T0 - 60 * 60_000);
    const changed = sweepUnknown(db, T0, 30 * 60_000);
    expect(changed).toBe(1);
    const rows = db.query("SELECT logical_key, state, error_kind FROM ai_calls ORDER BY logical_key").all() as {
      logical_key: string;
      state: string;
      error_kind: string | null;
    }[];
    expect(rows).toEqual([
      { logical_key: "k1", state: "unknown", error_kind: "stale_pending" },
      { logical_key: "k2", state: "pending", error_kind: null },
      { logical_key: "k3", state: "ok", error_kind: null },
    ]);
  });

  test("缓存：TTL 过期自动删除；purgeExpiredCache 返回删除数；schema 不符视为未命中", async () => {
    const db = memDb();
    const key = cacheKeyFor({ promptVersion: "t1", model: "glm-4.7-flash", temperature: 0.2, identityHash: identityHash({ a: 1 }) });
    cacheSet(db, { key, purpose: "p", promptVersion: "t1", model: "glm-4.7-flash", value: { score: 1 }, now: T0, ttlMs: 10_000 });
    expect(cacheGet(db, key, T0 + 9_999)).toEqual({ score: 1 });
    expect(cacheGet(db, key, T0 + 10_000)).toBeNull();
    expect(cacheGet(db, key, T0)).toBeNull(); // 过期即删
    cacheSet(db, { key: "k2", purpose: "p", promptVersion: "t1", model: "m", value: { a: 1 }, now: T0, ttlMs: 1_000 });
    cacheSet(db, { key: "k3", purpose: "p", promptVersion: "t1", model: "m", value: { a: 1 }, now: T0, ttlMs: 100_000 });
    expect(purgeExpiredCache(db, T0 + 5_000)).toBe(1);
    expect(cacheGet(db, "k3", T0 + 5_000)).toEqual({ a: 1 });
  });

  test("闸门：并发 1 时第二个请求等第一个结束；最小间隔生效（假 sleep 记录等待时长）", async () => {
    const db = memDb();
    let resolveFirst: ((r: Response) => void) | null = null;
    let inflight = 0;
    let maxInflight = 0;
    let n = 0;
    const fn = (async () => {
      n++;
      inflight++;
      maxInflight = Math.max(maxInflight, inflight);
      const res = n === 1 ? await new Promise<Response>((r) => (resolveFirst = r)) : okResponse({ score: 50 });
      inflight--;
      return res;
    }) as unknown as typeof fetch;
    const gate = new AiGate({ maxConcurrency: 1, minIntervalMs: 0 });
    const d: AiDeps = { sqlite: db, fetchFn: fn, env: BASE_ENV, now: () => T0, gate };
    const p1 = aiChatJson({ ...callOpts, identity: { n: 1 } }, d);
    await new Promise((r) => setTimeout(r, 15));
    const p2 = aiChatJson({ ...callOpts, identity: { n: 2 } }, d);
    await new Promise((r) => setTimeout(r, 15));
    expect(n).toBe(1);
    resolveFirst!(okResponse({ score: 10 }));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok && r2.ok).toBe(true);
    expect(n).toBe(2);
    expect(maxInflight).toBe(1);

    // 最小间隔：用可注入 sleep/now 的闸门
    const sleeps: number[] = [];
    let fakeNow = 1_000;
    const g2 = new AiGate({
      maxConcurrency: 2,
      minIntervalMs: 1_500,
      now: () => fakeNow,
      sleep: async (ms) => {
        sleeps.push(ms);
        fakeNow += ms;
      },
    });
    const rel1 = await g2.acquire();
    fakeNow += 400;
    const rel2 = await g2.acquire();
    expect(sleeps).toEqual([1_100]);
    rel1();
    rel2();
  });

  test("stopsBatch：off/budget/busy/outage/refused/auth 停批，其余继续", () => {
    expect(stopsBatch("off")).toBe(true);
    expect(stopsBatch("budget")).toBe(true);
    expect(stopsBatch("busy")).toBe(true);
    expect(stopsBatch("outage")).toBe(true);
    expect(stopsBatch("refused")).toBe(true); // 403：停批等权限修复
    expect(stopsBatch("auth")).toBe(true); // 401：停批等配置修复
    expect(stopsBatch("unknown")).toBe(false);
    expect(stopsBatch("unusable")).toBe(false);
    expect(stopsBatch("other")).toBe(false);
  });
});

// ---------- 鉴权失败（401 / 403）：独立分类，暂停调用等待配置修复 ----------
describe("鉴权失败（401 auth / 403 refused）：不无限重试、不计入故障熔断", () => {
  test("401 → auth，回执 auth_error；暂停期内不再发请求；换 Key 后恢复并清空 auth 状态", async () => {
    const db = memDb();
    let clock = T0;
    const { fn, calls } = mockFetch([
      () => statusResponse(401, { error: { code: "invalid_api_key", message: "bad key" } }),
      () => okResponse({ score: 61 }),
    ]);
    const d: AiDeps = { sqlite: db, fetchFn: fn, env: BASE_ENV, now: () => clock };
    const r1 = await aiChatJson(callOpts, d);
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.kind).toBe("auth");
      expect(r1.status).toBe(401);
      expect(r1.retryAfterSec).toBe(1800); // AI_AUTH_BLOCK_MS 默认 30 分钟
    }
    expect(calls).toHaveLength(1);
    const row = db.query("SELECT state, http_status, error_kind FROM ai_calls").get();
    expect(row).toEqual({ state: "failed", http_status: 401, error_kind: "auth_error" });
    const state = loadCircuit(db);
    expect(state.auth.status).toBe(401);
    expect(state.auth.keyHash.length).toBe(24);
    expect(state.auth.until).toBe(T0 + 1_800_000);
    // 既不进故障熔断，也不进 busy 退避
    expect(state.circuit.failures).toBe(0);
    expect(state.circuit.openUntil).toBe(0);
    expect(state.busyStreak).toBe(0);

    // 暂停期内（同一把 Key）：直接返回 auth，不再发请求、不再新增 attempt（预算不被烧）
    clock = T0 + 10_000;
    const r2 = await aiChatJson(callOpts, d);
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.kind).toBe("auth");
      expect(r2.status).toBe(401);
      expect(r2.retryAfterSec).toBe(1790);
    }
    expect(calls).toHaveLength(1);
    expect(countAttemptsSince(db, 0)).toBe(1);

    // 配置修复（换 Key）→ 立即解除暂停，恢复调用；成功后 auth 状态清空
    const d2: AiDeps = { sqlite: db, fetchFn: fn, env: { ...BASE_ENV, AI_API_KEY: "fixed-key-after-401" }, now: () => clock };
    const r3 = await aiChatJson(callOpts, d2);
    expect(r3.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(loadCircuit(db).auth).toEqual({ keyHash: "", status: 0, until: 0 });
  });

  test("403 → refused：同样暂停等待权限修复；不污染故障熔断", async () => {
    const db = memDb();
    let clock = T0;
    const { fn, calls } = mockFetch([() => statusResponse(403, { error: { message: "forbidden" } })]);
    const d: AiDeps = { sqlite: db, fetchFn: fn, env: BASE_ENV, now: () => clock };
    const r1 = await aiChatJson(callOpts, d);
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.kind).toBe("refused");
      expect(r1.status).toBe(403);
      expect(r1.retryAfterSec).toBe(1800);
    }
    expect(calls).toHaveLength(1);
    const row = db.query("SELECT state, http_status, error_kind FROM ai_calls").get();
    expect(row).toEqual({ state: "failed", http_status: 403, error_kind: "refused" });
    expect(loadCircuit(db).circuit.failures).toBe(0);

    // 暂停期内不再发请求
    const r2 = await aiChatJson(callOpts, d);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.kind).toBe("refused");
    expect(calls).toHaveLength(1);

    // 暂停到期（未换 Key）：允许重新尝试一次（有界重试，不是无限）
    clock = T0 + 1_800_001;
    const r3 = await aiChatJson(callOpts, d);
    expect(r3.ok).toBe(false);
    expect(calls).toHaveLength(2);
  });

  test("AI_AUTH_BLOCK_MS 可配置；401 暂停不影响已有缓存的读取", async () => {
    const db = memDb();
    let clock = T0;
    const env = { ...BASE_ENV, AI_AUTH_BLOCK_MS: "60000" };
    const { fn, calls } = mockFetch([
      () => okResponse({ score: 88 }),
      () => statusResponse(401, { error: "bad key" }),
    ]);
    const d: AiDeps = { sqlite: db, fetchFn: fn, env, now: () => clock };
    const ok = await aiChatJson(callOpts, d);
    expect(ok.ok).toBe(true);
    // 第二个不同 identity 的请求：401 → auth，暂停 60s
    const d2: AiDeps = { sqlite: db, fetchFn: fn, env, now: () => clock };
    const r = await aiChatJson({ ...callOpts, identity: { n: 2 } }, d2);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.kind).toBe("auth");
      expect(r.retryAfterSec).toBe(60);
    }
    // 暂停期内，先前成功过的 identity 仍可命中缓存（不占预算、不碰鉴权暂停）
    clock = T0 + 5_000;
    const cached = await aiChatJson(callOpts, { ...d2, now: () => clock });
    expect(cached.ok).toBe(true);
    if (cached.ok) expect(cached.cached).toBe(true);
    expect(calls).toHaveLength(2);
  });
});