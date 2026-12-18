import { verifyCandidate } from "./publications";
/**
 * P0.2-2 后台正文验证队列（方案定稿 PLAN-P0.2-2-FINAL）。
 *
 * 只做一件事：对 unverified 条目提前执行与用户点击完全相同的
 * fetchArticle（同质量门/标题校验/失败分类/判定回写/fetchAttempts），
 * origin=queue、永不 force。不产生新口径、不隐藏失败：覆盖上升时
 * verified-failed 会上升，这是诚实成本。
 *
 * 冻结参数：并发 2、单域名并发 1、域名派发间隔 20s、滚动预算
 * 150/h + 1500/日、默认关（VERIFY_QUEUE_ENABLED）、启动补扫 5min、
 * 周期复扫 15min。信号量让行 active>=3 暂停派发。
 * 预算以持久化派发事件重启恢复；覆盖率四统计防分母美化。
 */
import { ArticleError, isArticleFetchInFlight } from "./article";
import {
  getVerdictsByKeys,
  MIN_QUEUE_RETRY_MS, SHORT_TTL_CATEGORIES,
  loadDispatchEvents,
  recentDomainVerdictStats,
  recordDispatchEvent,
  verdictIsFresh,
  type ArticleVerdict,
} from "./articleVerdicts";
import { articleFetchLoad } from "./resolveUrl";
import { normalizeUrl } from "./rss";
import type { NewsItem } from "./schema";

export const VERIFY_QUEUE_PARAMS = {
  concurrency: 2,
  perDomainConcurrency: 1,
  domainIntervalMs: 20_000,
  hourBudget: 150,
  dayBudget: 1500,
  bootScanDelayMs: 5 * 60_000,
  rescanIntervalMs: 15 * 60_000,
  semaphoreYieldAt: 3,
  agingMs: 2 * 60 * 60_000,
  errorCooldownMs: 60 * 60_000,
  shortTtlMinReverifyMs: MIN_QUEUE_RETRY_MS,
} as const;

export function verifyQueueEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.VERIFY_QUEUE_ENABLED === "1" || env.VERIFY_QUEUE_ENABLED === "true";
}

export type QueueCandidate = {
  requested?: boolean;
  fingerprint?: string;
  key: string;
  url: string;
  title: string;
  source: string;
  tier: 1 | 2 | 3;
  channelIds: string[];
  /** 主频道（决定公平轮转计数）：候选首次/最优档所在频道 */
  primaryChannelId?: string;
  /** 主频道当前 verified-full 占比（频道公平分配，2026-12-18） */
  channelVerifiedRatio?: number;
  /** 档内排序键：越小越先（P1 热点序/global 序，P2 轮转位，P3 时间序） */
  sortKey: number;
  /** 近窗口域名失败率高：本档内排后，只降权不跳过 */
  demoted: boolean;
  enqueuedAt: number;
};

export type SnapshotStats = {
  total: number;
  verified: number;
  unverifiedKeys: Set<string>;
  allKeys: Set<string>;
};

type FetchOutcome = {
  contentStatus?: string;
  fetchAttempts?: string[];
  fetchOrigin?: string;
  category?: string;
};

export type VerifyQueueDeps = {
  now: () => number;
  enabled: () => boolean;
  isRefreshing: () => boolean;
  fetchLoad: () => { active: number; waiting: number };
  isInFlight: (url: string) => boolean;
  fetch: (c: QueueCandidate) => Promise<FetchOutcome>;
  verdictsForKeys: (keys: string[]) => Promise<Map<string, ArticleVerdict>>;
  domainStats: () => Promise<Map<string, { failed: number; total: number }>>;
  persistDispatch: (at: number, key: string) => Promise<void>;
  loadDispatch: () => Promise<number[]>;
};


