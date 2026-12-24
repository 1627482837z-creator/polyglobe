/**
 * AI 精选主链路（B2）：
 *   快照 → 规则预筛（PASS/BLOCK/UNKNOWN）→ 增量复用（contentHash 未变不重算）
 *   → micro-batch（K=6）调 GLM（经 B1 网关：回执/预算/熔断/缓存/并发闸门）
 *   → 服务端校验门（validate.ts）→ ai_analyses（只写新表，绝不碰 channel_snapshots）
 *
 * 读接口 buildSelectionResponse 只读 ai_analyses + 内存状态，绝不在请求路径调用模型；
 * 模型不可用时如实返回 {available:false, reason, retryAfterSec}，前端回退到现有新闻列表。
 */
import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { NewsItem } from "../schema";
import { normalizeUrl } from "../rss";
import { AiGate } from "./gate";
import { aiConfig, newsAiEnabled, newsAiRoutes, xProviderEnv, type NewsAiRoute, type AiEnv } from "./config";
import { newsChatJson, keyFingerprint, loadCircuit, type AiFailureKind } from "./llm";
import { budgetCheck, getBudget } from "./budget";
import { authBlocked, circuitCheck } from "./circuit";
import { sha256Hex, stableStringify } from "./receipts";
import { prefilterBatch, type PrefilterLabel } from "./prefilter";
import { PROMPT_VERSION, SELECTION_SYSTEM, buildSelectionUser } from "./prompts";
import { validateSelectionItem, type ValidSelection } from "./validate";
import { decideSelected, sourceTier, type SourceTier } from "./sourceTiers";

export const SELECTION_BATCH_SIZE = 6;
export const SELECTION_MAX_PER_RUN_DEFAULT = 36;
export const ANALYSIS_TTL_MS = 7 * 24 * 3600_000;

/** 校验门放行的批量输出外壳；单条字段在 validate.ts 里逐条防御性校验。 */
const SelectionBatchSchema = z.object({ items: z.array(z.unknown()) });

export type SelectionCandidate = {
  itemKey: string;
  contentHash: string;
  channelId: string;
  /** 原文链接（canonicalUrl > originalUrl > url），AI 内容必须带原文链接 */
  url: string;
  title: string;
  summary: string;
  source: string;
  publishedAt: string | null;
  tier: SourceTier;
  prefilter: PrefilterLabel;
  prefilterReason: string;
};

export type SelectionSnapshotChannel = { id: string; items: NewsItem[] };

export type ExistingAnalysis = { contentHash: string; promptVersion: string; selected: boolean };

export function itemKeyFor(channelId: string, url: string): string {
  return sha256Hex(`${channelId}|${normalizeUrl(url)}`);
}

export function contentHashFor(input: {
  title: string;
  summary: string;
  source: string;
  url: string;
}): string {
  return sha256Hex(
    stableStringify({ t: input.title.trim(), s: input.summary.trim(), src: input.source.trim(), u: input.url.trim() }),
  );
}

export function itemLinkOf(it: Pick<NewsItem, "url" | "canonicalUrl" | "originalUrl">): string {
  return it.canonicalUrl || it.originalUrl || it.url;
}

export type Collected = {
  total: number;
  reused: number;
  blocked: number;
  toRun: SelectionCandidate[];
};

/**
 * 收集候选：逐条打信源等级 + 规则预筛 + 增量判定。
 *  - BLOCK：不送模型；
 *  - 已有同 contentHash + 同 promptVersion 的行：复用，不重算；
 *  - 其余（PASS 优先，其次 UNKNOWN，同档按 itemKey 稳定排序）进入 toRun。
 */
