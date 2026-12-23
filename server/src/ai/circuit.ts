/**
 * 熔断状态机（B1）。结构借鉴 AIHOT lib/circuit.ts 的 ModelCircuit（MIT），
 * 额外加一条针对智谱免费档 429 的 busy 指数退避：
 *   - 普通失败（超时/5xx/网络）：windowMs 内累计 limit 次 → 打开 openMs → 半开单探针；
 *   - 429（busy）：连续达到 threshold 次（默认 3）→ 冷却 busyBaseMs（60s）起步，
 *     之后每多一次连续 429 翻倍，上限 busyMaxMs（900s）；成功一次清零。
 * 纯函数，不碰 IO；持久化由 llm.ts 负责（ai_circuit 表）。
 */

export type ModelCircuit = {
  failures: number;
  firstFailureAt: number;
  openUntil: number;
  probe: string | null;
  probeUntil: number;
};

export type CircuitState = {
  circuit: ModelCircuit;
  busyStreak: number;
  busyUntil: number;
  /** 鉴权失败（401/403）独立暂停：记录被拒 Key 的指纹与状态码，Key 不变且未过期内不再发请求。 */
  auth: AuthBlock;
};

export type AuthBlock = {
  keyHash: string;
  status: number;
  until: number;
};

export const closedModelCircuit = (): ModelCircuit => ({
  failures: 0,
  firstFailureAt: 0,
  openUntil: 0,
  probe: null,
  probeUntil: 0,
});

export const closedCircuitState = (): CircuitState => ({
  circuit: closedModelCircuit(),
  busyStreak: 0,
  busyUntil: 0,
  auth: { keyHash: "", status: 0, until: 0 },
});

/** 从 ai_circuit.state_json 读出的任意值做防御性归一。 */
export function normalizeCircuitState(raw: unknown): CircuitState {
  const base = closedCircuitState();
  if (!raw || typeof raw !== "object") return base;
  const obj = raw as Record<string, unknown>;
  const c = (obj.circuit ?? {}) as Record<string, unknown>;
  const a = (obj.auth ?? {}) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  return {
    circuit: {
      failures: Math.floor(num(c.failures)),
      firstFailureAt: num(c.firstFailureAt),
      openUntil: num(c.openUntil),
      probe: typeof c.probe === "string" ? c.probe : null,
      probeUntil: num(c.probeUntil),
    },
    busyStreak: Math.floor(num(obj.busyStreak)),
    busyUntil: num(obj.busyUntil),
    auth: {
      keyHash: typeof a.keyHash === "string" ? a.keyHash : "",
      status: Math.floor(num(a.status)),
      until: num(a.until),
    },
  };
}

export type CircuitDecision =
  | { allow: true; probe: boolean }
  | { allow: false; kind: "busy" | "outage"; retryAfterMs: number };

/**
 * 是否允许发请求：
 * - busyUntil 未到 → busy 冷却中；
 * - circuit.openUntil 未到 → 熔断打开；
 * - openUntil 已过 → 半开：允许一个探针（probe 租约未过期时其他调用拒绝）。
 */
export function circuitCheck(state: CircuitState, now: number): CircuitDecision {
  const { circuit } = state;
  if (state.busyUntil > now) {
    return { allow: false, kind: "busy", retryAfterMs: state.busyUntil - now };
  }
  if (circuit.openUntil > now) {
    return { allow: false, kind: "outage", retryAfterMs: circuit.openUntil - now };
  }
  if (circuit.openUntil > 0 && circuit.openUntil <= now) {
    // 半开：正在探针租约内，其他调用让路
    if (circuit.probe && circuit.probeUntil > now) {
      return { allow: false, kind: "outage", retryAfterMs: circuit.probeUntil - now };
    }
    return { allow: true, probe: true };
  }
  return { allow: true, probe: false };
}

/** 半开状态放行探针前，写入探针 id 与租约截止。 */
export function circuitTakeProbe(
  state: CircuitState,
  probeId: string,
  now: number,
  probeLeaseMs: number,
): CircuitState {
  if (!(state.circuit.openUntil > 0 && state.circuit.openUntil <= now)) return state;
  return {
    ...state,
    circuit: { ...state.circuit, probe: probeId, probeUntil: now + probeLeaseMs },
  };
}

/** 任意一次成功：熔断与 busy 计数全部清零。 */
export function circuitOnSuccess(state: CircuitState): CircuitState {
  if (
    state.circuit.failures === 0 &&
    state.circuit.firstFailureAt === 0 &&
    state.circuit.openUntil === 0 &&
    state.circuit.probe === null &&
    state.circuit.probeUntil === 0 &&
    state.busyStreak === 0 &&
    state.busyUntil === 0 &&
    state.auth.keyHash === "" &&
    state.auth.status === 0 &&
    state.auth.until === 0
  ) {
    return state;
  }
  return closedCircuitState();
}

/**
 * 鉴权失败（401/403）：记录被拒 Key 指纹与截止时间；Key 不变则期间不再发请求。
 * 与故障熔断 / busy 退避互相独立（不增加 circuit.failures、不动 busyStreak）。
 */
export function circuitOnAuthFailure(
  state: CircuitState,
  opts: { keyHash: string; status: number; now: number; blockMs: number },
): CircuitState {
  return {
    ...state,
    auth: { keyHash: opts.keyHash, status: opts.status, until: opts.now + opts.blockMs },
  };
}

/** 当前 Key 是否仍在鉴权暂停期内；换 Key 后立即失效（等待配置修复后自动恢复）。 */
export function authBlocked(
  state: CircuitState,
  keyHash: string,
  now: number,
): { blocked: boolean; retryAfterMs: number; status: number } {
  const a = state.auth;
  if (a.keyHash && a.keyHash === keyHash && a.until > now) {
    return { blocked: true, retryAfterMs: a.until - now, status: a.status };
  }
  return { blocked: false, retryAfterMs: 0, status: 0 };
}

/** 普通失败（超时/5xx/网络）：窗口内累计；探针失败立即重新打开。 */
export function circuitOnFailure(
  state: CircuitState,
  opts: { probe: boolean; now: number; windowMs: number; limit: number; openMs: number },
): CircuitState {
  const s = state.circuit;
  const expired = !s.firstFailureAt || opts.now - s.firstFailureAt > opts.windowMs;
  const firstFailureAt = expired ? opts.now : s.firstFailureAt;
  const failures = (expired ? 0 : s.failures) + 1;
  const openUntil = opts.probe || failures >= opts.limit ? opts.now + opts.openMs : s.openUntil;
  return {
    ...state,
    circuit: { failures, firstFailureAt, openUntil, probe: null, probeUntil: 0 },
  };
}

/** 429（busy）：连续计数；到阈值后指数退避（base → 2×base → … 上限 max）。 */
export function circuitOnBusy(
  state: CircuitState,
  opts: { now: number; threshold: number; baseMs: number; maxMs: number },
): CircuitState {
  const busyStreak = state.busyStreak + 1;
  let busyUntil = state.busyUntil;
  if (busyStreak >= opts.threshold) {
    const exp = Math.min(busyStreak - opts.threshold, 8);
    const delay = Math.min(opts.maxMs, opts.baseMs * 2 ** exp);
    busyUntil = Math.max(busyUntil, opts.now + delay);
  }
  return { ...state, busyStreak, busyUntil };
}

/** 距离下一次可尝试还有多少毫秒（0 = 现在就可以）。 */
export function circuitRetryAfterMs(state: CircuitState, now: number): number {
  const d = circuitCheck(state, now);
  return d.allow ? 0 : d.retryAfterMs;
}