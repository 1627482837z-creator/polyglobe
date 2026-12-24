/**
 * X 实时动态 · 后台采集器。
 *
 * 设计原则：
 *  - 仅后台定时执行，/api/x/feed 只读 SQLite，绝不在用户请求路径调用 xdataapi；
 *  - 请求前预留最大可能扣费（reserveHold），响应后按 credits_charged / balance_remaining 结算；
 *  - 超时/断网（扣费未知）→ 冻结预留并暂停，不自动重试；
 *  - 401/403 → 暂停等待凭证修复；429 → 按 Retry-After 退避；5xx → 短退避；
 *  - 每日 100 credits 上限 + 余额保护线 100 + 每日 100 次空结果分别计算；
 *  - 只写独立 x.db；失败不影响主站新闻/地球。
 */
import { XDataMeta, XDataRequestOptions, XDataResult, XDataTweet, XDataUser, xdataRequest } from "./xdata";
import {
  X_LEGACY_ACCOUNTS,
  X_BALANCE_FLOOR,
  X_DAILY_CREDIT_CAP,
  X_EMPTY_POLL_LIMIT_PER_DAY,
  X_MAX_FUTURE_SKEW_MS,
  X_STALE_WINDOW_MS,
  XStore,
  type StoredXPost,
  type XRunRecord,
} from "./store";
import { detectCountriesInText } from "./countries";

export interface XCollectorOptions {
  apiKey?: string;
  intervalMs?: number;
  initialDelayMs?: number;
  pollCount?: number;
  enabled?: boolean;
  fetchFn?: typeof fetch;
  now?: () => number;
  minRequestGapMs?: number;
}

export interface RunOnceResult {
  status: string;
  reason: string | null;
  nextDelayMs: number;
  newPosts: number;
  items: number;
  creditsCharged: number;
  balanceRemaining: number | null;
  cursorAdvanced: boolean;
}

export const X_MIN_POLL_INTERVAL_MS = 30 * 60_000;
const X_NEXT_POLL_META = "next_poll_not_before";

export function resolveXPollIntervalMs(value: unknown = process.env.X_POLL_INTERVAL_MS): number {
  const n = Number(value ?? X_MIN_POLL_INTERVAL_MS);
  return Number.isFinite(n) ? Math.max(X_MIN_POLL_INTERVAL_MS, n) : X_MIN_POLL_INTERVAL_MS;
}

const BUSINESS_TZ_OFFSET_MS = 0; // 账本按 UTC ISO 记录；滚动 24h 窗口不依赖时区

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function canonicalTweetUrl(raw: string | undefined, handle: string, id: string): string {
  if (raw) {
    try {
      const u = new URL(raw);
      if (/^(www\.|mobile\.)?(x|twitter)\.com$/i.test(u.hostname)) {
        const m = /^\/([A-Za-z0-9_]{1,15}|i)\/status\/(\d{1,25})/.exec(u.pathname);
        if (m) return `https://x.com/${handle}/status/${id}`;
      }
    } catch { /* fall through */ }
  }
  return `https://x.com/${handle}/status/${id}`;
}

export class XCollector {
  readonly store: XStore;
  readonly intervalMs: number;
  readonly initialDelayMs: number;
  readonly pollCount: number;
  readonly enabled: boolean;
  private readonly fetchFn?: typeof fetch;
  private readonly now: () => number;
  private readonly minRequestGapMs: number;
  private lastRequestAt = 0;
  readonly apiKey: string;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  nextPollAt: string | null = null;

