import { describe, expect, test } from "bun:test";
import { GoogleGateway, type GoogleOutcome } from "./translateGateway";

function fakeClock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
}

const ok = (text = "译文"): GoogleOutcome => ({ text, status: 200 });

describe("Google 全局网关 P0", () => {
  test("并发恒为 1 且 FIFO", async () => {
    const clock = fakeClock();
    const gw = new GoogleGateway({ minIntervalMs: 0, now: clock.now, sleep: clock.sleep });
    let active = 0;
    let maxActive = 0;
    const order: number[] = [];
    const task = (i: number) => async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      order.push(i);
      active--;
      return ok(String(i));
    };
    const results = await Promise.all([0, 1, 2, 3].map((i) => gw.run(task(i))));
    expect(maxActive).toBe(1);
    expect(order).toEqual([0, 1, 2, 3]);
    expect(results).toEqual(["0", "1", "2", "3"]);
  });

  test("请求间隔限速", async () => {
    const clock = fakeClock();
    const gw = new GoogleGateway({ minIntervalMs: 250, now: clock.now, sleep: clock.sleep });
    const starts: number[] = [];
    const task = async () => {
      starts.push(clock.now());
      return ok();
    };
    await Promise.all([gw.run(task), gw.run(task), gw.run(task)]);
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(250);
    expect(starts[2] - starts[1]).toBeGreaterThanOrEqual(250);
  });

  test("429 冷却：期内跳过不派发，退避指数增长，探测成功清零", async () => {
    const clock = fakeClock();
    const gw = new GoogleGateway({
      minIntervalMs: 0,
      cooldownBaseMs: 1000,
      cooldownMaxMs: 10_000,
      now: clock.now,
      sleep: clock.sleep,
    });
    let calls = 0;
    const limited = async (): Promise<GoogleOutcome> => {
      calls++;
      return { text: null, status: 429 };
    };
    expect(await gw.run(limited)).toBeNull();
    expect(gw.stats().cooldownUntil - clock.now()).toBe(1000);
    // 冷却期内直接跳过，task 不执行（调用方走备用提供方）
    expect(await gw.run(limited)).toBeNull();
    expect(calls).toBe(1);
    expect(gw.stats().skippedCooldown).toBe(1);
    // 冷却结束探测再 429：退避翻倍
    clock.advance(1000);
    expect(await gw.run(limited)).toBeNull();
    expect(calls).toBe(2);
    expect(gw.stats().cooldownUntil - clock.now()).toBe(2000);
    // 探测成功清零
    clock.advance(2000);
    expect(await gw.run(async () => ok())).toBe("译文");
    expect(gw.stats().consecutiveRateLimits).toBe(0);
    expect(gw.stats().cooldownUntil).toBe(0);
  });

  test("排队期间被 429 熔断的后续请求不再派发", async () => {
    const clock = fakeClock();
    const gw = new GoogleGateway({
      minIntervalMs: 0,
      cooldownBaseMs: 5000,
      now: clock.now,
      sleep: clock.sleep,
    });
    let calls = 0;
    const limited = async (): Promise<GoogleOutcome> => {
      calls++;
      return { text: null, status: 429 };
    };
    const results = await Promise.all([gw.run(limited), gw.run(limited), gw.run(limited)]);
    expect(results).toEqual([null, null, null]);
    expect(calls).toBe(1);
  });

  test("403 与反爬 blocked 熔断", async () => {
    const clock = fakeClock();
    const gw = new GoogleGateway({
      minIntervalMs: 0,
      blockedCooldownMs: 60_000,
      now: clock.now,
      sleep: clock.sleep,
    });
    expect(await gw.run(async () => ({ text: null, status: 403 }))).toBeNull();
    expect(gw.stats().cooldownUntil - clock.now()).toBe(60_000);
    let calls = 0;
    expect(
      await gw.run(async () => {
        calls++;
        return ok();
      }),
    ).toBeNull();
    expect(calls).toBe(0);
    clock.advance(60_000);
    expect(
      await gw.run(async () => ({ text: null, status: 200, blocked: true })),
    ).toBeNull();
    expect(gw.stats().blocked).toBe(2);
  });

  test("队列预估等待超上限直接跳过，不阻塞", async () => {
    const clock = fakeClock();
    const gw = new GoogleGateway({
      minIntervalMs: 1000,
      queueWaitMs: 1500,
      now: clock.now,
      sleep: clock.sleep,
    });
    const task = async () => ok();
    const pending = [gw.run(task), gw.run(task)];
    // 已排队 2 个，预估等待 2000 > 1500：第 3 个跳过
    expect(await gw.run(task)).toBeNull();
    expect(gw.stats().skippedQueue).toBe(1);
    await Promise.all(pending);
  });

  test("task 抛错只回 null，后续请求不受影响", async () => {
    const clock = fakeClock();
    const gw = new GoogleGateway({ minIntervalMs: 0, now: clock.now, sleep: clock.sleep });
    expect(
      await gw.run(async () => {
        throw new Error("network");
      }),
    ).toBeNull();
    expect(await gw.run(async () => ok())).toBe("译文");
  });
});