const HOUR = 3600_000;
const DAY = 24 * HOUR;
// Allow one hour's initial burst, then spread the remaining daily allowance
// across 24h. Reconstruct from actual dispatch times, including after restart.
// For each suffix of n dispatches: n+1 <= burst + elapsed/refillInterval.
export function dispatchBudget(stamps: number[], now: number) {
  const { hourBudget: burst, dayBudget: cap } = VERIFY_QUEUE_PARAMS;
  // Leave one refill interval before the oldest dispatch rolls out.
  const interval = Math.ceil(DAY / (cap - burst + 1));
  const day = stamps.length; // sorted oldest first, expired entries already removed
  let hour = 0;
  let next = now;
  for (let i = day - 1; i >= 0; i--) {
    const at = stamps[i];
    if (at > now - HOUR) hour++;
    const n = day - i;
    if (n >= burst) next = Math.max(next, Math.min(at + DAY, at + (n + 1 - burst) * interval));
  }
  if (hour >= burst) next = Math.max(next, stamps[day - burst] + HOUR);
  if (day >= cap) next = Math.max(next, stamps[day - cap] + DAY);
  return { hour, day, next, reason: day >= cap ? "day" : hour >= burst ? "hour" : next > now ? "pacing" : null };
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function realUrlOf(item: NewsItem): string | null {
  for (const cand of [item.canonicalUrl, item.originalUrl, item.url]) {
    if (!cand) continue;
    try {
      const u = new URL(cand);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      if (u.hostname.toLowerCase().includes("news.google.com")) continue;
      return cand;
    } catch { /* 下一个候选 */ }
  }
  return null;
}

/**
 * 从频道快照构建候选（纯函数供测试）：只收 unverified 且有真实原文 URL；
 * P1 热点代表+global，P2 每频道前 5（轮转 sortKey=index），P3 其余
 * exact 时间新→旧、时间不确定排末尾不删除。同键合并取最高档、
 * channelIds 并集、标题冲突计数（不静默吞掉）。
 */
export function buildCandidates(
  channels: { id: string; items: (NewsItem & { fingerprint?: string })[] }[],
  hotKeys: string[],
  domainStats: Map<string, { failed: number; total: number }>,
  now: number,
): { candidates: QueueCandidate[]; snapshot: SnapshotStats; mergedTitleConflict: number } {
  const hotRank = new Map(hotKeys.map((k, i) => [k, i]));
  const byKey = new Map<string, QueueCandidate>();
  const allKeys = new Set<string>();
  const unverifiedKeys = new Set<string>();
  let total = 0;
  let verified = 0;
  let mergedTitleConflict = 0;

  const demotedFor = (url: string) => {
    const st = domainStats.get(hostOf(url).replace(/^www\./, ""));
    return Boolean(st && st.failed >= 2 && st.failed / st.total >= 0.5);
  };

  // 频道公平分配（2026-12-18 Ethan 拍板）：先算每频道 verified-full
  // 占比，候选带主频道占比进排序——零已验证频道优先，其次低覆盖。
  const channelRatio = new Map(channels.map((ch) => {
    const total = ch.items.length;
    const full = ch.items.filter((i) => i.readerState === "verified-full").length;
    return [ch.id, total ? full / total : 0] as const;
  }));

  channels.forEach((ch, chIdx) => {
    ch.items.forEach((item, idx) => {
      total++;
      const url = realUrlOf(item);
      const key = url ? normalizeUrl(url) : null;
      if (key) allKeys.add(key);
      if (item.readerState && item.readerState !== "unverified") {
        if (item.readerState !== "unresolvable") verified++;
        return;
      }
      if (!url || !key) return;
      unverifiedKeys.add(key);
      let tier: 1 | 2 | 3;
      let sortKey: number;
      if (hotRank.has(key)) {
        tier = 1; sortKey = hotRank.get(key)!;
      } else if (ch.id === "global") {
        tier = 1; sortKey = 1000 + idx;
      } else if (idx < 5) {
        tier = 2; sortKey = idx * 100 + chIdx;
      } else {
        tier = 3;
        const t = item.publishedAtKind === "exact" && item.publishedAt
          ? Date.parse(item.publishedAt) : NaN;
        sortKey = Number.isFinite(t) ? -t / 1000 : Number.MAX_SAFE_INTEGER - idx;
      }
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, {
          key, url, title: item.title, source: item.source, fingerprint: item.fingerprint,
          tier, channelIds: [ch.id], primaryChannelId: ch.id,
          channelVerifiedRatio: channelRatio.get(ch.id) ?? 0, sortKey,
          demoted: demotedFor(url), enqueuedAt: now,
        });
        return;
      }
      if (!existing.channelIds.includes(ch.id)) existing.channelIds.push(ch.id);
      if (tier < existing.tier || (tier === existing.tier && sortKey < existing.sortKey)) {
        if (existing.title !== item.title) mergedTitleConflict++;
        existing.tier = tier;
        existing.sortKey = sortKey;
        existing.title = item.title;
        existing.source = item.source;
        existing.fingerprint = item.fingerprint;
        existing.url = url;
      } else if (existing.title !== item.title) {
        mergedTitleConflict++;
      }
    });
  });
  return {
    candidates: [...byKey.values()],
    snapshot: { total, verified, unverifiedKeys, allKeys },
    mergedTitleConflict,
  };
}

