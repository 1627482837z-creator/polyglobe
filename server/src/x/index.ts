/**
 * X 实时动态模块入口：独立数据库 + 后台采集器 + 只读查询。
 *
 * 任何初始化/采集异常都被封装在模块内部，绝不抛出到主站路由或启动流程。
 */
import { XCollector, xCollectorEnvSummary } from "./collector";
import { XStore, buildXFeedPayload } from "./store";

let store: XStore | null = null;
let collector: XCollector | null = null;
let initError: string | null = null;
let initialized = false;

export function initXModule(): void {
  if (initialized) return;
  initialized = true;
  try {
    store = new XStore();
    initError = null;
  } catch (err) {
    store = null;
    initError = err instanceof Error ? err.message : String(err);
    console.error("[x] 独立 X 数据库初始化失败（不影响主站）:", initError);
  }
}

export function startXCollector(): void {
  if (process.env.NODE_ENV === "test") return;
  initXModule();
  if (!store) return;
  try {
    if (collector) return;
    collector = new XCollector(store);
    collector.start();
    console.log(`[x] 采集器已启动：enabled=${collector.enabled} configured=${Boolean(collector.apiKey)} intervalMs=${collector.intervalMs} initialDelayMs=${collector.initialDelayMs}`);
  } catch (err) {
    console.error("[x] 采集器启动失败（不影响主站）:", err instanceof Error ? err.message : String(err));
    collector = null;
  }
}

export function stopXCollector(): void {
  try {
    collector?.stop();
  } catch { /* ignore */ }
  collector = null;
}

function unavailablePayload(reason: string) {
  return {
    available: false,
    status: "unavailable" as const,
    reason,
    generatedAt: new Date().toISOString(),
    lastSuccessAt: null,
    lastAttemptAt: null,
    lastError: null,
    intervalMs: Math.max(60_000, Number(process.env.X_POLL_INTERVAL_MS ?? 15 * 60_000) || 15 * 60_000),
    nextPollAt: null,
    budget: {
      balance: null, balanceFloor: 100, dailyCap: 100, dailySpent: 0, dailyRemaining: 0,
      emptyCallsLast24h: 0, emptyLimit: 100, totalSpent: 0, heldTotal: 0, frozenHolds: 0, pendingHolds: 0,
    },
    accounts: [],
    counts: { totalStored: 0, recentStored: 0, shown: 0 },
    disclaimer: "X 实时动态为独立数据源原帖，未经 POLYGLOBE 新闻核验，不进入新闻正文库与 AI 精选；点击跳转 X 查看原文。",
    items: [],
  };
}

export function getXFeedPayload(opts: { limit?: number; nowMs?: number } = {}) {
  initXModule();
  if (!store) return unavailablePayload(initError ?? "X 数据库尚未初始化");
  try {
    const env = xCollectorEnvSummary();
    const configured = env.configured && env.enabled;
    const payload = buildXFeedPayload(store, {
      limit: opts.limit ?? 100,
      nowMs: opts.nowMs,
      configured,
      intervalMs: env.intervalMs,
      nextPollAt: collector?.nextPollAt ?? null,
      moduleError: null,
    });
    if (!env.enabled) {
      return { ...payload, status: "paused" as const, reason: "X 采集已被配置关闭（X_COLLECTION_ENABLED=false）。" };
    }
    return payload;
  } catch (err) {
    console.error("[x] 读取 X 动态失败（不影响主站）:", err instanceof Error ? err.message : String(err));
    return unavailablePayload("X 动态暂时不可用");
  }
}

export function getXStatusPayload() {
  const payload = getXFeedPayload({ limit: 1 });
  const { items: _items, ...rest } = payload;
  return rest;
}

/** 测试辅助：直接注入临时 XStore，避免接触生产数据 */
export function __setXStoreForTests(testStore: XStore | null): void {
  store = testStore;
  initialized = true;
  initError = null;
  collector = null;
}