export function collectCandidates(
  channels: SelectionSnapshotChannel[],
  existing: Map<string, ExistingAnalysis>,
  promptVersion = PROMPT_VERSION,
): Collected {
  type Raw = { key: string; channelId: string; item: NewsItem };
  const raws: Raw[] = [];
  for (const ch of channels) {
    for (const item of ch.items ?? []) {
      if (!item || typeof item.url !== "string" || !item.url) continue;
      raws.push({ key: itemKeyFor(ch.id, item.url), channelId: ch.id, item });
    }
  }
  const verdicts = prefilterBatch(
    raws.map((r) => ({ key: r.key, title: r.item.title ?? "", summary: r.item.summary ?? "", url: r.item.url, source: r.item.source })),
  );
  let reused = 0;
  let blocked = 0;
  const toRun: SelectionCandidate[] = [];
  for (const r of raws) {
    const verdict = verdicts.get(r.key) ?? { label: "UNKNOWN" as const, reason: "未判定" };
    if (verdict.label === "BLOCK") {
      blocked += 1;
      continue;
    }
    const link = itemLinkOf(r.item);
    const contentHash = contentHashFor({
      title: r.item.title ?? "",
      summary: r.item.summary ?? "",
      source: r.item.source ?? "",
      url: link,
    });
    const prev = existing.get(r.key);
    if (prev && prev.contentHash === contentHash && prev.promptVersion === promptVersion) {
      reused += 1;
      continue;
    }
    toRun.push({
      itemKey: r.key,
      contentHash,
      channelId: r.channelId,
      url: link,
      title: r.item.title ?? "",
      summary: r.item.summary ?? "",
      source: r.item.source ?? "",
      publishedAt: r.item.publishedAt ?? null,
      tier: sourceTier(r.item.source ?? "", r.item.sourceDomain ?? null),
      prefilter: verdict.label,
      prefilterReason: verdict.reason,
    });
  }
  const rank = (c: SelectionCandidate) => (c.prefilter === "PASS" ? 0 : 1);
  // 稳定排序：PASS 在前、UNKNOWN 在后；同档保持快照原始顺序（模型 id cN 与批内顺序一一对应，便于测试与排查）
  toRun.sort((a, b) => rank(a) - rank(b));
  return { total: raws.length, reused, blocked, toRun };
}

export function loadExistingAnalyses(sqlite: Database): Map<string, ExistingAnalysis> {
  const rows = sqlite
    .query("SELECT item_key, content_hash, prompt_version, selected FROM ai_analyses")
    .all() as { item_key: string; content_hash: string; prompt_version: string; selected: number }[];
  const map = new Map<string, ExistingAnalysis>();
  for (const r of rows) {
    map.set(r.item_key, {
      contentHash: r.content_hash ?? "",
      promptVersion: r.prompt_version ?? "",
      selected: r.selected === 1,
    });
  }
  return map;
}

function upsertAnalysis(
  sqlite: Database,
  c: SelectionCandidate,
  v: ValidSelection,
  selected: boolean,
  model: string,
  now: number,
): void {
  sqlite
    .query(
      `INSERT INTO ai_analyses
         (item_key, url, channel_id, source, source_tier, content_hash, category, score, selected,
          title_zh, summary_zh, reason_zh, countries_json, evidence_json, prompt_version, model, analyzed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(item_key) DO UPDATE SET
         url = excluded.url, channel_id = excluded.channel_id, source = excluded.source,
         source_tier = excluded.source_tier, content_hash = excluded.content_hash,
         category = excluded.category, score = excluded.score, selected = excluded.selected,
         title_zh = excluded.title_zh, summary_zh = excluded.summary_zh, reason_zh = excluded.reason_zh,
         countries_json = excluded.countries_json, evidence_json = excluded.evidence_json,
         prompt_version = excluded.prompt_version, model = excluded.model, analyzed_at = excluded.analyzed_at`,
    )
    .run(
      c.itemKey,
      c.url,
      c.channelId,
      c.source,
      c.tier,
      c.contentHash,
      v.category,
      v.score,
      selected ? 1 : 0,
      v.titleZh,
      v.summaryZh,
      v.reasonZh,
      JSON.stringify(v.countries),
      JSON.stringify({ basis: v.basis }),
      PROMPT_VERSION,
      model,
      now,
    );
}

/**
 * 校验失败（模型确实返回了这条、但没过服务端校验门）：记一行"已分析但未入选"
 * （清空 AI 文本，避免旧文与新内容错配；记 content_hash 使同一内容 7 天 TTL 内不重复送模型，省预算）。
 * 注意：模型漏配（没返回该 id）、429/超时/预算不足、鉴权失败都不走这里，不写负面缓存。
 */
