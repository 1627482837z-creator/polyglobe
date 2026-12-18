/**
 * Google 免费翻译全局网关（P0，2026-12-18）。
 *
 * 标题与正文共用同一调度器：全局并发 1、请求间隔可配置，
 * 避免多用户/多批次叠加冲击无 SLA 的免费接口。
 * - 429：进入冷却，连续触发指数退避（base * 2^n，封顶 max）；
 *   冷却期内新请求直接跳过 Google（返回 null 走下一家），
 *   不排队等待、不阻塞新闻管线；冷却结束后的首个请求即探测，
 *   成功清零退避计数。
 * - 403 / 反爬 Sorry 页（blocked）：熔断冷却（默认更长），同样跳过。
 * - 队列有界：预估等待超过上限直接跳过走备用提供方，
 *   翻译失败只降级为原文/备用，绝不拖住新闻抓取与展示。
 * 配置（环境变量，毫秒）：TRANSLATION_GOOGLE_MIN_INTERVAL_MS（默认 250）、
 * TRANSLATION_GOOGLE_COOLDOWN_BASE_MS（默认 30000）、
 * TRANSLATION_GOOGLE_COOLDOWN_MAX_MS（默认 600000）、
 * TRANSLATION_GOOGLE_BLOCKED_COOLDOWN_MS（默认 600000）、
 * TRANSLATION_GOOGLE_QUEUE_WAIT_MS（默认 30000）。
 */

export type GoogleOutcome = {
  /** 译文；失败为 null */
  text: string | null;
  /** HTTP 状态；网络错误为 0 */
  status: number;
  /** 200 但返回反爬 Sorry 页等非译文内容 */
  blocked?: boolean;
};

export type GoogleGatewayOptions = {
  minIntervalMs?: number;
  cooldownBaseMs?: number;
  cooldownMaxMs?: number;
  blockedCooldownMs?: number;
  queueWaitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export type GoogleGatewayStats = {
  dispatched: number;
  skippedCooldown: number;
  skippedQueue: number;
  rateLimited: number;
  blocked: number;
  consecutiveRateLimits: number;
  cooldownUntil: number;
  queued: number;
};

function envMs(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

export class GoogleGateway {
  private chain: Promise<unknown> = Promise.resolve();
  private queued = 0;
  private lastStart = 0;
  private cooldownUntil = 0;
  private consecutiveRateLimits = 0;
  private dispatched = 0;
  private skippedCooldown = 0;
  private skippedQueue = 0;
  private rateLimited = 0;
  private blockedCount = 0;

  private readonly minIntervalMs: number;
  private readonly cooldownBaseMs: number;
  private readonly cooldownMaxMs: number;
  private readonly blockedCooldownMs: number;
  private readonly queueWaitMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: GoogleGatewayOptions = {}) {
    this.minIntervalMs =
      opts.minIntervalMs ?? envMs("TRANSLATION_GOOGLE_MIN_INTERVAL_MS", 250);
    this.cooldownBaseMs =
      opts.cooldownBaseMs ?? envMs("TRANSLATION_GOOGLE_COOLDOWN_BASE_MS", 30_000);
    this.cooldownMaxMs =
      opts.cooldownMaxMs ?? envMs("TRANSLATION_GOOGLE_COOLDOWN_MAX_MS", 600_000);
    this.blockedCooldownMs =
      opts.blockedCooldownMs ??
      envMs("TRANSLATION_GOOGLE_BLOCKED_COOLDOWN_MS", 600_000);
    this.queueWaitMs =
      opts.queueWaitMs ?? envMs("TRANSLATION_GOOGLE_QUEUE_WAIT_MS", 30_000);
    this.now = opts.now ?? Date.now;
    this.sleep =
      opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  stats(): GoogleGatewayStats {
    return {
      dispatched: this.dispatched,
      skippedCooldown: this.skippedCooldown,
      skippedQueue: this.skippedQueue,
      rateLimited: this.rateLimited,
      blocked: this.blockedCount,
      consecutiveRateLimits: this.consecutiveRateLimits,
      cooldownUntil: this.cooldownUntil,
      queued: this.queued,
    };
  }

  /**
   * 经全局调度执行一次 Google 请求。冷却中或队列过长时不执行 task，
   * 返回 null，调用方走备用提供方。并发恒为 1（FIFO）。
   */
  run(task: () => Promise<GoogleOutcome>): Promise<string | null> {
    if (this.now() < this.cooldownUntil) {
      this.skippedCooldown++;
      return Promise.resolve(null);
    }
    // 预估排队等待：已排队任务每个至少占一个间隔
    if (this.queued * this.minIntervalMs > this.queueWaitMs) {
      this.skippedQueue++;
      return Promise.resolve(null);
    }
    this.queued++;
    const result = this.chain.then(async () => {
      this.queued--;
      // 排队期间可能已被前一个请求的 429/403 熔断：不再派发
      if (this.now() < this.cooldownUntil) {
        this.skippedCooldown++;
        return null;
      }
      const wait = this.lastStart + this.minIntervalMs - this.now();
      if (wait > 0) await this.sleep(wait);
      this.lastStart = this.now();
      this.dispatched++;
      let outcome: GoogleOutcome;
      try {
        outcome = await task();
      } catch {
        return null;
      }
      if (outcome.status === 429) {
        this.rateLimited++;
        const backoff = Math.min(
          this.cooldownMaxMs,
          this.cooldownBaseMs * 2 ** this.consecutiveRateLimits,
        );
        this.consecutiveRateLimits++;
        this.cooldownUntil = this.now() + backoff;
        return null;
      }
      if (outcome.status === 403 || outcome.blocked) {
        this.blockedCount++;
        this.cooldownUntil = Math.max(
          this.cooldownUntil,
          this.now() + this.blockedCooldownMs,
        );
        return null;
      }
      if (outcome.text) {
        // 探测/正常成功：清零退避
        this.consecutiveRateLimits = 0;
        this.cooldownUntil = 0;
      }
      return outcome.text;
    });
    // 链本身永不 reject，后续任务不受前一个失败影响
    this.chain = result.catch(() => null);
    return result;
  }
}

/** 全进程唯一实例：标题、正文、多用户请求全部共享。 */
export let googleGateway = new GoogleGateway();

/** 仅供测试隔离：重置全局网关状态（生产代码不得调用）。 */
export function resetGoogleGatewayForTests(opts: GoogleGatewayOptions = {}): void {
  googleGateway = new GoogleGateway({ minIntervalMs: 0, ...opts });
}
