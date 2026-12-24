/**
 * X 实时动态 · 独立 SQLite 数据库（x.db）。
 *
 * 与主站 app.db 完全分离：不读写 channel_snapshots / readerState / 新闻正文 /
 * 翻译缓存；即使 x.db 损坏或删除，主站新闻地球仍可独立运行。
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { normalizeXAvatar } from "./avatar";
import { countryNames } from "./countries";
import { X_SUMMARY_VERSION, type XSummary, type XSummaryCandidate, type XSummaryState } from "./summaryTypes";

export const X_LEGACY_ACCOUNTS = [
  { handle: "Reuters", name: "Reuters", tier: 1, note: "通讯社" },
  { handle: "AP", name: "Associated Press", tier: 1, note: "通讯社" },
  { handle: "BBCBreaking", name: "BBC Breaking News", tier: 1, note: "突发新闻" },
  { handle: "BBCWorld", name: "BBC World News", tier: 1, note: "国际新闻" },
  { handle: "AJEnglish", name: "Al Jazeera English", tier: 1, note: "国际媒体" },
  { handle: "AFP", name: "AFP News Agency", tier: 1, note: "通讯社" },
  { handle: "UN", name: "United Nations", tier: 1, note: "国际组织" },
  { handle: "WHO", name: "World Health Organization", tier: 1, note: "国际组织" },
  { handle: "USGS_Quakes", name: "USGS Earthquakes", tier: 1, note: "地震与地质灾害" },
  { handle: "NASA", name: "NASA", tier: 1, note: "地球与空间科学" },
] as const;

// TwexAPI 扩展官方科技来源，保留原十个账号及 XDataAPI 备用采集范围。
export const X_TECH_ACCOUNTS = [
  { handle: "OpenAI", name: "OpenAI", tier: 1, note: "AI 模型与产品" },
  { handle: "AnthropicAI", name: "Anthropic", tier: 1, note: "Claude 与 AI 研究" },
  { handle: "NVIDIA", name: "NVIDIA", tier: 1, note: "芯片与算力" },
  { handle: "GoogleDeepMind", name: "Google DeepMind", tier: 1, note: "Gemini 与前沿研究" },
  { handle: "xai", name: "xAI", tier: 1, note: "Grok 与 AI 研究" },
  { handle: "AIatMeta", name: "AI at Meta", tier: 1, note: "开源模型与研究" },
  { handle: "GoogleAI", name: "Google AI", tier: 1, note: "AI 技术与产品" },
  { handle: "MicrosoftAI", name: "Microsoft AI", tier: 1, note: "AI 产品与应用" },
  { handle: "huggingface", name: "Hugging Face", tier: 1, note: "开源模型与开发工具" },
  { handle: "deepseek_ai", name: "DeepSeek", tier: 1, note: "AI 模型与研究" },
] as const;
export const X_ACCOUNTS = [...X_LEGACY_ACCOUNTS, ...X_TECH_ACCOUNTS] as const;

export const X_DAILY_CREDIT_CAP = 100;
export const X_BALANCE_FLOOR = 100;
export const X_EMPTY_POLL_LIMIT_PER_DAY = 100;
export const X_STALE_WINDOW_MS = 48 * 3600_000;
export const X_MAX_FUTURE_SKEW_MS = 5 * 60_000;

export function defaultXDatabasePath(): string {
  if (process.env.X_DATABASE_PATH?.trim()) return process.env.X_DATABASE_PATH.trim();
  const mainDb = process.env.DATABASE_PATH?.trim() || join(process.cwd(), "data", "app.db");
  return join(dirname(mainDb), "x.db");
}

export type XAccountTier = 1 | 2 | 3;

export interface StoredXPost {
  postId: string;
  authorHandle: string;
  authorName: string | null;
  authorVerified: boolean;
  text: string;
  url: string;
  lang: string | null;
  createdAt: string;
  collectedAt: string;
  ingestLagMs: number | null;
  tier: XAccountTier;
  countryCodes: string[];
  countryConfidence: "single" | "multiple" | "none";
  likes: number | null;
  retweets: number | null;
  replies: number | null;
  quotes: number | null;
  views: number | null;
  isRetweet: boolean;
  isReply: boolean;
  isQuote: boolean;
  firstSeenAt: string;
}

// 所有采集器只能提交该站内统一结构，供应商字段留在适配层。
export type XPost = StoredXPost;
export type XBudgetPolicy = { dailyCap: number; balanceFloor: number; emptyLimit: number };

export interface XLedgerEntry {
  at: string;
  endpoint: string;
  label?: string | null;
  httpStatus: number;
  creditsCharged: number;
  balanceRemaining: number | null;
  cache: string | null;
  items: number;
  latencyMs: number;
  emptyResult?: boolean;
  chargeUnknown?: boolean;
  note?: string | null;
  requestId?: string | null;
}

export interface XRunRecord {
  startedAt: string;
  finishedAt: string;
  ok: boolean;
  status: string;
  reason: string | null;
  items: number;
  newPosts: number;
  creditsCharged: number;
  balanceRemaining: number | null;
  httpStatus: number | null;
  latencyMs: number | null;
  cache: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface XHold {
  id: string;
  createdAt: string;
  label: string;
  estimatedMax: number;
  status: "pending" | "settled" | "frozen";
  note: string | null;
}

export interface XRunRow extends XRunRecord {
  id: number;
}

type Sqlite = Database;

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

export class XStore {
  readonly filePath: string;
  private db: Sqlite;

  constructor(filePath: string = defaultXDatabasePath(), readonly policy: XBudgetPolicy = { dailyCap: X_DAILY_CREDIT_CAP, balanceFloor: X_BALANCE_FLOOR, emptyLimit: X_EMPTY_POLL_LIMIT_PER_DAY }) {
    this.filePath = filePath;
    mkdirSync(dirname(filePath), { recursive: true });
    this.db = new Database(filePath, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
    // 进程重启后允许重新探测凭证；仍保留账本与游标。
    this.db.query("DELETE FROM x_meta WHERE key = ?").run("auth_paused_at");
    this.reconcileStalePendingHolds();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS x_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS x_accounts (
        handle TEXT PRIMARY KEY,
        user_id TEXT,
        name TEXT,
        verified INTEGER NOT NULL DEFAULT 0,
        followers INTEGER,
        collected_at TEXT,
        avatar_url TEXT,
        avatar_observed_ms INTEGER
      );
      CREATE TABLE IF NOT EXISTS x_posts (
        post_id TEXT PRIMARY KEY,
        author_handle TEXT NOT NULL,
        author_name TEXT,
        author_verified INTEGER NOT NULL DEFAULT 0,
        text TEXT NOT NULL,
        url TEXT NOT NULL,
        lang TEXT,
        created_at TEXT NOT NULL,
        collected_at TEXT NOT NULL,
        created_ms INTEGER NOT NULL,
        collected_ms INTEGER NOT NULL,
        ingest_lag_ms INTEGER,
        tier INTEGER NOT NULL DEFAULT 1,
        country_codes TEXT NOT NULL DEFAULT '[]',
        country_confidence TEXT NOT NULL DEFAULT 'none',
        likes INTEGER,
        retweets INTEGER,
        replies INTEGER,
        quotes INTEGER,
        views INTEGER,
        is_retweet INTEGER NOT NULL DEFAULT 0,
        is_reply INTEGER NOT NULL DEFAULT 0,
        is_quote INTEGER NOT NULL DEFAULT 0,
        first_seen_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS x_post_summaries (
        post_id TEXT PRIMARY KEY REFERENCES x_posts(post_id) ON DELETE CASCADE,
        source_text TEXT NOT NULL,
        version TEXT NOT NULL,
        summary_json TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_x_posts_collected ON x_posts(collected_ms, post_id);
      CREATE INDEX IF NOT EXISTS idx_x_posts_created ON x_posts(created_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_x_posts_handle ON x_posts(author_handle, created_ms DESC);
      CREATE TABLE IF NOT EXISTS x_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        label TEXT,
        http_status INTEGER NOT NULL,
        credits_charged REAL NOT NULL DEFAULT 0,
        balance_remaining REAL,
        cache TEXT,
        items INTEGER NOT NULL DEFAULT 0,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        empty_result INTEGER NOT NULL DEFAULT 0,
        charge_unknown INTEGER NOT NULL DEFAULT 0,
        note TEXT,
        request_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_x_ledger_at ON x_ledger(at);
      CREATE TABLE IF NOT EXISTS x_holds (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        label TEXT NOT NULL,
        estimated_max REAL NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        note TEXT
      );
      CREATE TABLE IF NOT EXISTS x_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL,
        ok INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        reason TEXT,
        items INTEGER NOT NULL DEFAULT 0,
        new_posts INTEGER NOT NULL DEFAULT 0,
        credits_charged REAL NOT NULL DEFAULT 0,
        balance_remaining REAL,
        http_status INTEGER,
        latency_ms INTEGER,
        cache TEXT,
        error_code TEXT,
        error_message TEXT
      );
    `);
    // Additive migration: existing accounts, posts, summaries and budget ledgers stay intact.
    const columns = this.db.query("PRAGMA table_info(x_accounts)").all() as {name:string}[];
    if (!columns.some(c => c.name === "avatar_url")) this.db.exec("ALTER TABLE x_accounts ADD COLUMN avatar_url TEXT");
    if (!columns.some(c => c.name === "avatar_observed_ms")) this.db.exec("ALTER TABLE x_accounts ADD COLUMN avatar_observed_ms INTEGER");
  }

  close(): void {
    this.db.close();
  }

  // ---------------- meta ----------------
  getMeta(key: string): string | null {
    const row = this.db.query("SELECT value FROM x_meta WHERE key = ?").get(key) as { value: string } | null;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.query("INSERT INTO x_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  deleteMeta(key: string): void {
    this.db.query("DELETE FROM x_meta WHERE key = ?").run(key);
  }

  // ---------------- accounts / cursors ----------------
  upsertAccount(user: { id: string; handle: string; name?: string; verified?: boolean; followers?: number; collectedAt?: string | null }): void {
    this.db.query(`
      INSERT INTO x_accounts (handle, user_id, name, verified, followers, collected_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(handle) DO UPDATE SET
        avatar_url = CASE WHEN x_accounts.user_id = excluded.user_id THEN x_accounts.avatar_url ELSE NULL END,
        avatar_observed_ms = CASE WHEN x_accounts.user_id = excluded.user_id THEN x_accounts.avatar_observed_ms ELSE NULL END,
        user_id = excluded.user_id,
        name = excluded.name,
        verified = excluded.verified,
        followers = excluded.followers,
        collected_at = excluded.collected_at
    `).run(user.handle, user.id, user.name ?? user.handle, user.verified ? 1 : 0, user.followers ?? null, user.collectedAt ?? null);
  }

  /** Use only an identity-matched, valid avatar from an already scheduled provider response. */
  updateAccountAvatar(handle: string, userId: string, value: unknown, observedMs: number): boolean {
    const url = normalizeXAvatar(value);
    if (!url || !Number.isFinite(observedMs)) return false;
    return this.db.query(`UPDATE x_accounts SET avatar_url=?, avatar_observed_ms=?
      WHERE lower(handle)=lower(?) AND user_id=?
      AND (avatar_observed_ms IS NULL OR avatar_observed_ms<=?)`)
      .run(url, observedMs, handle, userId, observedMs).changes > 0;
  }

  getAccount(handle: string): { handle: string; userId: string | null; name: string | null; verified: boolean; followers: number | null; avatarUrl: string | null } | null {
    const row = this.db.query("SELECT handle, user_id, name, verified, followers, avatar_url FROM x_accounts WHERE lower(handle) = lower(?)").get(handle) as
      | { handle: string; user_id: string | null; name: string | null; verified: number; followers: number | null; avatar_url: string | null }
      | null;
    if (!row) return null;
    return { handle: row.handle, userId: row.user_id, name: row.name, verified: row.verified === 1, followers: row.followers, avatarUrl: normalizeXAvatar(row.avatar_url) };
  }

  getCursor(): string | null {
    return this.getMeta("since_id");
  }

  setCursor(id: string): void {
    if (!/^\d+$/.test(id)) return;
    const cur = this.getCursor();
    if (cur && BigInt(id) <= BigInt(cur)) return;
    this.setMeta("since_id", id);
  }

  // ---------------- posts ----------------
  insertPost(post: StoredXPost): boolean {
    const createdMs = Date.parse(post.createdAt);
    const collectedMs = Date.parse(post.collectedAt);
    if (!Number.isFinite(createdMs) || !Number.isFinite(collectedMs)) return false;
    const res = this.db.query(`
      INSERT OR IGNORE INTO x_posts (
        post_id, author_handle, author_name, author_verified, text, url, lang,
        created_at, collected_at, created_ms, collected_ms, ingest_lag_ms, tier,
        country_codes, country_confidence, likes, retweets, replies, quotes, views,
        is_retweet, is_reply, is_quote, first_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      post.postId, post.authorHandle, post.authorName, post.authorVerified ? 1 : 0, post.text, post.url, post.lang,
      post.createdAt, post.collectedAt, createdMs, collectedMs, post.ingestLagMs, post.tier,
      JSON.stringify(post.countryCodes), post.countryConfidence,
      post.likes, post.retweets, post.replies, post.quotes, post.views,
      post.isRetweet ? 1 : 0, post.isReply ? 1 : 0, post.isQuote ? 1 : 0, post.firstSeenAt,
    );
    // 同一 ID 不计作新帖；若同源较新的返回明确修改了正文，更新正文以使旧摘要失效。
    if(!res.changes) this.db.query(`UPDATE x_posts SET text=?,lang=?,country_codes=?,country_confidence=?,collected_at=?,collected_ms=?
      WHERE post_id=? AND lower(author_handle)=lower(?) AND url=? AND created_ms=? AND collected_ms<=? AND text<>?`)
      .run(post.text,post.lang,JSON.stringify(post.countryCodes),post.countryConfidence,post.collectedAt,collectedMs,
        post.postId,post.authorHandle,post.url,createdMs,collectedMs,post.text);
    return res.changes > 0;
  }

  countPosts(): number {
    const row = this.db.query("SELECT COUNT(*) AS n FROM x_posts").get() as { n: number };
    return row.n;
  }

  countRecentPosts(nowMs = Date.now()): number {
    const cutoff = nowMs - X_STALE_WINDOW_MS;
    const row = this.db.query("SELECT COUNT(*) AS n FROM x_posts WHERE created_ms >= ?").get(cutoff) as { n: number };
    return row.n;
  }

  queryRecentPosts(limit = 120, nowMs = Date.now()): StoredXPost[] {
    const cutoff = nowMs - X_STALE_WINDOW_MS;
    const cap = Math.max(1, Math.min(300, limit));
    const rows = this.db.query(`
      SELECT * FROM x_posts WHERE created_ms >= ? ORDER BY created_ms DESC, post_id DESC
    `).all(cutoff) as any[];
    // 纯按时间截断会被高频通讯社占满；先为每个账号保留最新 2 条，再用最新剩余动态填满上限。
    // 最终仍按时间倒序返回，避免低频账号在 150 条窗口里长期显示 0。
    const perAccount = new Map<string, number>();
    const picked = new Set<number>();
    const selected: any[] = [];
    for (let i = 0; i < rows.length && selected.length < cap; i++) {
      const key = String(rows[i].author_handle).toLowerCase();
      const count = perAccount.get(key) ?? 0;
      if (count < 2) {
        perAccount.set(key, count + 1);
        selected.push(rows[i]);
        picked.add(i);
      }
    }
    for (let i = 0; i < rows.length && selected.length < cap; i++) {
      if (!picked.has(i)) selected.push(rows[i]);
    }
    selected.sort((a, b) => Number(b.created_ms) - Number(a.created_ms) || String(b.post_id).localeCompare(String(a.post_id)));
    return selected.map((r) => ({
      postId: String(r.post_id),
      authorHandle: String(r.author_handle),
      authorName: r.author_name ?? null,
      authorVerified: r.author_verified === 1,
      text: String(r.text),
      url: String(r.url),
      lang: r.lang ?? null,
      createdAt: String(r.created_at),
      collectedAt: String(r.collected_at),
      ingestLagMs: r.ingest_lag_ms ?? null,
      tier: (Number(r.tier) || 3) as XAccountTier,
      countryCodes: (() => { try { const v = JSON.parse(String(r.country_codes ?? "[]")); return Array.isArray(v) ? v.filter((x: unknown): x is string => typeof x === "string") : []; } catch { return []; } })(),
      countryConfidence: r.country_confidence === "single" || r.country_confidence === "multiple" ? r.country_confidence : "none",
      likes: r.likes ?? null,
      retweets: r.retweets ?? null,
      replies: r.replies ?? null,
      quotes: r.quotes ?? null,
      views: r.views ?? null,
      isRetweet: r.is_retweet === 1,
      isReply: r.is_reply === 1,
      isQuote: r.is_quote === 1,
      firstSeenAt: String(r.first_seen_at),
    }));
  }

  // 摘要缓存只认精确 ID + 当前原文 + 提示词版本；无过期重复调用。
  summaryCandidates(now: number, limit = 4, order: "oldest" | "newest" = "oldest"): XSummaryCandidate[] {
    const rows = this.db.query(`
      SELECT p.post_id AS postId, p.text, COALESCE(s.attempts,0) AS attempts
      FROM x_posts p LEFT JOIN x_post_summaries s
        ON s.post_id=p.post_id AND s.source_text=p.text AND s.version=?
      WHERE s.post_id IS NULL OR (s.summary_json IS NULL AND s.attempts<2 AND s.retry_at>=0 AND s.retry_at<=?)
      ORDER BY ${order === "newest" ? "p.created_ms DESC, p.post_id DESC" : "p.collected_ms, p.post_id"} LIMIT ?
    `).all(X_SUMMARY_VERSION, now, Math.max(1, Math.min(limit, 20))) as XSummaryCandidate[];
    return rows;
  }

  summaryCandidatesByIds(now:number, ids:string[]):XSummaryCandidate[] {
    const bounded=[...new Set(ids)].slice(0,4);
    if(!bounded.length)return [];
    return this.db.query(`
      SELECT p.post_id AS postId,p.text,COALESCE(s.attempts,0) AS attempts
      FROM x_posts p LEFT JOIN x_post_summaries s
        ON s.post_id=p.post_id AND s.source_text=p.text AND s.version=?
      WHERE p.post_id IN (${bounded.map(()=>"?").join(",")})
        AND (s.post_id IS NULL OR (s.summary_json IS NULL AND s.attempts<2 AND s.retry_at>=0 AND s.retry_at<=?))
    `).all(X_SUMMARY_VERSION,...bounded,now) as XSummaryCandidate[];
  }

  saveSummary(c: XSummaryCandidate, value: XSummary | null, now: number, terminalRefusal = false): boolean {
    // 处理期间如正文改变，不把旧结果绑定到新内容。
    const result = this.db.query(`
      INSERT INTO x_post_summaries(post_id,source_text,version,summary_json,attempts,retry_at)
      SELECT post_id,text,?,?,?,? FROM x_posts WHERE post_id=? AND text=?
      ON CONFLICT(post_id) DO UPDATE SET source_text=excluded.source_text,version=excluded.version,
        summary_json=excluded.summary_json,attempts=excluded.attempts,retry_at=excluded.retry_at
    `)
      .run(X_SUMMARY_VERSION, value ? JSON.stringify(value) : null, c.attempts+1,
        value ? 0 : terminalRefusal ? -1 : now+5*60_000, c.postId, c.text);
    return result.changes > 0;
  }

  summariesForPosts(posts: StoredXPost[], enabled: boolean): Map<string, { analysis: XSummary | null; analysisState: XSummaryState }> {
    const out = new Map<string, { analysis: XSummary | null; analysisState: XSummaryState }>();
    if (!posts.length) return out;
    const q = posts.map(() => "?").join(",");
    const rows = this.db.query(`SELECT post_id,source_text,summary_json,attempts,retry_at FROM x_post_summaries WHERE version=? AND post_id IN (${q})`)
      .all(X_SUMMARY_VERSION, ...posts.map(p=>p.postId)) as {post_id:string;source_text:string;summary_json:string|null;attempts:number;retry_at:number}[];
    const byId = new Map(rows.map(row=>[row.post_id,row]));
    for(const p of posts){
      const row=byId.get(p.postId);
      let analysis: XSummary|null=null;
      if(row?.source_text===p.text && row.summary_json){
        try{analysis=JSON.parse(row.summary_json) as XSummary;}catch{/* corrupt row stays unreadable */}
      }
      out.set(p.postId, {analysis,analysisState:analysis?"ready":!enabled?"off":row?.source_text===p.text&&(row.attempts>=2||row.retry_at<0)?"failed":"pending"});
    }
    return out;
  }

  // ---------------- ledger / budget ----------------
  private reconcileStalePendingHolds(): void {
    const cutoff = new Date(Date.now() - 10 * 60_000).toISOString();
    this.db.query("UPDATE x_holds SET status = 'frozen', note = 'process_restart_charge_unknown' WHERE status = 'pending' AND created_at < ?").run(cutoff);
  }

  heldTotal(): number {
    const row = this.db.query("SELECT COALESCE(SUM(estimated_max), 0) AS s FROM x_holds WHERE status != 'settled'").get() as { s: number };
    return round(Number(row.s) || 0);
  }

  frozenHolds(): XHold[] {
    return (this.db.query("SELECT id, created_at, label, estimated_max, status, note FROM x_holds WHERE status = 'frozen' ORDER BY created_at").all() as any[]).map((r) => ({
      id: String(r.id), createdAt: String(r.created_at), label: String(r.label), estimatedMax: Number(r.estimated_max), status: "frozen" as const, note: r.note ?? null,
    }));
  }

  pendingHolds(): XHold[] {
    return (this.db.query("SELECT id, created_at, label, estimated_max, status, note FROM x_holds WHERE status = 'pending' ORDER BY created_at").all() as any[]).map((r) => ({
      id: String(r.id), createdAt: String(r.created_at), label: String(r.label), estimatedMax: Number(r.estimated_max), status: "pending" as const, note: r.note ?? null,
    }));
  }

  latestBalance(): number | null {
    const row = this.db.query("SELECT balance_remaining FROM x_ledger WHERE balance_remaining IS NOT NULL ORDER BY id DESC LIMIT 1").get() as { balance_remaining: number } | null;
    return row ? Number(row.balance_remaining) : null;
  }

  spentTotal(): number {
    const row = this.db.query("SELECT COALESCE(SUM(credits_charged), 0) AS s FROM x_ledger").get() as { s: number };
    return round(Number(row.s) || 0);
  }

  spentSince(cutoffMs: number): number {
    const cutoff = new Date(cutoffMs).toISOString();
    const row = this.db.query("SELECT COALESCE(SUM(credits_charged), 0) AS s FROM x_ledger WHERE at >= ?").get(cutoff) as { s: number };
    return round(Number(row.s) || 0);
  }

  emptyCountSince(cutoffMs: number): number {
    const cutoff = new Date(cutoffMs).toISOString();
    const row = this.db.query("SELECT COUNT(*) AS n FROM x_ledger WHERE empty_result = 1 AND at >= ?").get(cutoff) as { n: number };
    return Number(row.n) || 0;
  }

  ledgerCount(): number {
    const row = this.db.query("SELECT COUNT(*) AS n FROM x_ledger").get() as { n: number };
    return Number(row.n) || 0;
  }

  reserveHold(estimatedMax: number, label: string, nowMs = Date.now()): { ok: true; holdId: string } | { ok: false; reason: string } {
    if (!Number.isFinite(estimatedMax) || estimatedMax < 0) return { ok: false, reason: "invalid_estimate" };
    if (this.frozenHolds().length > 0) return { ok: false, reason: "frozen_hold" };
    const balance = this.latestBalance();
    if (balance === null) return { ok: false, reason: "balance_unknown" };
    const held = this.heldTotal();
    const dailySpent = this.spentSince(nowMs - 24 * 3600_000);
    if (dailySpent + held + estimatedMax > this.policy.dailyCap + 1e-9) {
      return { ok: false, reason: `daily_cap: spent=${dailySpent} held=${held} need=${estimatedMax}` };
    }
    if (balance - held - estimatedMax < this.policy.balanceFloor - 1e-9) {
      return { ok: false, reason: `balance_floor: balance=${balance} held=${held} need=${estimatedMax}` };
    }
    const id = `xh_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    this.db.query("INSERT INTO x_holds (id, created_at, label, estimated_max, status) VALUES (?, ?, ?, ?, 'pending')").run(id, new Date(nowMs).toISOString(), label, estimatedMax);
    return { ok: true, holdId: id };
  }

  settleHold(holdId: string, entry: XLedgerEntry): void {
    const hold = this.db.query("SELECT id FROM x_holds WHERE id = ?").get(holdId);
    if (!hold) throw new Error(`未知预留: ${holdId}`);
    this.db.query("UPDATE x_holds SET status = 'settled' WHERE id = ?").run(holdId);
    this.insertLedger(entry);
  }

  freezeHold(holdId: string, entry: XLedgerEntry): void {
    const hold = this.db.query("SELECT id FROM x_holds WHERE id = ?").get(holdId);
    if (!hold) throw new Error(`未知预留: ${holdId}`);
    this.db.query("UPDATE x_holds SET status = 'frozen', note = ? WHERE id = ?").run(entry.note ?? "charge_unknown", holdId);
    this.insertLedger({ ...entry, chargeUnknown: true });
  }

  /** 0 费用调用（如免费的 /v1/me）：不占预留，直接记一笔 0 credit 校准余额 */
  recordZeroCreditCall(entry: XLedgerEntry): void {
    this.insertLedger({ ...entry, creditsCharged: 0 });
  }

  private insertLedger(entry: XLedgerEntry): void {
    this.db.query(`
      INSERT INTO x_ledger (at, endpoint, label, http_status, credits_charged, balance_remaining, cache, items, latency_ms, empty_result, charge_unknown, note, request_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      entry.at, entry.endpoint, entry.label ?? null, entry.httpStatus, entry.creditsCharged,
      entry.balanceRemaining, entry.cache, entry.items, entry.latencyMs,
      entry.emptyResult ? 1 : 0, entry.chargeUnknown ? 1 : 0, entry.note ?? null, entry.requestId ?? null,
    );
  }

  markAuthPaused(nowMs = Date.now()): void {
    this.setMeta("auth_paused_at", new Date(nowMs).toISOString());
  }

  isAuthPaused(): boolean {
    return this.getMeta("auth_paused_at") !== null;
  }

  budgetSummary(nowMs = Date.now()): {
    balance: number | null;
    balanceFloor: number;
    dailyCap: number;
    dailySpent: number;
    dailyRemaining: number;
    emptyCallsLast24h: number;
    emptyLimit: number;
    totalSpent: number;
    heldTotal: number;
    frozenHolds: number;
    pendingHolds: number;
  } {
    const held = this.heldTotal();
    const balance = this.latestBalance();
    const dailySpent = this.spentSince(nowMs - 24 * 3600_000);
    return {
      balance,
      balanceFloor: this.policy.balanceFloor,
      dailyCap: this.policy.dailyCap,
      dailySpent,
      dailyRemaining: round(Math.max(0, Math.min(this.policy.dailyCap - dailySpent - held, balance === null ? 0 : balance - this.policy.balanceFloor - held))),
      emptyCallsLast24h: this.emptyCountSince(nowMs - 24 * 3600_000),
      emptyLimit: this.policy.emptyLimit,
      totalSpent: this.spentTotal(),
      heldTotal: held,
      frozenHolds: this.frozenHolds().length,
      pendingHolds: this.pendingHolds().length,
    };
  }

  // ---------------- runs ----------------
  recordRun(run: XRunRecord): void {
    this.db.query(`
      INSERT INTO x_runs (started_at, finished_at, ok, status, reason, items, new_posts, credits_charged, balance_remaining, http_status, latency_ms, cache, error_code, error_message)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      run.startedAt, run.finishedAt, run.ok ? 1 : 0, run.status, run.reason, run.items, run.newPosts,
      run.creditsCharged, run.balanceRemaining, run.httpStatus, run.latencyMs, run.cache, run.errorCode, run.errorMessage,
    );
  }

  lastRun(): XRunRow | null {
    const r = this.db.query("SELECT * FROM x_runs ORDER BY id DESC LIMIT 1").get() as any;
    return r ? this.mapRun(r) : null;
  }

  lastSuccessRun(): XRunRow | null {
    const r = this.db.query("SELECT * FROM x_runs WHERE ok = 1 AND status = 'ok' ORDER BY id DESC LIMIT 1").get() as any;
    return r ? this.mapRun(r) : null;
  }

  recentRuns(limit = 10): XRunRow[] {
    return (this.db.query("SELECT * FROM x_runs ORDER BY id DESC LIMIT ?").all(Math.max(1, Math.min(50, limit))) as any[]).map((r) => this.mapRun(r));
  }

  private mapRun(r: any): XRunRow {
    return {
      id: Number(r.id),
      startedAt: String(r.started_at),
      finishedAt: String(r.finished_at),
      ok: r.ok === 1,
      status: String(r.status),
      reason: r.reason ?? null,
      items: Number(r.items) || 0,
      newPosts: Number(r.new_posts) || 0,
      creditsCharged: Number(r.credits_charged) || 0,
      balanceRemaining: r.balance_remaining ?? null,
      httpStatus: r.http_status ?? null,
      latencyMs: r.latency_ms ?? null,
      cache: r.cache ?? null,
      errorCode: r.error_code ?? null,
      errorMessage: r.error_message ?? null,
    };
  }
}