function markUnselected(sqlite: Database, c: SelectionCandidate, model: string, now: number): void {
  sqlite
    .query(
      `INSERT INTO ai_analyses
         (item_key, url, channel_id, source, source_tier, content_hash, category, score, selected,
          title_zh, summary_zh, reason_zh, countries_json, evidence_json, prompt_version, model, analyzed_at)
       VALUES (?, ?, ?, ?, ?, ?, '', 0, 0, '', '', '', '[]', '[]', ?, ?, ?)
       ON CONFLICT(item_key) DO UPDATE SET
         url = excluded.url, channel_id = excluded.channel_id, source = excluded.source,
         source_tier = excluded.source_tier, content_hash = excluded.content_hash,
         category = '', score = 0, selected = 0, title_zh = '', summary_zh = '', reason_zh = '',
         countries_json = '[]', evidence_json = '[]', prompt_version = excluded.prompt_version,
         model = excluded.model, analyzed_at = excluded.analyzed_at`,
    )
    .run(c.itemKey, c.url, c.channelId, c.source, c.tier, c.contentHash, PROMPT_VERSION, model, now);
}

/**
 * 模型漏配（输出里缺这个 id）：不写任何"已处理"记录，下一轮仍会进入候选池重试。
 * 若该条此前有旧分析行，则把它清空并把 content_hash 置空，防止旧文继续挂在已变化的新闻上。
 */
function clearStaleAnalysis(sqlite: Database, itemKey: string, now: number): void {
  sqlite
    .query(
      `UPDATE ai_analyses
          SET content_hash = '', category = '', score = 0, selected = 0,
              title_zh = '', summary_zh = '', reason_zh = '', countries_json = '[]', evidence_json = '[]',
              analyzed_at = ?
        WHERE item_key = ?`,
    )
    .run(now, itemKey);
}

export type SelectionJobDeps = {
  sqlite?: Database;
  env?: AiEnv;
  fetchFn?: typeof fetch;
  now?: () => number;
  gate?: AiGate;
  snapshot?: { channels: SelectionSnapshotChannel[] };
  maxItems?: number;
  batchSize?: number;
};

export type SelectionJobResult = {
  status: "ok" | "degraded" | "skipped";
  reason?: AiFailureKind | "no_snapshot" | "no_candidates";
  batches: number;
  processed: number;
  accepted: number;
  rejected: number;
  /** 模型漏配的条数（未写负面缓存，下一轮重试） */
  missing: number;
  selected: number;
  reused: number;
  blocked: number;
  retryAfterSec?: number;
};

let inflight: Promise<SelectionJobResult> | null = null;

/** single-flight：同一时刻只跑一轮（不阻塞调用方时可 void 掉返回的 Promise）。 */
export function runSelectionJob(deps: SelectionJobDeps = {}): Promise<SelectionJobResult> {
  if (inflight) return inflight;
  const p = runSelectionJobInner(deps).finally(() => {
    inflight = null;
  });
  inflight = p;
  return p;
}

function maxItemsFromEnv(env: AiEnv): number {
  const raw = env.AI_MAX_ITEMS_PER_RUN?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.min(200, Math.floor(n)) : SELECTION_MAX_PER_RUN_DEFAULT;
}

