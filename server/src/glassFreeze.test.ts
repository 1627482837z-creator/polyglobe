import { describe, expect, test } from "bun:test";
import { shouldTakeSnapshot } from "../../client/src/components/liquid-glass/snapshot-freeze";

describe("屏闪阶段A 快照冻结判定", () => {
  test("冻结后无论 aged/stale/moved 多少帧，drawDom 重拍次数为 0", () => {
    let draws = 0;
    // 首帧拍一次
    if (shouldTakeSnapshot({ frozen: true, hasSnapshot: false, invalidated: false, baseAgain: true })) draws++;
    // 冻结期模拟 3600 帧（60 秒）：baseAgain 恒真也不重拍
    for (let i = 0; i < 3600; i++) {
      if (shouldTakeSnapshot({ frozen: true, hasSnapshot: true, invalidated: false, baseAgain: true })) draws++;
    }
    expect(draws).toBe(1);
  });

  test("受控失效只重拍一次", () => {
    expect(shouldTakeSnapshot({ frozen: true, hasSnapshot: true, invalidated: true, baseAgain: false })).toBe(true);
    // 重拍后 invalidated 清掉，恢复冻结
    expect(shouldTakeSnapshot({ frozen: true, hasSnapshot: true, invalidated: false, baseAgain: true })).toBe(false);
  });

  test("非冻结路径保持原判定", () => {
    expect(shouldTakeSnapshot({ frozen: false, hasSnapshot: true, invalidated: false, baseAgain: true })).toBe(true);
    expect(shouldTakeSnapshot({ frozen: false, hasSnapshot: true, invalidated: false, baseAgain: false })).toBe(false);
  });
});
