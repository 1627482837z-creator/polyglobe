/**
 * 并发闸门（B1）：全进程共享，并发上限默认 1，相邻请求最小间隔 1.5s（令牌桶的
 * 简化实现：记录上次放行时间，未到间隔就 sleep 等待）。单进程内串行排队。
 */

export type GateDeps = {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class AiGate {
  private readonly maxConcurrency: number;
  private readonly minIntervalMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private active = 0;
  private lastStart = -Infinity;
  private readonly waiters: (() => void)[] = [];

  constructor(opts: { maxConcurrency: number; minIntervalMs: number } & GateDeps) {
    this.maxConcurrency = Math.max(1, Math.floor(opts.maxConcurrency));
    this.minIntervalMs = Math.max(0, Math.floor(opts.minIntervalMs));
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? defaultSleep;
  }

  /** 当前在途数量（测试/诊断用）。 */
  get inFlight(): number {
    return this.active;
  }

  private async acquireSlot(): Promise<void> {
    if (this.active < this.maxConcurrency) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.active++;
  }

  private releaseSlot(): void {
    this.active--;
    const next = this.waiters.shift();
    if (next) next();
  }

  /** 取得一次调用许可，返回 release 函数（务必在 finally 里调用）。 */
  async acquire(): Promise<() => void> {
    await this.acquireSlot();
    try {
      if (this.minIntervalMs > 0) {
        const wait = this.lastStart + this.minIntervalMs - this.now();
        if (wait > 0) await this.sleep(wait);
      }
      this.lastStart = this.now();
    } catch (err) {
      this.releaseSlot();
      throw err;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.releaseSlot();
    };
  }
}

const gates = new Map<string, AiGate>();

/** 按 baseUrl|model 进程内复用同一个闸门（不同模型互不阻塞）。 */
export function gateFor(key: string, opts: { maxConcurrency: number; minIntervalMs: number } & GateDeps): AiGate {
  let gate = gates.get(key);
  if (!gate) {
    gate = new AiGate(opts);
    gates.set(key, gate);
  }
  return gate;
}