async function runSelectionJobInner(deps: SelectionJobDeps): Promise<SelectionJobResult> {
  const sqlite = deps.sqlite ?? (await import("../db")).sqliteDb;
  const env = deps.env ?? process.env;
  const nowFn = deps.now ?? Date.now;
  const cfg = aiConfig(env);
  const zero = { batches: 0, processed: 0, accepted: 0, rejected: 0, missing: 0, selected: 0, reused: 0, blocked: 0 };
  // 未启用（无 Key / AI_ENABLED=false）：直接跳过，不读写 ai_analyses，不产生任何"已处理"记录
  if (!newsAiEnabled(env)) return { status: "skipped", reason: "off", ...zero };

  let snapshot = deps.snapshot;
  if (!snapshot) {
    const { getGlobeData } = await import("../news");
    const g = await getGlobeData();
    if ((g as { unchanged?: boolean }).unchanged) return { status: "skipped", reason: "no_snapshot", ...zero };
    snapshot = { channels: (g as { channels: SelectionSnapshotChannel[] }).channels };
  }

  const existing = loadExistingAnalyses(sqlite);
  const collected = collectCandidates(snapshot.channels, existing);
  const maxItems = deps.maxItems ?? maxItemsFromEnv(env);
  const batchSize = Math.max(1, deps.batchSize ?? SELECTION_BATCH_SIZE);
  const toRun = collected.toRun.slice(0, maxItems);

  // 清理 7 天前的旧分析行（保持表小；不删当前选中项）
  sqlite.query("DELETE FROM ai_analyses WHERE analyzed_at < ?").run(nowFn() - ANALYSIS_TTL_MS);

  if (toRun.length === 0) {
    return { status: "skipped", reason: "no_candidates", ...zero, reused: collected.reused, blocked: collected.blocked };
  }

  const result = { batches: 0, processed: 0, accepted: 0, rejected: 0, missing: 0, selected: 0 };
  let degrade: { kind: AiFailureKind; retryAfterSec?: number } | null = null;

  for (let i = 0; i < toRun.length; i += batchSize) {
    const batch = toRun.slice(i, i + batchSize);
    const promptItems = batch.map((c, idx) => ({
      id: `c${idx + 1}`,
      source: c.source,
      tier: c.tier,
      title: c.title,
      summary: c.summary,
      publishedAt: c.publishedAt,
    }));
    const res = await newsChatJson(
      {
        purpose: "selection",
        identity: { pv: PROMPT_VERSION, items: batch.map((c) => [c.itemKey, c.contentHash]) },
        promptVersion: PROMPT_VERSION,
        system: SELECTION_SYSTEM,
        user: buildSelectionUser(promptItems),
        schema: SelectionBatchSchema,
        maxTokens: 1600,
      },
      { sqlite, env, fetchFn: deps.fetchFn, now: deps.now, gate: deps.gate },
    );
    if (!res.ok) {
      degrade = { kind: res.kind, retryAfterSec: res.retryAfterSec };
      break;
    }
    result.batches += 1;
    result.processed += batch.length;
    const byId = new Map(batch.map((c, idx) => [`c${idx + 1}`, c] as const));
    const seen = new Set<string>();
    for (const raw of res.data.items) {
      const id = raw && typeof raw === "object" ? (raw as { id?: unknown }).id : undefined;
      if (typeof id !== "string" || !byId.has(id) || seen.has(id)) continue;
      seen.add(id);
      const c = byId.get(id)!;
      const outcome = validateSelectionItem(raw, { title: c.title, summary: c.summary });
      if (!outcome.ok) {
        if (process.env.NODE_ENV !== "test") {
          const rawReason = raw && typeof raw === "object" ? (raw as { reasonZh?: unknown }).reasonZh : undefined;
          console.warn(
            `[ai] selection reject ${c.channelId} ${c.url}: ${outcome.reasons.join("; ")}` +
              (typeof rawReason === "string" ? ` | reasonZh=${rawReason}` : ""),
          );
        }
        result.rejected += 1;
        markUnselected(sqlite, c, res.model, nowFn());
        continue;
      }
      const v = outcome.value;
      const prevSelected = existing.get(c.itemKey)?.selected ?? false;
      const selected = decideSelected({ score: v.score, tier: c.tier, keep: v.keep, prevSelected });
      upsertAnalysis(sqlite, c, v, selected, res.model, nowFn());
      result.accepted += 1;
      if (selected) result.selected += 1;
    }
    for (const [id, c] of byId) {
      if (seen.has(id)) continue;
      // 模型漏配：不写负面缓存（下一轮仍进入候选池）；只清掉可能残留的旧分析行
      result.missing += 1;
      clearStaleAnalysis(sqlite, c.itemKey, nowFn());
    }
  }

  const base = {
    ...result,
    reused: collected.reused,
    blocked: collected.blocked,
  };
  if (degrade) {
    return { status: "degraded", reason: degrade.kind, retryAfterSec: degrade.retryAfterSec, ...base };
  }
  return { status: "ok", ...base };
}

// ---------------- 读接口（只读 ai_analyses，不触发任何模型调用） ----------------

export type AiSelectionItem = {
  itemKey: string;
  channelId: string;
  url: string;
  titleZh: string;
  summaryZh: string;
  reasonZh: string;
  score: number;
  category: string;
  countries: string[];
  source: string;
  sourceTier: number;
  evidence: string;
  analyzedAt: string;
  aiGenerated: true;
  model?: string;
};