export class VerifyQueue {
  private queue = new Map<string, QueueCandidate>();
  private inFlight = new Map<string, QueueCandidate>();
  private domainLastDispatch = new Map<string, number>();
  /** 本进程每频道已派发数（公平轮转：同覆盖档内派得少的频道先） */
  private channelDispatches = new Map<string, number>();
  private dispatchStamps: number[] = [];
  private budgetLoaded = false;
  private pumping = false;
  private snapshotKeys = new Set<string>();
  private lastAttempt = new Map<string, { at: number; category: string }>();
  private cooldownUntil = new Map<string, number>();
  private sinceBoot = Date.now();
  private lastScanAt: number | null = null;
  private lastDispatchAt: number | null = null;
  private wasEnabled = false;
  // 覆盖率四统计基线（开启时固定样本，不事后替换）
  private baseline: { keys: Set<string>; at: number } | null = null;
  private seenUnverified = new Set<string>();
  private lastSnapshot: SnapshotStats | null = null;
  counters = {
    enqueued: 0, dispatched: 0,
    verifiedFull: 0, verifiedSummary: 0, verifiedFailed: 0,
    failedByCategory: {} as Record<string, number>,
    skippedAlreadyVerified: 0, skippedInFlight: 0, droppedStale: 0,
    budgetRefunded: { cache: 0, negativeCache: 0, circuit: 0 },
    mergedTitleConflict: 0, queueErrors: 0,
  };

  constructor(private deps: VerifyQueueDeps) {}

  private pruneStamps(now: number) {
    const cutoff = now - 24 * 60 * 60_000;
    this.dispatchStamps = this.dispatchStamps.filter((t) => t > cutoff);
  }
  private budgetUsed(now: number) {
    this.pruneStamps(now);
    return dispatchBudget(this.dispatchStamps, now);
  }
  private budgetAvailable(now: number) {
    const u = this.budgetUsed(now);
    return !u.reason;
  }

  /** 启动/重启：以持久化派发事件重建滚动预算。 */
  async restoreBudget(): Promise<void> {
    this.dispatchStamps = (await this.deps.loadDispatch()).sort((a, b) => a - b);
    this.budgetLoaded = true;
  }

  /**
   * 扫描入队（与派发解耦）。关闭期间零执行零副作用。
   * 入队条件：unverified（构建层保证）、不在队/在途、不在最小重验
   * 间隔/错误冷却内、无新鲜判定。
   */
  // A click only promotes an existing candidate, never a URL or a budget exception.
  prioritize(fingerprint:string): boolean {
    if (!this.deps.enabled()) return false;
    if ([...this.inFlight.values()].some(c=>c.fingerprint===fingerprint)) return true;
    const entry = [...this.queue.values()].find(c=>c.fingerprint===fingerprint);
    if (!entry) return false;
    entry.requested = true;
    void this.pump();
    return true;
  }

  async scan(
    channels: { id: string; items: NewsItem[] }[],
    hotKeys: string[],
    requested?: string,
  ): Promise<void> {
    if (!this.deps.enabled()) { this.wasEnabled = false; return; }
    if (!this.budgetLoaded) await this.restoreBudget();
    const now = this.deps.now();
    const stats = await this.deps.domainStats();
    const { candidates, snapshot, mergedTitleConflict } =
      buildCandidates(channels, hotKeys, stats, now);
    this.counters.mergedTitleConflict += mergedTitleConflict;
    this.snapshotKeys = snapshot.allKeys;
    this.lastSnapshot = snapshot;
    this.lastScanAt = now;
    if (!this.wasEnabled || !this.baseline) {
      // 开启时固定样本：原始积压 unverified 键集，之后不替换
      this.baseline = { keys: new Set(snapshot.unverifiedKeys), at: now };
      this.seenUnverified = new Set(snapshot.unverifiedKeys);
    }
    for (const k of snapshot.unverifiedKeys) this.seenUnverified.add(k);
    this.wasEnabled = true;

    const verdicts = await this.deps.verdictsForKeys(candidates.map((c) => c.key));
    for (const c of candidates) {
      if (this.queue.has(c.key) || this.inFlight.has(c.key)) {
        const existing = this.queue.get(c.key);
        if (existing) {
          for (const id of c.channelIds) {
            if (!existing.channelIds.includes(id)) existing.channelIds.push(id);
          }
          if (c.tier < existing.tier) {
            existing.tier = c.tier;
            existing.sortKey = c.sortKey;
          }
          existing.primaryChannelId = c.primaryChannelId;
          existing.channelVerifiedRatio = c.channelVerifiedRatio;
        }
        continue;
      }
      if ((this.cooldownUntil.get(c.key) ?? 0) > now) continue;
      const v = verdicts.get(c.key);
      if (v && verdictIsFresh(v, now)) continue;
      // 短 TTL 类最小重验间隔 2h（判定行或队列自身记录，取较新者）
      const lastQ = this.lastAttempt.get(c.key);
      const lastCat = lastQ && (!v || lastQ.at >= v.checkedAt)
        ? { at: lastQ.at, category: lastQ.category }
        : v ? { at: v.checkedAt, category: v.category ?? "" } : null;
      if (lastCat && SHORT_TTL_CATEGORIES.has(lastCat.category) &&
          now - lastCat.at < VERIFY_QUEUE_PARAMS.shortTtlMinReverifyMs) continue;
      this.queue.set(c.key, c);
      this.counters.enqueued++;
    }
    // 内存表剪枝
    for (const [k, t] of this.cooldownUntil) if (t <= now) this.cooldownUntil.delete(k);
    for (const [k, a] of this.lastAttempt) {
      if (now - a.at > 24 * 60 * 60_000) this.lastAttempt.delete(k);
    }
    if (!requested || !this.prioritize(requested)) void this.pump();
  }

