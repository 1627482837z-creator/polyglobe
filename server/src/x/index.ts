/**
 * X 实时动态模块入口：独立数据库 + 后台采集器 + 只读查询。
 *
 * 任何初始化/采集异常都被封装在模块内部，绝不抛出到主站路由或启动流程。
 */
import { XCollector, xCollectorEnvSummary, resolveXPollIntervalMs } from "./collector";
import { XStore, buildXFeedPayload } from "./store";
import { TwexCollector, TWEX_POLICY } from "./twexCollector";
import { XSummaryWorker, xSummariesEnabled } from "./summary";
import type { Database } from "bun:sqlite";
import { XTranslationService } from "./translation";
const xTranslation = new XTranslationService();
const provider = () => process.env.X_PROVIDER === "twexapi" ? "twexapi" as const : "xdataapi" as const;

let store: XStore | null = null;
let collector: XCollector | TwexCollector | null = null;
let twexLedger: XStore | null = null;
let initError: string | null = null;
let initialized = false;
let summaryTimer: ReturnType<typeof setTimeout> | null = null;
let summaryWorkerStatus: {checkedAt:string;reason:string;processed:number;accepted:number;route:string|null;retryAfterSec:number|null;rejections?:Record<string,number>;budgetWindow?:string;pinnedRetry?:boolean}|null = null;

export async function translateXPost(input:unknown) {
  initXModule();
  if (!store) return {status:503,body:{ok:false,error:"X 动态暂不可用"}};
  return xTranslation.run(store,input);
}

export function initXModule(): void {
  if (initialized) return;
  initialized = true;
  try {
    store = new XStore();
    if(provider()==="twexapi") twexLedger=new XStore(store.filePath+".twex-ledger.db",TWEX_POLICY);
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
    collector = provider()==="twexapi" && twexLedger ? new TwexCollector(store,twexLedger) : new XCollector(store);
    collector.start();
    console.log(`[x] 采集器已启动：provider=${provider()} enabled=${collector.enabled} configured=${Boolean(collector.apiKey)} intervalMs=${collector.intervalMs} initialDelayMs=${collector.initialDelayMs}`);
  } catch (err) {
    console.error("[x] 采集器启动失败（不影响主站）:", err instanceof Error ? err.message : String(err));
    collector = null;
  }
}

/** Separate low-priority background worker, shares the main AI gateway/receipts. */
export function startXSummaryWorker(sqlite: Database, paused: () => boolean = () => false): void {
  if (process.env.NODE_ENV === "test" || !xSummariesEnabled()) return;
  initXModule();
  if (!store || summaryTimer) return;
  const worker=new XSummaryWorker({store,sqlite});
  const tick=async()=>{
    try{
      if(!paused()){
        const r=await worker.run();
        // Preserve the last actionable result during subsequent cooldown polling.
        if(r.reason!=="cooldown" || !summaryWorkerStatus)
          summaryWorkerStatus={checkedAt:new Date().toISOString(),reason:r.reason??(r.processed?"ok":"idle"),processed:r.processed,accepted:r.accepted,route:r.route??null,retryAfterSec:r.retryAfterSec??null,rejections:r.rejections,budgetWindow:r.budgetWindow,pinnedRetry:r.pinnedRetry};
        if(r.processed>0) console.log(`[x-ai] processed=${r.processed} accepted=${r.accepted} route=${r.route??"none"} reason=${r.reason??"ok"} attempts=${JSON.stringify(r.diagnostics??[])} rejections=${JSON.stringify(r.rejections??{})} pinned=${!!r.pinnedRetry} usage=${JSON.stringify(r.usage??{})}`);
      } else {
        summaryWorkerStatus={checkedAt:new Date().toISOString(),reason:"paused",processed:0,accepted:0,route:null,retryAfterSec:null};
      }
    }catch(err){
      summaryWorkerStatus={checkedAt:new Date().toISOString(),reason:"error",processed:0,accepted:0,route:null,retryAfterSec:null};
      console.warn("[x-ai] summary worker failed (original posts retained)",String(err).slice(0,160));
    }
    finally{summaryTimer=setTimeout(tick,75_000);summaryTimer.unref?.();}
  };
  summaryTimer=setTimeout(tick,15_000);summaryTimer.unref?.();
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
    intervalMs: resolveXPollIntervalMs(),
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
    const active=provider();
    const configured = (active==="twexapi" ? Boolean(process.env.TWEXAPI_KEY?.trim()) : env.configured) && env.enabled;
    const payload = buildXFeedPayload(store, {
      limit: opts.limit ?? 100,
      provider: active,
      ledgerStore: active==="twexapi" ? twexLedger??undefined : undefined,
      nowMs: opts.nowMs,
      configured,
      intervalMs: env.intervalMs,
      nextPollAt: collector?.nextPollAt ?? null,
      moduleError: null,
      summariesEnabled: xSummariesEnabled(),
    });
    if (!env.enabled) {
      return { ...payload, summaryWorker:summaryWorkerStatus, status: "paused" as const, reason: "X 采集已被配置关闭（X_COLLECTION_ENABLED=false）。" };
    }
    return {...payload,summaryWorker:summaryWorkerStatus};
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
  twexLedger=null;
  initialized = true;
  initError = null;
  collector = null;
}