  constructor(store: XStore, opts: XCollectorOptions = {}) {
    this.store = store;
    this.apiKey = (opts.apiKey ?? process.env.XDATA_API_KEY ?? "").trim();
    this.intervalMs = resolveXPollIntervalMs(opts.intervalMs ?? process.env.X_POLL_INTERVAL_MS);
    this.initialDelayMs = Math.max(0, Number(opts.initialDelayMs ?? process.env.X_INITIAL_DELAY_MS ?? 5_000) || 0);
    this.pollCount = clampInt(opts.pollCount ?? process.env.X_POLL_COUNT ?? 5, 1, 20, 5);
    this.enabled = opts.enabled ?? (process.env.X_COLLECTION_ENABLED !== "false" && process.env.X_COLLECTION_ENABLED !== "0");
    this.fetchFn = opts.fetchFn;
    this.now = opts.now ?? (() => Date.now());
    // xdataapi 未付费档限速 1 req/s：/me → profiles → tweets 连续调用必须留间隔，否则必吃 429。
    this.minRequestGapMs = Math.max(0, Number(opts.minRequestGapMs ?? process.env.X_MIN_REQUEST_GAP_MS ?? 1_200) || 0);
  }

  /** 统一出口：所有真实 xdataapi 请求都经过这里，并保证相邻请求间隔 ≥ minRequestGapMs。 */
  private async pacedRequest<T>(opts: Omit<XDataRequestOptions, "apiKey" | "fetchFn">): Promise<XDataResult<T>> {
    if (this.minRequestGapMs > 0 && this.lastRequestAt > 0) {
      const wait = this.lastRequestAt + this.minRequestGapMs - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    }
    this.lastRequestAt = Date.now();
    const result = await xdataRequest<T>({ ...opts, apiKey: this.apiKey, fetchFn: this.fetchFn });
    this.lastRequestAt = Date.now();
    return result;
  }

  start(): void {
    if (!this.enabled || !this.apiKey) {
      this.nextPollAt = null;
      return;
    }
    this.schedule(Math.max(this.initialDelayMs, this.cooldownRemaining()));
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.nextPollAt = null;
  }