  private effectiveTier(c: QueueCandidate, now: number): number {
    return now - c.enqueuedAt > VERIFY_QUEUE_PARAMS.agingMs
      ? Math.max(1, c.tier - 1) : c.tier;
  }
  /** 覆盖档：0=零已验证，1=<5%，2=<15%，3=其余。 */
  private coverageBucket(c: QueueCandidate, now: number): number {
    // aging 防饿死：等待 >2h 升入最高公平档，不被零覆盖频道无限压后
    if (now - c.enqueuedAt > VERIFY_QUEUE_PARAMS.agingMs) return 0;
    const r = c.channelVerifiedRatio ?? 0;
    return r <= 0 ? 0 : r < 0.05 ? 1 : r < 0.15 ? 2 : 3;
  }
  private sorted(now: number): QueueCandidate[] {
    const aged = (c: QueueCandidate) =>
      now - c.enqueuedAt > VERIFY_QUEUE_PARAMS.agingMs;
    const dispatched = (c: QueueCandidate) =>
      this.channelDispatches.get(c.primaryChannelId ?? c.channelIds[0] ?? "") ?? 0;
    return [...this.queue.values()].sort((a, b) =>
      Number(!!b.requested) - Number(!!a.requested) ||
      // 频道公平（2026-12-18）：零已验证频道先、低覆盖次之；同档内
      // 按本进程已派发数轮转，防少数频道吃掉预算。预算/限速参数不变，
      // 同频道内仍走原 tier/demoted/aging/sortKey 优先级。
      this.coverageBucket(a, now) - this.coverageBucket(b, now) ||
      dispatched(a) - dispatched(b) ||
      this.effectiveTier(a, now) - this.effectiveTier(b, now) ||
      Number(a.demoted) - Number(b.demoted) ||
      // aging 升档者档内按入队时间优先于未升档者（防饿死）
      Number(aged(b)) - Number(aged(a)) ||
      (aged(a) && aged(b) ? a.enqueuedAt - b.enqueuedAt : a.sortKey - b.sortKey) ||
      a.enqueuedAt - b.enqueuedAt);
  }