type AnalysisRow = {
  item_key: string;
  url: string;
  channel_id: string;
  source: string;
  source_tier: number;
  category: string;
  score: number;
  title_zh: string;
  summary_zh: string;
  reason_zh: string;
  countries_json: string;
  evidence_json: string;
  analyzed_at: number;
  model?: string;
};

function parseJsonSafe<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function readSelection(
  sqlite: Database,
  opts: { channel?: string; limit?: number; now?: number; liveKeys?: Set<string> } = {},
): AiSelectionItem[] {
  const now = opts.now ?? Date.now();
  const limit = Math.min(60, Math.max(1, opts.limit ?? 30));
  const rows = sqlite
    .query(
      `SELECT * FROM ai_analyses
        WHERE selected = 1 AND analyzed_at >= ?
        ORDER BY score DESC, analyzed_at DESC`,
    )
    .all(now - ANALYSIS_TTL_MS) as AnalysisRow[];
  const out: AiSelectionItem[] = [];
  for (const r of rows) {
    if (opts.channel && r.channel_id !== opts.channel) continue;
    if (opts.liveKeys && !opts.liveKeys.has(r.item_key)) continue;
    const ev = parseJsonSafe<{ basis?: string }>(r.evidence_json, {});
    out.push({
      itemKey: r.item_key,
      channelId: r.channel_id,
      url: r.url,
      titleZh: r.title_zh,
      summaryZh: r.summary_zh,
      reasonZh: r.reason_zh,
      score: r.score,
      category: r.category,
      countries: parseJsonSafe<string[]>(r.countries_json, []),
      source: r.source,
      sourceTier: r.source_tier,
      evidence: typeof ev.basis === "string" ? ev.basis : "",
      analyzedAt: new Date(r.analyzed_at).toISOString(),
      aiGenerated: true,
      model: r.model || undefined,
    });
    if (out.length >= limit) break;
  }
  return out;
}

export function latestAnalysesAt(sqlite: Database): number | null {
  const row = sqlite.query("SELECT MAX(analyzed_at) AS t FROM ai_analyses WHERE selected = 1").get() as
    | { t: number | null }
    | null;
  return typeof row?.t === "number" ? row.t : null;
}

export type SelectionModelState = "ok" | "busy" | "outage" | "budget" | "off" | "auth" | "refused";

export type NewsModelStatus = {state:SelectionModelState;retryAfterSec?:number;route?:NewsAiRoute};
export function selectionModelStatus(
  sqlite: Database, env: AiEnv = process.env, now: number = Date.now(),
): NewsModelStatus {
  const routes=newsAiRoutes(env);
  if(!routes.length)return {state:"off"};
  const cfg=aiConfig(env);
  let first:NewsModelStatus|undefined;
  for(const route of routes){
    const active=route==="primary"?cfg:aiConfig(xProviderEnv(env,route));
    const circuit=loadCircuit(sqlite,route==="primary"?undefined:"x:"+route);
    const auth=authBlocked(circuit,keyFingerprint(active.apiKey),now);
    let status:NewsModelStatus;
    if(auth.blocked)status={state:auth.status===401?"auth":"refused",retryAfterSec:Math.max(1,Math.ceil(auth.retryAfterMs/1000))};
    else {
      const decision=circuitCheck(circuit,now);
      if(!decision.allow)status={state:decision.kind,retryAfterSec:Math.max(1,Math.ceil(decision.retryAfterMs/1000))};
      else {
        const b=budgetCheck(sqlite,getBudget(sqlite,"global",cfg,env),now);
        if(!b.ok)status={state:"budget",retryAfterSec:Math.max(1,Math.ceil(b.retryAfterMs/1000))};
        else if(route==="openrouter" && (sqlite.query("SELECT COUNT(*) AS n FROM ai_calls WHERE model=? AND created_at>=?").get(active.model,Math.floor(now/86400000)*86400000) as {n:number}).n>=50)
          status={state:"busy",retryAfterSec:Math.ceil((Math.floor(now/86400000)*86400000+86400000-now)/1000)};
        else status={state:"ok"};
      }
    }
    // never describe a rejected access/content permission as ready through a different route.
    if(status.state==="refused" || status.state==="budget")return status;
    if(status.state==="ok")return route==="primary"?status:{...status,route};
    first??=status;
  }
  return first??{state:"off"};
}

