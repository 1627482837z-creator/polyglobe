import { sqliteDb } from "./db";

/**
 * 断供兜底（方案二，2026-12-18 Ethan 拍板）：
 * 平时口径不变（24h 转 historical、72h 清空）。仅当全频道刷新
 * 集体失败时，冻结最后一份完整可用快照继续展示并诚实标注数据时间；
 * 任一频道刷新成功即解冻，恢复正常租约口径。
 *
 * 防误冻阈值（克制选择）：
 * - 只统计全量刷新轮次（34 频道）；失败频道的部分重试不计数，
 *   避免恢复重试的连续失败把系统推进冻结。
 * - 单轮全失败不冻：源站集体抽风、部署窗口、代理抖动都可能造成
 *   一轮全灭。连续两轮全量刷新零成功才冻——每轮全失败本身要跑
 *   完各源重试，本身就是分钟级证据；两轮意味着持续断供而非抖动。
 * - 部分成功（哪怕只有一个频道）不冻且清零计数：数据仍在更新，
 *   冻结反而会把新数据挡在外面。
 * - 从未成功刷新过（无完整快照）不冻：冻一份空快照没有意义。
 *
 * 冻结实现：不复制数据。下发层把“有效时间”固定在快照时刻
 * （snapshotAsOf），租约/过期判定按该时刻计算，条目与已验证正文
 * 原样保留；过期清理与验证队列派发在冻结期暂停。状态落库，
 * 服务重启后仍可恢复冻结展示（数据本体本就持久化在 SQLite）。
 */

export type FreezeState = {
  frozen: boolean;
  /** 冻结快照的数据时刻（最后一次完整成功刷新的 fetchedAt）。 */
  snapshotAsOf: number | null;
  frozenSince: number | null;
  consecutiveTotalFailures: number;
  /** 最后一次完整成功刷新时刻（全量刷新成功率达标时更新）。 */
  lastGoodAt: number | null;
};

export const FREEZE_CONSECUTIVE_FAILURES = 2;
/** 全量刷新成功频道占比达到此值才算“完整可用快照”，更新 lastGoodAt。 */
export const FREEZE_GOOD_RATIO = 0.8;

export const initialFreezeState = (): FreezeState => ({
  frozen: false,
  snapshotAsOf: null,
  frozenSince: null,
  consecutiveTotalFailures: 0,
  lastGoodAt: null,
});

export type RefreshOutcome = {
  /** full=全量 34 频道刷新；partial=失败频道的部分重试。 */
  scope: "full" | "partial";
  updated: number;
  total: number;
  /** 本轮刷新 fetchedAt（写入快照的 seen 时刻）。 */
  fetchedAt: number;
};

/** 状态机纯函数（供单元测试覆盖全转移路径）。 */
export function nextFreezeState(
  prev: FreezeState,
  outcome: RefreshOutcome,
  now: number,
): FreezeState {
  if (outcome.updated > 0) {
    // 任一频道成功即解冻并清零；完整成功才推进 lastGoodAt，
    // 部分恢复不把残缺快照冒充“完整可用”。
    const complete =
      outcome.scope === "full" &&
      outcome.total > 0 &&
      outcome.updated / outcome.total >= FREEZE_GOOD_RATIO;
    return {
      frozen: false,
      snapshotAsOf: null,
      frozenSince: null,
      consecutiveTotalFailures: 0,
      lastGoodAt: complete ? outcome.fetchedAt : prev.lastGoodAt,
    };
  }
  // 零成功：部分重试不计数、不触发，也不解冻已有冻结。
  if (outcome.scope !== "full") return prev;
  const consecutive = prev.consecutiveTotalFailures + 1;
  if (
    consecutive >= FREEZE_CONSECUTIVE_FAILURES &&
    prev.lastGoodAt !== null &&
    !prev.frozen
  ) {
    return {
      ...prev,
      frozen: true,
      snapshotAsOf: prev.lastGoodAt,
      frozenSince: now,
      consecutiveTotalFailures: consecutive,
    };
  }
  return { ...prev, consecutiveTotalFailures: consecutive };
}

// ---- 持久化（单行表；重启恢复冻结状态，数据本体在既有表里） ----
sqliteDb.run(
  "CREATE TABLE IF NOT EXISTS freeze_state (id INTEGER PRIMARY KEY CHECK(id=1), state_json TEXT NOT NULL)",
);

function loadState(): FreezeState {
  try {
    const row = sqliteDb
      .query("SELECT state_json FROM freeze_state WHERE id=1")
      .get() as { state_json: string } | null;
    if (row) return { ...initialFreezeState(), ...JSON.parse(row.state_json) };
  } catch { /* 损坏则按初始状态，不拖垮启动 */ }
  // 首次启用：以库中最新频道快照时刻作为 lastGoodAt 基线，
  // 这样上线后若立即全断供，仍有可冻结的完整快照。
  try {
    const { maxFetchedAt } = sqliteDb
      .query("SELECT COALESCE(MAX(fetched_at),0) AS maxFetchedAt FROM channel_snapshots")
      .get() as { maxFetchedAt: number };
    if (maxFetchedAt > 0) return { ...initialFreezeState(), lastGoodAt: maxFetchedAt };
  } catch { /* channel_snapshots 尚不存在（全新库） */ }
  return initialFreezeState();
}

let state: FreezeState = loadState();

function persist() {
  sqliteDb.run(
    "INSERT INTO freeze_state(id,state_json) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET state_json=excluded.state_json",
    [JSON.stringify(state)],
  );
}

export function freezeState(): Readonly<FreezeState> {
  return state;
}

export function isFrozen(): boolean {
  return state.frozen && state.snapshotAsOf !== null;
}

/** 冻结期下发/清理/统计使用的有效时间；正常期即真实时间。 */
export function effectiveNow(now: number = Date.now()): number {
  return isFrozen() ? state.snapshotAsOf! : now;
}

/** 供前端/统计透传的冻结标记；正常期为 null，不误报。 */
export function freezeMarker(): { snapshotAsOf: string; frozenSince: string } | null {
  if (!isFrozen()) return null;
  return {
    snapshotAsOf: new Date(state.snapshotAsOf!).toISOString(),
    frozenSince: new Date(state.frozenSince ?? state.snapshotAsOf!).toISOString(),
  };
}

/** 每轮刷新结束后记录结果，推进状态机并落库。返回是否发生冻/解冻转移。 */
export function recordRefreshOutcome(
  outcome: RefreshOutcome,
  now: number = Date.now(),
): { froze: boolean; unfroze: boolean } {
  const before = state;
  state = nextFreezeState(state, outcome, now);
  if (state !== before) persist();
  const froze = !before.frozen && state.frozen;
  const unfroze = before.frozen && !state.frozen;
  if (froze) {
    console.warn(
      `[freeze] 连续 ${state.consecutiveTotalFailures} 轮全频道刷新零成功，冻结最后快照（数据截至 ${new Date(state.snapshotAsOf!).toISOString()}）`,
    );
  }
  if (unfroze) console.log("[freeze] 刷新恢复，解除冻结，回到正常租约口径");
  return { froze, unfroze };
}

/** 测试专用：重置内存状态（不写库）。 */
export function resetFreezeStateForTest(next: FreezeState = initialFreezeState()) {
  state = next;
}
