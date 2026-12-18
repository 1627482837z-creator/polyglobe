import { describe, expect, test } from "bun:test";
import {
  effectiveNow,
  freezeMarker,
  initialFreezeState,
  isFrozen,
  nextFreezeState,
  recordRefreshOutcome,
  resetFreezeStateForTest,
  type FreezeState,
} from "./freeze";

const T0 = Date.parse("2026-12-18T10:00:00Z");
const good: FreezeState = { ...initialFreezeState(), lastGoodAt: T0 };
const fullFail = { scope: "full" as const, updated: 0, total: 34, fetchedAt: T0 };
const partialFail = { scope: "partial" as const, updated: 0, total: 5, fetchedAt: T0 };

describe("断供冻结状态机（方案二）", () => {
  test("全失败一轮不冻，连续两轮冻结并锁定快照时刻", () => {
    const s1 = nextFreezeState(good, fullFail, T0 + 60_000);
    expect(s1.frozen).toBe(false);
    expect(s1.consecutiveTotalFailures).toBe(1);
    const s2 = nextFreezeState(s1, fullFail, T0 + 120_000);
    expect(s2.frozen).toBe(true);
    expect(s2.snapshotAsOf).toBe(T0);
    expect(s2.frozenSince).toBe(T0 + 120_000);
  });

  test("部分重试全失败不计数、不触发冻结", () => {
    let s = good;
    for (let i = 0; i < 5; i++) s = nextFreezeState(s, partialFail, T0 + i);
    expect(s.frozen).toBe(false);
    expect(s.consecutiveTotalFailures).toBe(0);
  });

  test("部分成功不冻且清零计数；残缺成功不推进 lastGoodAt", () => {
    const s1 = nextFreezeState(good, fullFail, T0 + 1);
    const s2 = nextFreezeState(
      s1,
      { scope: "full", updated: 1, total: 34, fetchedAt: T0 + 2 },
      T0 + 2,
    );
    expect(s2.frozen).toBe(false);
    expect(s2.consecutiveTotalFailures).toBe(0);
    expect(s2.lastGoodAt).toBe(T0);
  });

  test("完整成功推进 lastGoodAt；从未成功过不冻结空快照", () => {
    const s = nextFreezeState(
      initialFreezeState(),
      { scope: "full", updated: 34, total: 34, fetchedAt: T0 },
      T0,
    );
    expect(s.lastGoodAt).toBe(T0);
    let empty = initialFreezeState();
    empty = nextFreezeState(empty, fullFail, T0 + 1);
    empty = nextFreezeState(empty, fullFail, T0 + 2);
    expect(empty.frozen).toBe(false);
  });

  test("冻结后部分恢复即解冻；再连续全失败可再冻结", () => {
    let s = nextFreezeState(nextFreezeState(good, fullFail, T0 + 1), fullFail, T0 + 2);
    expect(s.frozen).toBe(true);
    // 冻结期间部分重试仍失败：保持冻结
    s = nextFreezeState(s, partialFail, T0 + 3);
    expect(s.frozen).toBe(true);
    // 任一频道恢复（部分重试成功）即解冻
    s = nextFreezeState(
      s,
      { scope: "partial", updated: 2, total: 5, fetchedAt: T0 + 4 },
      T0 + 4,
    );
    expect(s.frozen).toBe(false);
    expect(s.snapshotAsOf).toBeNull();
    // 再连续两轮全失败：再次冻结，快照时刻仍为最后完整成功
    s = nextFreezeState(s, fullFail, T0 + 5);
    s = nextFreezeState(s, fullFail, T0 + 6);
    expect(s.frozen).toBe(true);
    expect(s.snapshotAsOf).toBe(T0);
  });

  test("recordRefreshOutcome 推进内存状态，effectiveNow/标记随冻结切换", () => {
    resetFreezeStateForTest({ ...initialFreezeState(), lastGoodAt: T0 });
    expect(isFrozen()).toBe(false);
    expect(freezeMarker()).toBeNull();
    expect(effectiveNow(T0 + 999)).toBe(T0 + 999);
    recordRefreshOutcome(fullFail, T0 + 1000);
    expect(isFrozen()).toBe(false);
    const r = recordRefreshOutcome(fullFail, T0 + 2000);
    expect(r.froze).toBe(true);
    expect(isFrozen()).toBe(true);
    expect(effectiveNow(T0 + 999_999)).toBe(T0);
    expect(freezeMarker()?.snapshotAsOf).toBe(new Date(T0).toISOString());
    const r2 = recordRefreshOutcome(
      { scope: "full", updated: 34, total: 34, fetchedAt: T0 + 3000 },
      T0 + 3000,
    );
    expect(r2.unfroze).toBe(true);
    expect(freezeMarker()).toBeNull();
    resetFreezeStateForTest();
  });
});