export type SelectionResponse =
  | {
      available: false;
      reason: "pending" | "busy" | "circuit_open" | "budget" | "off" | "auth" | "refused";
      retryAfterSec?: number;
      items: [];
      model: string;
      promptVersion: string;
      generatedAt: string | null;
    }
  | {
      available: true;
      items: AiSelectionItem[];
      model: string;
      promptVersion: string;
      generatedAt: string | null;
      degraded: boolean;
      status: NewsModelStatus;
    };

/** 组装 /api/ai/selection 响应：只读结果表 + 熔断/预算状态，不调用模型。 */
export function buildSelectionResponse(
  sqlite: Database,
  opts: { env?: AiEnv; now?: number; liveKeys?: Set<string>; channel?: string; limit?: number } = {},
): SelectionResponse {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  const cfg = aiConfig(env);
  const status = selectionModelStatus(sqlite, env, now);
  const items = readSelection(sqlite, {
    channel: opts.channel,
    limit: opts.limit,
    now,
    liveKeys: opts.liveKeys,
  });
  const latest = latestAnalysesAt(sqlite);
  const base = {
    model: (sqlite.query("SELECT model FROM ai_analyses WHERE selected=1 ORDER BY analyzed_at DESC LIMIT 1").get() as {model:string}|null)?.model || cfg.model,
    promptVersion: PROMPT_VERSION,
    generatedAt: latest !== null ? new Date(latest).toISOString() : null,
  };
  if (items.length === 0 || status.state === "off") {
    const reason: "pending" | "busy" | "circuit_open" | "budget" | "off" | "auth" | "refused" =
      status.state === "ok" ? "pending" : status.state === "outage" ? "circuit_open" : status.state;
    return {
      available: false,
      reason,
      ...(status.retryAfterSec ? { retryAfterSec: status.retryAfterSec } : {}),
      items: [],
      ...base,
    };
  }
  return {
    available: true,
    items,
    ...base,
    degraded: status.state !== "ok",
    status,
  };
}

/** 把快照里的条目 key 收成集合（读接口只展示仍在当前快照里的 AI 精选，避免展示过期条目）。 */
export function liveKeysOf(channels: SelectionSnapshotChannel[]): Set<string> {
  const out = new Set<string>();
  for (const ch of channels) {
    for (const it of ch.items ?? []) {
      if (it && typeof it.url === "string") out.add(itemKeyFor(ch.id, it.url));
    }
  }
  return out;
}

/**
 * 降级后是否需要在后台自动续跑（预算/429 繁忙/熔断）：
 * 返回建议的延迟毫秒数；ok/skipped 或需人工修复配置的失败（auth/refused/unusable 等）返回 null。
 */
export function nextResumeDelayMs(r: SelectionJobResult): number | null {
  if (r.status !== "degraded") return null;
  if (r.reason !== "budget" && r.reason !== "busy" && r.reason !== "outage") return null;
  const sec = r.retryAfterSec && r.retryAfterSec > 0 ? r.retryAfterSec : 60;
  return Math.min(900_000, Math.max(5_000, sec * 1000 + 1000));
}

let resumeTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleResume(job: Promise<SelectionJobResult>): void {
  void job
    .then((r) => {
      const delay = nextResumeDelayMs(r);
      if (delay === null || resumeTimer) return;
      resumeTimer = setTimeout(() => {
        resumeTimer = undefined;
        if (process.env.NODE_ENV === "test" || process.env.ENTRY_REFRESH === "off") return;
        if (!newsAiEnabled()) return;
        scheduleResume(runSelectionJob());
      }, delay);
      resumeTimer.unref?.();
    })
    .catch((err) => console.warn("[ai] selection job failed:", err));
}

/**
 * 刷新完成后的后台入口：不阻塞主链路、不在请求路径调用模型。
 * 测试环境（NODE_ENV=test）与 ENTRY_REFRESH=off 不触发；未配 AI_API_KEY 时不触发。
 * 预算/429/熔断降级后按 retryAfterSec 自动续跑，恢复后无需人工介入。
 */
export function kickSelectionJob(): void {
  if (process.env.NODE_ENV === "test" || process.env.ENTRY_REFRESH === "off") return;
  if (!newsAiEnabled()) return;
  if (resumeTimer) {
    clearTimeout(resumeTimer);
    resumeTimer = undefined;
  }
  scheduleResume(runSelectionJob());
}