  /** 调度循环：串行检查与派发（信号量让行检查不与派发竞态）。 */
  async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (;;) {
        if (!this.deps.enabled() || this.deps.isRefreshing()) return;
        if (this.inFlight.size >= VERIFY_QUEUE_PARAMS.concurrency) return;
        const load = this.deps.fetchLoad();
        if (load.active >= VERIFY_QUEUE_PARAMS.semaphoreYieldAt || load.waiting > 0) return;
        const now = this.deps.now();
        if (!this.budgetAvailable(now)) return;
        const picked = await this.pick(now);
        if (!picked) return;
        this.dispatch(picked, now);
      }
    } finally {
      this.pumping = false;
    }
  }

  private async pick(now: number): Promise<QueueCandidate | null> {
    for (const c of this.sorted(now)) {
      // stale：已离开快照剔除，不占预算（离开不算已验证）
      if (this.lastSnapshot && !this.snapshotKeys.has(c.key)) {
        this.queue.delete(c.key);
        this.counters.droppedStale++;
        continue;
      }
      const host = hostOf(c.url);
      const domainBusy = [...this.inFlight.values()]
        .some((x) => hostOf(x.url) === host);
      if (domainBusy) continue;
      const last = this.domainLastDispatch.get(host) ?? 0;
      if (now - last < VERIFY_QUEUE_PARAMS.domainIntervalMs) continue;
      // 用户已在抓同一 URL：跳过不占预算，用户已在替队列验证
      if (this.deps.isInFlight(c.url)) {
        this.queue.delete(c.key);
        this.counters.skippedInFlight++;
        continue;
      }
      const v = (await this.deps.verdictsForKeys([c.key])).get(c.key);
      if (v && (verdictIsFresh(v, now) || (SHORT_TTL_CATEGORIES.has(v.category ?? "") &&
          now - v.checkedAt < VERIFY_QUEUE_PARAMS.shortTtlMinReverifyMs))) {
        this.queue.delete(c.key);
        this.counters.skippedAlreadyVerified++;
        continue;
      }
      return c;
    }
    return null;
  }

  private dispatch(c: QueueCandidate, now: number): void {
    this.queue.delete(c.key);
    this.inFlight.set(c.key, c);
    this.domainLastDispatch.set(hostOf(c.url), now);
    const pc = c.primaryChannelId ?? c.channelIds[0];
    if (pc) this.channelDispatches.set(pc, (this.channelDispatches.get(pc) ?? 0) + 1);
    this.lastDispatchAt = now;
    this.counters.dispatched++;
    // 预算预扣：结果分类后 cache/负缓存/熔断退还
    this.dispatchStamps.push(now);
    const stamp = now;
    void (async () => {
      try {
        const r = await this.deps.fetch(c);
        await this.settle(c, stamp, r, null);
      } catch (err) {
        await this.settle(c, stamp, null, err);
      } finally {
        this.inFlight.delete(c.key);
        void this.pump();
      }
    })();
  }

  private async settle(
    c: QueueCandidate,
    stamp: number,
    r: FetchOutcome | null,
    err: unknown,
  ): Promise<void> {
    const attempts = r?.fetchAttempts ??
      (err instanceof ArticleError ? err.fetchAttempts : undefined) ?? [];
    const origin = r?.fetchOrigin ??
      (err instanceof ArticleError ? err.fetchOrigin : undefined);
    const hitOrigin = attempts.some(
      (a) => a === "primary" || a.startsWith("alternate:"));
    if (origin === "user") {
      // singleflight 合并了用户先发起的请求：不重复计预算、不算队列产出
      this.removeStamp(stamp);
      this.counters.skippedInFlight++;
      return;
    }
    if (!hitOrigin && err === null || !hitOrigin && err instanceof ArticleError) {
      this.removeStamp(stamp);
      if (attempts.includes("cache")) this.counters.budgetRefunded.cache++;
      else if (attempts.includes("negative-cache")) this.counters.budgetRefunded.negativeCache++;
      else if (attempts.includes("circuit-open")) this.counters.budgetRefunded.circuit++;
    } else {
      // 真打原文站（或未知异常保守计）：持久化派发事件，重启不漏计
      await this.deps.persistDispatch(stamp, c.key);
    }
    if (r) {
      if (r.contentStatus === "SUCCESS_FULL") this.counters.verifiedFull++;
      else if (r.contentStatus === "SUCCESS_SUMMARY") this.counters.verifiedSummary++;
      this.lastAttempt.set(c.key, { at: stamp, category: "ok" });
    } else if (err instanceof ArticleError) {
      this.counters.verifiedFailed++;
      const cat = err.category ?? "http-error";
      this.counters.failedByCategory[cat] =
        (this.counters.failedByCategory[cat] ?? 0) + 1;
      this.lastAttempt.set(c.key, { at: stamp, category: cat });
    } else {
      // 非 ArticleError 异常：隔离计数 + 冷却防热循环，调度不中断
      this.counters.queueErrors++;
      this.cooldownUntil.set(
        c.key, this.deps.now() + VERIFY_QUEUE_PARAMS.errorCooldownMs);
      console.warn("[verify-queue] 任务异常（已隔离）:", (err as Error)?.message);
    }
  }
  private removeStamp(stamp: number) {
    const i = this.dispatchStamps.indexOf(stamp);
    if (i >= 0) this.dispatchStamps.splice(i, 1);
  }

  /** 只读状态（决策 3：不含 URL/标题/域名列表，无写入操作）。 */
  async status() {
    const now = this.deps.now();
    const used = this.budgetUsed(now);
    const snap = this.lastSnapshot;
    let coverage: Record<string, unknown> | null = null;
    if (snap && this.baseline) {
      const baseKeys = [...this.baseline.keys];
      const verdicts = await this.deps.verdictsForKeys(baseKeys);
      let baseVerified = 0;
      let baseLeft = 0;
      for (const k of baseKeys) {
        const v = verdicts.get(k);
        if (v && verdictIsFresh(v, now)) baseVerified++;
        else if (!snap.allKeys.has(k)) baseLeft++;
      }
      coverage = {
        currentSnapshot: snap.total
          ? { verified: snap.verified, total: snap.total, rate: snap.verified / snap.total }
          : null,
        baselineSample: {
          total: baseKeys.length,
          verified: baseVerified,
          leftSnapshot: baseLeft,
          stillUnverified: baseKeys.length - baseVerified - baseLeft,
        },
        leftSnapshot: baseLeft,
        newUnverified: [...this.seenUnverified]
          .filter((k) => !this.baseline!.keys.has(k)).length,
      };
    }
    return {
      enabled: this.deps.enabled(),
      sinceBoot: new Date(this.sinceBoot).toISOString(),
      queueLength: this.queue.size,
      inFlight: this.inFlight.size,
      budget: {
        hourUsed: used.hour, hourCap: VERIFY_QUEUE_PARAMS.hourBudget,
        dayUsed: used.day, dayCap: VERIFY_QUEUE_PARAMS.dayBudget,
        waitingFor: used.reason,
        nextBudgetAt: used.next > now ? new Date(used.next).toISOString() : null,
      },
      counters: this.counters,
      lastScanAt: this.lastScanAt ? new Date(this.lastScanAt).toISOString() : null,
      lastDispatchAt: this.lastDispatchAt
        ? new Date(this.lastDispatchAt).toISOString() : null,
      coverage,
    };
  }
}