  private schedule(delayMs: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.nextPollAt = new Date(this.now() + delayMs).toISOString();
    this.timer = setTimeout(() => {
      void this.tick();
    }, delayMs);
    // 不阻止进程退出/测试结束
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  // 上一版本的运行记录也参与冷却；新版本在发请求前持久化下次允许时间，
  // 即使进程在请求过程中被重启，也不能立刻开启另一轮。
  private cooldownRemaining(): number {
    const saved = Date.parse(this.store.getMeta(X_NEXT_POLL_META) ?? "");
    const lastFinished = Date.parse(this.store.lastRun()?.finishedAt ?? "");
    const fromLastRun = Number.isFinite(lastFinished) ? lastFinished + this.intervalMs : 0;
    return Math.max(0, (Number.isFinite(saved) ? saved : 0) - this.now(), fromLastRun - this.now());
  }

  private scheduleNext(delayMs: number): void {
    const delay = Math.max(this.intervalMs, delayMs);
    this.store.setMeta(X_NEXT_POLL_META, new Date(this.now() + delay).toISOString());
    if (this.enabled && this.apiKey) this.schedule(delay);
  }

  async tick(): Promise<void> {
    if (this.running || !this.enabled || !this.apiKey) return;
    const waiting = this.cooldownRemaining();
    if (waiting > 0) {
      this.schedule(waiting);
      return;
    }
    this.running = true;
    try {
      // 在任何外部请求前落盘，失败时也不会触发短间隔重试。
      this.store.setMeta(X_NEXT_POLL_META, new Date(this.now() + this.intervalMs).toISOString());
      const result = await this.runOnce();
      this.scheduleNext(result.nextDelayMs);
    } catch (err) {
      console.error("[x] collector tick failed:", err instanceof Error ? err.message : String(err));
      this.scheduleNext(this.intervalMs);
    } finally {
      this.running = false;
    }
  }

  private runRecord(partial: Partial<XRunRecord> & { startedAt: string; finishedAt: string; status: string; ok: boolean }): void {
    this.store.recordRun({
      reason: null, items: 0, newPosts: 0, creditsCharged: 0, balanceRemaining: null,
      httpStatus: null, latencyMs: null, cache: null, errorCode: null, errorMessage: null,
      ...partial,
    });
  }

  private failFromResponse(
    startedAt: string, endpoint: string, label: string, meta: XDataMeta,
    error: { code: string; message: string; status: number; retryAfterSec?: number } | undefined,
    holdId: string,
  ): RunOnceResult {
    const nowIso = new Date(this.now()).toISOString();
    const status = meta.httpStatus;
    const code = error?.code ?? `http_${status}`;
    const message = error?.message ?? `HTTP ${status}`;
    const entryBase = {
      at: nowIso, endpoint, label, httpStatus: status, creditsCharged: 0, balanceRemaining: null,
      cache: meta.cache, items: 0, latencyMs: meta.latencyMs, requestId: meta.requestId,
    };
    if (status === 0) {
      // 超时/断网：扣费未知，冻结预留，不释放也不自动重试
      this.store.freezeHold(holdId, { ...entryBase, note: `charge_unknown:${code}` });
      this.runRecord({ startedAt, finishedAt: nowIso, ok: false, status: "paused", reason: "charge_unknown_frozen", httpStatus: 0, latencyMs: meta.latencyMs, errorCode: code, errorMessage: message });
      return { status: "paused", reason: "charge_unknown_frozen", nextDelayMs: this.intervalMs, newPosts: 0, items: 0, creditsCharged: 0, balanceRemaining: null, cursorAdvanced: false };
    }
    if (status === 401 || status === 403) {
      this.store.settleHold(holdId, { ...entryBase, note: `auth_error:${status}` });
      this.store.markAuthPaused(this.now());
      this.runRecord({ startedAt, finishedAt: nowIso, ok: false, status: "auth_error", reason: `auth_${status}`, httpStatus: status, latencyMs: meta.latencyMs, errorCode: code, errorMessage: message });
      return { status: "auth_error", reason: `auth_${status}`, nextDelayMs: this.intervalMs, newPosts: 0, items: 0, creditsCharged: 0, balanceRemaining: this.store.latestBalance(), cursorAdvanced: false };
    }
    if (status === 429) {
      this.store.settleHold(holdId, { ...entryBase, note: "rate_limited:429" });
      const delayMs = Math.max(60_000, (meta.retryAfterSec ?? error?.retryAfterSec ?? 300) * 1000);
      this.runRecord({ startedAt, finishedAt: nowIso, ok: false, status: "busy", reason: "rate_limited_429", httpStatus: 429, latencyMs: meta.latencyMs, errorCode: code, errorMessage: message });
      return { status: "busy", reason: "rate_limited_429", nextDelayMs: delayMs, newPosts: 0, items: 0, creditsCharged: 0, balanceRemaining: this.store.latestBalance(), cursorAdvanced: false };
    }
    this.store.settleHold(holdId, { ...entryBase, note: `outage:${status}` });
    this.runRecord({ startedAt, finishedAt: nowIso, ok: false, status: "outage", reason: `http_${status}`, httpStatus: status, latencyMs: meta.latencyMs, errorCode: code, errorMessage: message });
    return { status: "outage", reason: `http_${status}`, nextDelayMs: Math.min(this.intervalMs, 5 * 60_000), newPosts: 0, items: 0, creditsCharged: 0, balanceRemaining: this.store.latestBalance(), cursorAdvanced: false };
  }

  async runOnce(opts: { nowMs?: number } = {}): Promise<RunOnceResult> {
    const nowMs = opts.nowMs ?? this.now();
    const startedAt = new Date(nowMs).toISOString();
    if (!this.enabled) return { status: "disabled", reason: null, nextDelayMs: this.intervalMs, newPosts: 0, items: 0, creditsCharged: 0, balanceRemaining: null, cursorAdvanced: false };
    if (!this.apiKey) return { status: "not_configured", reason: "missing_key", nextDelayMs: this.intervalMs, newPosts: 0, items: 0, creditsCharged: 0, balanceRemaining: null, cursorAdvanced: false };
    if (this.store.frozenHolds().length > 0) {
      return { status: "paused", reason: "frozen_hold", nextDelayMs: this.intervalMs, newPosts: 0, items: 0, creditsCharged: 0, balanceRemaining: this.store.latestBalance(), cursorAdvanced: false };
    }
    if (this.store.isAuthPaused()) {
      return { status: "paused", reason: "auth_error", nextDelayMs: this.intervalMs, newPosts: 0, items: 0, creditsCharged: 0, balanceRemaining: this.store.latestBalance(), cursorAdvanced: false };
    }

    // 1) 首次启动：/v1/me 免费校准真实余额；失败则不做任何付费调用
    if (this.store.latestBalance() === null) {
      const me = await this.pacedRequest<{ balance: number; rate_limit_qps?: number }>({
        path: "/v1/me", timeoutMs: 15_000,
      });
      const at = new Date(this.now()).toISOString();
      if (!me.ok) {
        if (me.error?.status === 401 || me.error?.status === 403) this.store.markAuthPaused(this.now());
        this.runRecord({
          startedAt, finishedAt: at, ok: false, status: me.meta.httpStatus === 0 ? "outage" : me.error?.status === 429 ? "busy" : me.error?.status === 401 || me.error?.status === 403 ? "auth_error" : "outage",
          reason: "balance_check_failed", httpStatus: me.meta.httpStatus, latencyMs: me.meta.latencyMs, errorCode: me.error?.code ?? null, errorMessage: me.error?.message ?? null,
        });
        const delay = me.meta.httpStatus === 429 ? Math.max(60_000, (me.meta.retryAfterSec ?? 300) * 1000) : Math.min(this.intervalMs, 5 * 60_000);
        return { status: "outage", reason: "balance_check_failed", nextDelayMs: delay, newPosts: 0, items: 0, creditsCharged: 0, balanceRemaining: null, cursorAdvanced: false };
      }
      const balance = Number(me.data?.balance);
      if (!Number.isFinite(balance)) {
        this.runRecord({ startedAt, finishedAt: at, ok: false, status: "outage", reason: "balance_invalid", httpStatus: me.meta.httpStatus, latencyMs: me.meta.latencyMs, errorCode: "balance_invalid", errorMessage: "invalid balance" });
        return { status: "outage", reason: "balance_invalid", nextDelayMs: Math.min(this.intervalMs, 5 * 60_000), newPosts: 0, items: 0, creditsCharged: 0, balanceRemaining: null, cursorAdvanced: false };
      }
      this.store.recordZeroCreditCall({
        at, endpoint: "GET /v1/me", label: "balance init (free)", httpStatus: me.meta.httpStatus,
        creditsCharged: 0, balanceRemaining: balance, cache: me.meta.cache, items: 0, latencyMs: me.meta.latencyMs, requestId: me.meta.requestId,
      });
      this.store.setMeta("initial_balance", String(balance));
    }

    // 2) 账号 profile（只在缺 user_id 时调用一次；10 handles ≤ 10 credits）
    const handles = X_LEGACY_ACCOUNTS.map((a) => a.handle);
    let missingHandles = handles.filter((h) => !this.store.getAccount(h)?.userId);
    if (missingHandles.length > 0) {
      const est = missingHandles.length;
      const hold = this.store.reserveHold(est, `profiles batch ${missingHandles.length} handles`, nowMs);
      if (!hold.ok) return this.handleGuardRejection("reason" in hold ? hold.reason : "budget_guard", startedAt);
      const prof = await this.pacedRequest<{ data: XDataUser[]; errors?: unknown[] }>({
        path: "/v1/users/batch", method: "POST", body: { handles: missingHandles }, timeoutMs: 25_000,
      });
      if (!prof.ok) {
        return this.failFromResponse(startedAt, "POST /v1/users/batch", `profiles batch ${missingHandles.length} handles`, prof.meta, prof.error, hold.holdId);
      }
      const users = Array.isArray(prof.data?.data) ? prof.data!.data : [];
      const at = new Date(this.now()).toISOString();
      const items = prof.meta.items ?? users.length;
      this.store.settleHold(hold.holdId, {
        at, endpoint: "POST /v1/users/batch", label: `profiles batch ${missingHandles.length} handles`, httpStatus: prof.meta.httpStatus,
        creditsCharged: prof.meta.creditsCharged, balanceRemaining: prof.meta.balanceRemaining, cache: prof.meta.cache,
        items, latencyMs: prof.meta.latencyMs, emptyResult: false, requestId: prof.meta.requestId,
      });
      for (const u of users) {
        if (!u?.id || !u?.handle) continue;
        const canonical = handles.find((h) => h.toLowerCase() === String(u.handle).toLowerCase());
        if (!canonical) continue;
        this.store.upsertAccount({
          id: String(u.id), handle: canonical, name: u.name ?? canonical, verified: u.verified === true,
          followers: typeof u.followers === "number" ? u.followers : undefined, collectedAt: u.collected_at ?? at,
        });
        if (u.protected !== true) this.store.updateAccountAvatar(canonical,String(u.id),u.profile_image_url_https ?? u.profile_image_url,Date.parse(u.collected_at ?? at));
      }
      missingHandles = handles.filter((h) => !this.store.getAccount(h)?.userId);
      if (missingHandles.length > 0) {
        const stillMissing = missingHandles.join(",");
        this.runRecord({
          startedAt, finishedAt: at, ok: false, status: "degraded", reason: `profile_missing:${stillMissing}`,
          items, creditsCharged: prof.meta.creditsCharged, balanceRemaining: prof.meta.balanceRemaining, httpStatus: prof.meta.httpStatus, latencyMs: prof.meta.latencyMs, cache: prof.meta.cache,
          errorCode: "profile_missing", errorMessage: `未解析账号: ${stillMissing}`,
        });
        return { status: "degraded", reason: `profile_missing:${stillMissing}`, nextDelayMs: this.intervalMs, newPosts: 0, items, creditsCharged: prof.meta.creditsCharged, balanceRemaining: prof.meta.balanceRemaining, cursorAdvanced: false };
      }
    }

    // 3) 预算检查（本地计算；不调用 API）
    const ids = handles.map((h) => this.store.getAccount(h)!.userId!).filter(Boolean);
    const handleByUserId = new Map<string, string>();
    for (const h of handles) {
      const acc = this.store.getAccount(h);
      if (acc?.userId) handleByUserId.set(acc.userId, h);
    }
    const budget = this.store.budgetSummary(nowMs);
    if (budget.emptyCallsLast24h >= X_EMPTY_POLL_LIMIT_PER_DAY) {
      this.store.setMeta("paused_reason", "empty_limit");
      this.runRecord({ startedAt, finishedAt: new Date(this.now()).toISOString(), ok: false, status: "paused", reason: "empty_limit" });
      return { status: "paused", reason: "empty_limit", nextDelayMs: this.intervalMs, newPosts: 0, items: 0, creditsCharged: 0, balanceRemaining: budget.balance, cursorAdvanced: false };
    }
    const held = budget.heldTotal;
    const balanceRoom = budget.balance === null ? 0 : Math.floor(budget.balance - X_BALANCE_FLOOR - held);
    const dailyRoom = Math.floor(X_DAILY_CREDIT_CAP - budget.dailySpent - held);
    const room = Math.min(balanceRoom, dailyRoom);
    const maxCount = Math.floor(room / Math.max(1, ids.length));
    if (maxCount < 1) {
      const pauseReason = dailyRoom < ids.length ? "daily_cap" : "balance_floor";
      this.store.setMeta("paused_reason", pauseReason);
      this.runRecord({ startedAt, finishedAt: new Date(this.now()).toISOString(), ok: false, status: "paused", reason: pauseReason });
      return { status: "paused", reason: pauseReason, nextDelayMs: this.intervalMs, newPosts: 0, items: 0, creditsCharged: 0, balanceRemaining: budget.balance, cursorAdvanced: false };
    }
    this.store.deleteMeta("paused_reason");
    const count = Math.min(this.pollCount, maxCount);
    const cursor = this.store.getCursor();
    const est = count * ids.length;
    const label = `POST /v1/users/tweets/batch count=${count} since_id=${cursor ?? "none"}`;
    const hold = this.store.reserveHold(est, label, nowMs);
    if (!hold.ok) return this.handleGuardRejection("reason" in hold ? hold.reason : "budget_guard", startedAt);

    const body: Record<string, unknown> = { ids, count };
    if (cursor) body.since_id = cursor;
    const res = await this.pacedRequest<{ data: { user_id: string; tweets?: XDataTweet[]; reason?: string | null }[]; errors?: unknown[] }>({
      path: "/v1/users/tweets/batch", method: "POST", body, timeoutMs: 25_000,
    });
    if (!res.ok) return this.failFromResponse(startedAt, "POST /v1/users/tweets/batch", label, res.meta, res.error, hold.holdId);

    const rows = Array.isArray(res.data?.data) ? res.data!.data : [];
    const tweets: { userId: string; tweet: XDataTweet }[] = [];
    for (const row of rows) {
      for (const t of row.tweets ?? []) tweets.push({ userId: String(row.user_id), tweet: t });
    }
    const items = res.meta.items ?? tweets.length;
    const emptyResult = items === 0;
    const at = new Date(this.now()).toISOString();
    this.store.settleHold(hold.holdId, {
      at, endpoint: "POST /v1/users/tweets/batch", label, httpStatus: res.meta.httpStatus,
      creditsCharged: res.meta.creditsCharged, balanceRemaining: res.meta.balanceRemaining, cache: res.meta.cache,
      items, latencyMs: res.meta.latencyMs, emptyResult, requestId: res.meta.requestId,
    });

    // 4) 归一化、时间戳校验、去重入库、Geo（仅正文）
    let newPosts = 0;
    let stale = 0;
    let quarantined = 0;
    let duplicate = 0;
    let maxReturnedId: string | null = null;
    for (const { userId, tweet } of tweets) {
      const id = String(tweet?.id ?? "");
      if (!/^\d+$/.test(id)) { quarantined++; continue; }
      if (!maxReturnedId || BigInt(id) > BigInt(maxReturnedId)) maxReturnedId = id;
      const createdAt = typeof tweet.created_at === "string" ? tweet.created_at : "";
      const collectedAt = typeof tweet.collected_at === "string" ? tweet.collected_at : "";
      const createdMs = Date.parse(createdAt);
      const collectedMs = Date.parse(collectedAt);
      const text = typeof tweet.text === "string" ? tweet.text.trim() : "";
      if (!text || !Number.isFinite(createdMs) || !Number.isFinite(collectedMs)) { quarantined++; continue; }
      if (createdMs > nowMs + X_MAX_FUTURE_SKEW_MS || collectedMs > nowMs + X_MAX_FUTURE_SKEW_MS || collectedMs < createdMs - X_MAX_FUTURE_SKEW_MS) { quarantined++; continue; }
      if (nowMs - createdMs > X_STALE_WINDOW_MS) { stale++; continue; }
      const storedAcc = handleByUserId.get(userId);
      const rawHandle = tweet.author?.handle ?? storedAcc ?? "i";
      const handle = handles.find((h) => h.toLowerCase() === rawHandle.toLowerCase()) ?? rawHandle;
      const url = canonicalTweetUrl(tweet.url, handle, id);
      const geo = detectCountriesInText(text);
      const post: StoredXPost = {
        postId: id,
        authorHandle: handle,
        authorName: tweet.author?.name ?? this.store.getAccount(handle)?.name ?? handle,
        authorVerified: tweet.author?.verified === true || this.store.getAccount(handle)?.verified === true,
        text,
        url,
        lang: typeof tweet.lang === "string" ? tweet.lang : null,
        createdAt: new Date(createdMs).toISOString(),
        collectedAt: new Date(collectedMs).toISOString(),
        ingestLagMs: collectedMs - createdMs,
        tier: 1,
        countryCodes: geo.codes,
        countryConfidence: geo.confidence,
        likes: typeof tweet.likes === "number" ? tweet.likes : null,
        retweets: typeof tweet.retweets === "number" ? tweet.retweets : null,
        replies: typeof tweet.replies === "number" ? tweet.replies : null,
        quotes: typeof tweet.quotes === "number" ? tweet.quotes : null,
        views: typeof tweet.views === "number" ? tweet.views : null,
        isRetweet: tweet.is_retweet === true || Boolean(tweet.retweeted_id),
        isReply: tweet.is_reply === true,
        isQuote: tweet.is_quote === true || Boolean(tweet.quoted_id),
        firstSeenAt: at,
      };
      if (storedAcc && tweet.author?.id === userId && tweet.author.protected !== true &&
          tweet.author.handle?.toLowerCase() === storedAcc.toLowerCase()) {
        this.store.updateAccountAvatar(storedAcc,userId,tweet.author.profile_image_url_https ?? tweet.author.profile_image_url,collectedMs);
      }
      if (this.store.insertPost(post)) newPosts++;
      else duplicate++;
    }

    // 5) 游标推进：只有所有账号均正常返回、无 errors/reason 才推进；部分异常时保持旧游标，下次重取靠 post_id 去重
    const partial = rows.length !== ids.length || rows.some((r) => Boolean(r.reason)) || (Array.isArray(res.data?.errors) && res.data!.errors!.length > 0);
    let cursorAdvanced = false;
    if (!partial && maxReturnedId) {
      const before = this.store.getCursor();
      this.store.setCursor(maxReturnedId);
      cursorAdvanced = this.store.getCursor() !== before;
    }
    const ok = !partial;
    const reason = partial ? "partial_account_error_cursor_held" : null;
    this.runRecord({
      startedAt, finishedAt: at, ok, status: ok ? "ok" : "degraded", reason,
      items, newPosts, creditsCharged: res.meta.creditsCharged, balanceRemaining: res.meta.balanceRemaining,
      httpStatus: res.meta.httpStatus, latencyMs: res.meta.latencyMs, cache: res.meta.cache,
      errorCode: partial ? "partial_account_error" : null, errorMessage: partial ? "部分账号未正常返回，游标未推进" : null,
    });
    console.log(`[x] poll ok=${ok} items=${items} new=${newPosts} stale=${stale} quarantined=${quarantined} dup=${duplicate} credits=${res.meta.creditsCharged} balance=${res.meta.balanceRemaining} cursorAdvanced=${cursorAdvanced}`);
    return {
      status: ok ? "ok" : "degraded", reason, nextDelayMs: this.intervalMs, newPosts, items,
      creditsCharged: res.meta.creditsCharged, balanceRemaining: res.meta.balanceRemaining, cursorAdvanced,
    };
  }

  private handleGuardRejection(reason: string, startedAt: string): RunOnceResult {
    const kind = reason.startsWith("daily_cap") ? "daily_cap" : reason.startsWith("balance_floor") ? "balance_floor" : reason.includes("frozen") ? "frozen_hold" : "budget_guard";
    if (kind === "daily_cap" || kind === "balance_floor") this.store.setMeta("paused_reason", kind);
    if (kind !== "frozen_hold") {
      this.runRecord({ startedAt, finishedAt: new Date(this.now()).toISOString(), ok: false, status: "paused", reason: kind });
    }
    return { status: "paused", reason: kind, nextDelayMs: this.intervalMs, newPosts: 0, items: 0, creditsCharged: 0, balanceRemaining: this.store.latestBalance(), cursorAdvanced: false };
  }
}

export function isXCollectionEnabled(): boolean {
  return process.env.X_COLLECTION_ENABLED !== "false" && process.env.X_COLLECTION_ENABLED !== "0";
}

export function xCollectorEnvSummary() {
  return {
    enabled: isXCollectionEnabled(),
    configured: Boolean((process.env.XDATA_API_KEY ?? "").trim()),
    intervalMs: resolveXPollIntervalMs(),
    initialDelayMs: Math.max(0, Number(process.env.X_INITIAL_DELAY_MS ?? 5_000) || 0),
    pollCount: clampInt(process.env.X_POLL_COUNT ?? 5, 1, 20, 5),
    businessTzOffsetMs: BUSINESS_TZ_OFFSET_MS,
  };
}