export interface XFeedItem {
  postId: string;
  handle: string;
  authorName: string | null;
  authorAvatarUrl: string | null;
  authorVerified: boolean;
  text: string;
  url: string;
  lang: string | null;
  createdAt: string;
  collectedAt: string;
  ingestLagMs: number | null;
  tier: number;
  tierLabel: string;
  countries: { code: string; name: string }[];
  countryConfidence: "single" | "multiple" | "none";
  geoMethod: "text_mention";
  metrics: { likes: number | null; retweets: number | null; replies: number | null; views: number | null };
  flags: { isRetweet: boolean; isReply: boolean; isQuote: boolean };
  analysis: XSummary | null;
  analysisState: XSummaryState;
}

export function buildXFeedPayload(store: XStore, opts: { limit?: number; nowMs?: number; configured: boolean; intervalMs: number; nextPollAt: string | null; moduleError?: string | null; ledgerStore?: XStore; provider?: "xdataapi" | "twexapi"; summariesEnabled?: boolean }) {
  const nowMs = opts.nowMs ?? Date.now();
  const limit = Math.max(1, Math.min(150, opts.limit ?? 100));
  const posts=store.queryRecentPosts(limit, nowMs);
  let analyses: ReturnType<XStore["summariesForPosts"]>;
  try { analyses=store.summariesForPosts(posts,opts.summariesEnabled??false); }
  catch { analyses=new Map(posts.map(p=>[p.postId,{analysis:null,analysisState:"failed" as const}])); }
  const provider = opts.provider ?? "xdataapi";
  const configuredAccounts = provider === "twexapi" ? X_ACCOUNTS : X_LEGACY_ACCOUNTS;
  const profiles = new Map(X_ACCOUNTS.map(a => [a.handle.toLowerCase(), store.getAccount(a.handle)]));
  const items: XFeedItem[] = posts.map((p) => ({
    ...(analyses.get(p.postId) ?? {analysis:null,analysisState:"off" as const}),
    postId: p.postId,
    handle: p.authorHandle,
    authorName: p.authorName,
    authorAvatarUrl: profiles.get(p.authorHandle.toLowerCase())?.avatarUrl ?? null,
    authorVerified: p.authorVerified,
    text: p.text,
    url: p.url,
    lang: p.lang,
    createdAt: p.createdAt,
    collectedAt: p.collectedAt,
    ingestLagMs: p.ingestLagMs,
    tier: p.tier,
    tierLabel: p.tier === 1 ? "T1 权威机构/通讯社" : p.tier === 2 ? "T2 成熟媒体" : "T3 未收录账号",
    countries: p.countryCodes.map((code) => ({ code, name: countryNames([code])[0] ?? code })),
    countryConfidence: p.countryConfidence,
    geoMethod: "text_mention",
    metrics: { likes: p.likes, retweets: p.retweets, replies: p.replies, views: p.views },
    flags: { isRetweet: p.isRetweet, isReply: p.isReply, isQuote: p.isQuote },
  }));
  const ledger = opts.ledgerStore ?? store;
  const providerLabel = provider === "twexapi" ? "TwexAPI" : "XDataAPI";
  const budget = ledger.budgetSummary(nowMs);
  const lastRun = ledger.lastRun();
  const lastSuccess = ledger.lastSuccessRun();
  const frozen = budget.frozenHolds > 0;
  const authPaused = ledger.isAuthPaused();
  const pausedReason = ledger.getMeta("paused_reason");
  let status: "ok" | "degraded" | "paused" | "not_configured" | "unavailable" = "ok";
  let reason: string | null = null;
  if (opts.moduleError) {
    status = "unavailable";
    reason = opts.moduleError;
  } else if (!opts.configured) {
    status = "not_configured";
    reason = `X 采集未配置 API Key，等待配置 ${provider === "twexapi" ? "TWEXAPI_KEY" : "XDATA_API_KEY"}。`;
  } else if (frozen) {
    status = "paused";
    reason = "检测到扣费状态未知的冻结预留：采集已自动暂停，等待人工对账。";
  } else if (authPaused) {
    status = "paused";
    reason = `${providerLabel} 认证失败（401/403）：采集已暂停，等待凭证修复并重启。`;
  } else if (pausedReason === "daily_cap") {
    status = "paused";
    reason = `每日采集额度已用尽（${budget.dailyCap} credits/24h），采集已自动暂停，滚动窗口恢复后继续。`;
  } else if (pausedReason === "empty_limit") {
    status = "paused";
    reason = `24 小时内空轮询次数已达 ${budget.emptyLimit} 次上限，采集已自动暂停，等待窗口恢复。`;
  } else if (pausedReason === "balance_floor") {
    status = "paused";
    reason = `余额已接近保护线 ${budget.balanceFloor} credits，采集已自动暂停。`;
  } else if (!ledger.getCursor() && !lastSuccess && store.countPosts() === 0) {
    status = "ok";
    reason = lastRun && !lastRun.ok ? `首次采集尚未成功：${lastRun.errorMessage ?? lastRun.status}` : "已连接，等待首轮采集。";
    if (lastRun && !lastRun.ok) status = "degraded";
  } else if (lastRun && !lastRun.ok) {
    status = "degraded";
    reason = lastRun.status === "busy" ? `${providerLabel} 限流（429），已按 Retry-After 退避，将自动重试。` :
      lastRun.status === "outage" ? `${providerLabel} 暂时不可用（5xx/超时），显示上次成功结果。` :
      `最近一次采集未成功：${lastRun.errorMessage ?? lastRun.reason ?? lastRun.status}`;
  }
  const accounts = configuredAccounts.map((a) => {
    const stored = profiles.get(a.handle.toLowerCase());
    return {
      handle: a.handle,
      name: stored?.name ?? a.name,
      tier: a.tier,
      note: a.note,
      configured: true,
      profileResolved: Boolean(stored?.userId),
      avatarUrl: stored?.avatarUrl ?? null,
    };
  });
  return {
    available: true,
    provider,
    status,
    reason,
    generatedAt: new Date(nowMs).toISOString(),
    lastSuccessAt: lastSuccess?.finishedAt ?? null,
    lastAttemptAt: lastRun?.finishedAt ?? null,
    lastError: lastRun && !lastRun.ok ? lastRun.reason ?? lastRun.errorMessage ?? lastRun.status : null,
    intervalMs: opts.intervalMs,
    nextPollAt: opts.nextPollAt,
    budget,
    accounts,
    counts: { totalStored: store.countPosts(), recentStored: store.countRecentPosts(nowMs), shown: items.length },
    disclaimer: "X 实时动态为独立数据源原帖，未经 POLYGLOBE 新闻核验，不进入新闻正文库与 AI 精选；AI 中文摘要仅基于原帖，不代表事实核验；点击跳转 X 查看原文。" + (provider === "twexapi" ? " TwexAPI 将国际新闻与 AI 科技账号分为四组轮询；每30分钟（或配置的更长间隔）搜索一组，单轮最多20条，不保证完整时间线。" : ""),
    items,
  };
}