/** 生产单例：快照提供方由 index.ts 注入（避免循环依赖）。 */
let snapshotProvider: (() => Promise<{
  channels: { id: string; items: NewsItem[] }[];
  hotKeys: string[];
}>) | null = null;
export function setVerifySnapshotProvider(fn: typeof snapshotProvider): void {
  snapshotProvider = fn;
}

export const verifyQueue = new VerifyQueue({
  now: () => Date.now(),
  enabled: () => verifyQueueEnabled(),
  isRefreshing: () => false, // index.ts 注入真实值
  fetchLoad: () => articleFetchLoad(),
  isInFlight: (url) => isArticleFetchInFlight(url),
  fetch: verifyCandidate,
  verdictsForKeys: async (keys) => {
    const verdicts = await getVerdictsByKeys(keys);
    // Publication evidence controls positive caching. Never bypass a negative verdict.
    for (const [key,v] of verdicts) if (v.verdict === "ok") verdicts.delete(key);
    return verdicts;
  },
  domainStats: () => recentDomainVerdictStats(),
  persistDispatch: (at, key) => recordDispatchEvent(at, key),
  loadDispatch: () => loadDispatchEvents(),
});

/** 刷新完成钩子/周期复扫入口：关闭时零执行。 */
export async function scanVerifyQueue(requested?:string): Promise<void> {
  if (!verifyQueueEnabled() || !snapshotProvider) return;
  try {
    const { channels, hotKeys } = await snapshotProvider();
    await verifyQueue.scan(channels, hotKeys, requested);
  } catch (err) {
    console.warn("[verify-queue] 扫描失败（跳过本轮）:", (err as Error).message);
  }
}

let timersStarted = false;
/** 启动定时器：5 分钟延迟补扫 + 15 分钟复扫 + 5 秒调度 tick 兜底。
 * 开关每次检查，关闭期间零扫描零派发。isRefreshing 由 index 注入。 */
export function startVerifyQueue(isRefreshing: () => boolean): void {
  (verifyQueue as unknown as { deps: VerifyQueueDeps }).deps.isRefreshing =
    isRefreshing;
  if (timersStarted) return;
  timersStarted = true;
  void verifyQueue.restoreBudget();
  setTimeout(() => void scanVerifyQueue(), VERIFY_QUEUE_PARAMS.bootScanDelayMs);
  setInterval(() => void scanVerifyQueue(), VERIFY_QUEUE_PARAMS.rescanIntervalMs);
  setInterval(() => void verifyQueue.pump(), 5_000);
}
