/**
 * 阶段2.1b LLM 逐句生成 + 校验门（PLAN-2.1）。
 *
 * 老大决定先不配 LLM key：开关 EXPLAIN_ENABLED 默认关、无 key 时
 * 整层关闭零生成，线上不产生解释字段；生成路径以 mock 隔离测试验证。
 *
 * 红线：校验门通过 ≠ 事实正确。机械校验只拦截可机械核对的编造
 * （摘录非逐字子串、数字/单位/限定词不绑定、专名新增、basis 不自洽、
 * 冲突合并为确定结论），语义正确性靠人工抽检，二者不互相替代。
 * 不确定即拒绝：无依据句剔除并留痕，background 全剔整条不展示，
 * 显示信息不足。whyItMatters 无影响表述材料时固定文案，不推导影响。
 */
import type { Database } from "bun:sqlite";
import { chineseEntityCandidates, explainEnabled, type Eligibility, type ExplainMaterial } from "./explain";

export const EXPLAIN_INSUFFICIENT_TEXT = "当前可用信息不足，暂不提供背景解释。";
export const EXPLAIN_WHY_FIXED_TEXT = "影响范围尚不明确";
export const EXPLAIN_CACHE_TTL_MS = 6 * 3600_000;
export const EXPLAIN_NEGATIVE_TTL_MS = 3600_000;

export type ExplanationEvidence = {
  basisId: string;
  sourceExcerpt: string;
  sourceUrl: string;
  publisher: string;
};
export type ExplanationSentence = {
  sentenceId: string;
  kind: "background" | "whyItMatters";
  text: string;
  basisIds: string[];
  evidence: ExplanationEvidence[];
  fixed?: boolean;
};
export type EventExplanation = {
  sentences: ExplanationSentence[];
  confidence: "high" | "medium" | "low";
  model: string;
  generatedAt: string;
  singleSource?: boolean;
  hasConflict?: boolean;
};
export type RejectedSentence = { text: string; kind: string; reasons: string[] };
export type ValidationResult = {
  explanation: EventExplanation | null;
  rejected: RejectedSentence[];
  structuralError?: string;
};
/** 调用日志结构：只记真实量（字符/耗时/usage 若返回），不估算成本。 */
export type ExplainCallLog = {
  at: string;
  eventKey: string;
  materialHash: string;
  model: string;
  promptChars: number;
  responseChars: number;
  latencyMs: number;
  outcome: "ok" | "rejected-all" | "http-error" | "parse-error" | "no-key" | "disabled" | "insufficient" | "cache-hit" | "negative-cache";
  sentencesKept: number;
  sentencesRejected: number;
  rejectionReasons: string[];
  usageTokens?: number;
};

const IMPACT_RE = /影响|导致|造成|波及|受影响|停运|关闭|上涨|下跌|损失|伤亡|疏散|警告|风险|股价|市场反应|中断|延误|取消/;
const NUMBER_RE = /(约|近|超过|至少|多达|逾)?\s*(\d[\d,]*(?:\.\d+)?)\s*(%|亿美元|万美元|亿元|万元|美元|元|公里|小时|分钟|人|名|例|吨|米|岁|天)?/g;

export function materialHash(materials: ExplainMaterial[]): string {
  const s = materials.map((m) => `${m.basisId}|${m.kind}|${m.snapshotText}`).join("\n");
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

type NumHit = { qualifier: string; value: string; unit: string };
function numbersIn(text: string): NumHit[] {
  const out: NumHit[] = [];
  for (const m of text.matchAll(NUMBER_RE)) {
    out.push({ qualifier: m[1] ?? "", value: m[2].replace(/,/g, ""), unit: m[3] ?? "" });
  }
  return out;
}

/** 数字逐句绑定：值+单位须在该句摘录同现，限定词不得增删，派生数字无摘录即拒。 */
function numberReasons(text: string, excerpts: string[]): string[] {
  const reasons: string[] = [];
  const excerptNums = excerpts.flatMap(numbersIn);
  for (const n of numbersIn(text)) {
    const sameValueUnit = excerptNums.filter((e) => e.value === n.value && e.unit === n.unit);
    if (sameValueUnit.length === 0) {
      reasons.push(`数字无摘录依据：${n.qualifier}${n.value}${n.unit}`);
    } else if (!sameValueUnit.some((e) => e.qualifier === n.qualifier)) {
      reasons.push(`数字限定词与摘录不一致：${n.qualifier || "(无)"}${n.value}${n.unit}`);
    }
  }
  return reasons;
}

/** 专名风险拦截：英文大写/引号实体/中文实体候选须在该句 basis 材料出现。 */
function entityReasons(text: string, basisText: string): string[] {
  const reasons: string[] = [];
  const lower = basisText.toLowerCase();
  for (const m of text.matchAll(/[A-Z][a-z]+(?: [A-Z][a-z]+)*|[A-Z]{2,}/g)) {
    if (!lower.includes(m[0].toLowerCase())) reasons.push(`专名未在basis材料出现：${m[0]}`);
  }
  for (const m of text.matchAll(/[「“]([^」”]{2,30})[」”]/g)) {
    if (!basisText.includes(m[1])) reasons.push(`引号实体未在basis材料出现：${m[1]}`);
  }
  for (const cand of chineseEntityCandidates(text, basisText)) {
    reasons.push(`中文实体候选未在basis材料出现：${cand}`);
  }
  return reasons;
}

/**
 * 逐句校验门：结构/摘录子串/basis自洽/数字/专名/冲突/whyItMatters。
 * evidence 的 publisher/sourceUrl 以材料为准回填，不信任模型自报。
 */
export function validateExplanation(
  raw: unknown,
  eligibility: Eligibility,
  model: string,
  now = new Date(),
): ValidationResult {
  const rejected: RejectedSentence[] = [];
  const fail = (structuralError: string): ValidationResult => ({ explanation: null, rejected, structuralError });
  if (!raw || typeof raw !== "object") return fail("输出非对象");
  const obj = raw as { sentences?: unknown; confidence?: unknown };
  if (!Array.isArray(obj.sentences) || obj.sentences.length === 0) return fail("sentences 缺失或为空");
  const byBasis = new Map(eligibility.materials.map((m) => [m.basisId, m]));
  const conflictUnits = eligibility.conflicts
    .filter((c) => c.field === "number")
    .map((c) => /单位「(.+?)」/.exec(c.detail)?.[1] ?? "")
    .filter(Boolean);

  const kept: ExplanationSentence[] = [];
  let backgroundCount = 0;
  let whyCount = 0;
  for (const [idx, sRaw] of obj.sentences.entries()) {
    const s = (sRaw ?? {}) as Record<string, unknown>;
    const kind = s.kind === "whyItMatters" ? "whyItMatters" : s.kind === "background" ? "background" : null;
    const text = typeof s.text === "string" ? s.text.trim() : "";
    if (!kind || !text || text.length > 200) {
      rejected.push({ text: text || "(空)", kind: String(s.kind ?? "?"), reasons: ["结构不合规：kind/text"] });
      continue;
    }
    if (kind === "background") backgroundCount++; else whyCount++;
    const basisIds = Array.isArray(s.basisIds) ? s.basisIds.filter((b): b is string => typeof b === "string") : [];
    const evidenceRaw = Array.isArray(s.evidence) ? s.evidence : [];
    const reasons: string[] = [];
    const evidence: ExplanationEvidence[] = [];
    if (basisIds.length === 0) reasons.push("basisIds 为空");
    for (const basisId of basisIds) {
      const mat = byBasis.get(basisId);
      if (!mat) { reasons.push(`basisId 指向不存在材料：${basisId}`); continue; }
      const ev = evidenceRaw.find((e) => (e as Record<string, unknown>)?.basisId === basisId) as
        | Record<string, unknown> | undefined;
      const excerpt = typeof ev?.sourceExcerpt === "string" ? ev.sourceExcerpt : "";
      if (!excerpt || !mat.snapshotText.includes(excerpt)) {
        reasons.push(`摘录非材料逐字子串：${basisId}`);
        continue;
      }
      evidence.push({ basisId, sourceExcerpt: excerpt, sourceUrl: mat.sourceUrl, publisher: mat.publisher });
    }
    if (evidence.length > 0) {
      const excerpts = evidence.map((e) => e.sourceExcerpt);
      const basisText = evidence.map((e) => byBasis.get(e.basisId)!.snapshotText).join("\n");
      reasons.push(...numberReasons(text, excerpts));
      reasons.push(...entityReasons(text, basisText));
      // 冲突不合并：冲突单位数字的确定性表述拒绝，除非并列标注出入且多 basis
      for (const unit of conflictUnits) {
        if (numbersIn(text).some((n) => n.unit === unit) &&
            !(/出入|不一致|不同媒体/.test(text) && basisIds.length >= 2)) {
          reasons.push(`冲突事实合并为确定结论：单位「${unit}」`);
        }
      }
      // 仅标题材料只能支撑事件层级：细节数字/专名已由摘录绑定拦截，此处再拦无全文 basis 的 background 细节句
      if (kind === "background" && evidence.every((e) => byBasis.get(e.basisId)!.kind === "title") &&
          numbersIn(text).length > 0) {
        reasons.push("仅标题材料支撑细节数字");
      }
    }
    if (reasons.length > 0) {
      rejected.push({ text, kind, reasons });
      continue;
    }
    // whyItMatters：无影响表述摘录 → 固定文案，不推导影响；单源同样固定
    if (kind === "whyItMatters" &&
        (eligibility.state === "single-source" || !evidence.some((e) => IMPACT_RE.test(e.sourceExcerpt)))) {
      kept.push({
        sentenceId: `s${idx + 1}`, kind, text: EXPLAIN_WHY_FIXED_TEXT,
        basisIds: [], evidence: [], fixed: true,
      });
      continue;
    }
    kept.push({ sentenceId: `s${idx + 1}`, kind, text, basisIds, evidence });
  }
  if (backgroundCount > 2 || whyCount > 1) return fail(`句数超限：background=${backgroundCount} whyItMatters=${whyCount}`);
  const keptBackground = kept.filter((s) => s.kind === "background");
  if (keptBackground.length === 0) return { explanation: null, rejected, structuralError: "background 全剔除，整条不展示" };
  const confidence = obj.confidence === "high" || obj.confidence === "medium" ? obj.confidence : "low";
  return {
    explanation: {
      sentences: kept,
      confidence: eligibility.conflicts.length ? "low" : confidence,
      model,
      generatedAt: now.toISOString(),
      singleSource: eligibility.state === "single-source" || undefined,
      hasConflict: eligibility.conflicts.length > 0 || undefined,
    },
    rejected,
  };
}

export function buildExplainPrompt(eligibility: Eligibility): { system: string; user: string } {
  const mats = eligibility.materials
    .map((m) => `[${m.basisId}] 媒体：${m.publisher} 类型：${m.kind}\n${m.snapshotText}`)
    .join("\n\n");
  const conflicts = eligibility.conflicts.length
    ? `\n已知冲突（不得合并为确定结论，只能并列标注出入或不写）：\n${eligibility.conflicts.map((c) => c.detail).join("\n")}`
    : "";
  return {
    system:
      "你是新闻背景解释生成器。只能使用给定材料，不得补充材料外数字、人物、因果。" +
      "输出 JSON：{\"sentences\":[{\"kind\":\"background|whyItMatters\",\"text\":\"...\",\"basisIds\":[\"m1\"]," +
      "\"evidence\":[{\"basisId\":\"m1\",\"sourceExcerpt\":\"材料逐字摘录\"}]}],\"confidence\":\"high|medium|low\"}。" +
      "background 1-2句，whyItMatters 至多1句且材料含影响表述才写，否则省略。" +
      "每句数字与专名必须出现在该句摘录中，摘录必须逐字复制材料原文。",
    user: `材料：\n${mats}${conflicts}`,
  };
}

type CacheEntry = { at: number; explanation: EventExplanation | null; rejected: RejectedSentence[] };
const cache = new Map<string, CacheEntry>();
/** 在途请求去重：同 eventKey+材料哈希并发只发起一次真实调用 */
const inflight = new Map<string, Promise<GenerateResult>>();
export function clearExplainCache(): void { cache.clear(); inflight.clear(); }

export type GenerateResult = {
  status: ExplainCallLog["outcome"] | "ok";
  explanation: EventExplanation | null;
  rejected: RejectedSentence[];
  log: ExplainCallLog;
};

/**
 * 生成入口：资格门前置（insufficient 零生成零调用）、开关/无 key 整层关闭、
 * 缓存 6h / 失败负缓存 1h、失败降级信息不足（explanation=null）。
 * fetchFn 可注入，mock 隔离测试不打真实网络。
 */
async function generateExplanationInner(
  eventKey: string,
  eligibility: Eligibility,
  opts: {
    env?: Record<string, string | undefined>;
    fetchFn?: typeof fetch;
    now?: Date;
    /** 落库句柄：进程重启后先查库内新鲜记录，避免重复生成 */
    sqlite?: Database;
  } = {},
): Promise<GenerateResult> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  const hash = materialHash(eligibility.materials);
  const model = env.TRANSLATION_MODEL ?? "gpt-4o-mini";
  const baseLog: ExplainCallLog = {
    at: now.toISOString(), eventKey, materialHash: hash, model,
    promptChars: 0, responseChars: 0, latencyMs: 0,
    outcome: "insufficient", sentencesKept: 0, sentencesRejected: 0, rejectionReasons: [],
  };
  const done = (outcome: ExplainCallLog["outcome"], explanation: EventExplanation | null,
    rejected: RejectedSentence[] = [], extra: Partial<ExplainCallLog> = {}): GenerateResult => ({
    status: outcome, explanation, rejected,
    log: {
      ...baseLog, ...extra, outcome,
      sentencesKept: explanation?.sentences.length ?? 0,
      sentencesRejected: rejected.length,
      rejectionReasons: rejected.flatMap((r) => r.reasons),
    },
  });

  if (eligibility.state === "insufficient") return done("insufficient", null);
  if (!explainEnabled(env)) return done("disabled", null);
  const apiKey = env.TRANSLATION_API_KEY?.trim();
  if (!apiKey) return done("no-key", null);

  const cacheKey = `${eventKey}|${hash}`;
  const hit = cache.get(cacheKey);
  if (hit) {
    const ttl = hit.explanation ? EXPLAIN_CACHE_TTL_MS : EXPLAIN_NEGATIVE_TTL_MS;
    if (now.getTime() - hit.at < ttl) {
      return done(hit.explanation ? "cache-hit" : "negative-cache", hit.explanation, hit.rejected);
    }
    cache.delete(cacheKey);
  }

  const { system, user } = buildExplainPrompt(eligibility);
  const base = (env.TRANSLATION_API_BASE ?? "https://api.openai.com/v1").replace(/\/$/, "");
  const fetchFn = opts.fetchFn ?? fetch;
  const started = Date.now();
  let content = "";
  let usageTokens: number | undefined;
  try {
    const res = await fetchFn(`${base}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model, temperature: 0,
        messages: [{ role: "system", content: system }, { role: "user", content: user }],
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      cache.set(cacheKey, { at: now.getTime(), explanation: null, rejected: [] });
      return done("http-error", null, [], { promptChars: system.length + user.length, latencyMs: Date.now() - started });
    }
    const json = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
      usage?: { total_tokens?: number };
    };
    content = json.choices?.[0]?.message?.content?.trim() ?? "";
    usageTokens = json.usage?.total_tokens;
  } catch {
    cache.set(cacheKey, { at: now.getTime(), explanation: null, rejected: [] });
    return done("http-error", null, [], { promptChars: system.length + user.length, latencyMs: Date.now() - started });
  }
  const latencyMs = Date.now() - started;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch {
    cache.set(cacheKey, { at: now.getTime(), explanation: null, rejected: [] });
    return done("parse-error", null, [], { promptChars: system.length + user.length, responseChars: content.length, latencyMs, usageTokens });
  }
  const { explanation, rejected } = validateExplanation(parsed, eligibility, model, now);
  cache.set(cacheKey, { at: now.getTime(), explanation, rejected });
  return done(explanation ? "ok" : "rejected-all", explanation, rejected, {
    promptChars: system.length + user.length, responseChars: content.length, latencyMs, usageTokens,
  });
}


/**
 * 生成入口（去重层）：同键并发合并为一次调用；进程重启后内存缓存
 * 丢失时先查 event_explanations 新鲜记录（成功6h/失败1h），命中
 * 不重复生成、不绕负缓存。查库失败不阻塞（降级走生成路径）。
 */
export async function generateExplanation(
  eventKey: string,
  eligibility: Eligibility,
  opts: Parameters<typeof generateExplanationInner>[2] = {},
): Promise<GenerateResult> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  if (eligibility.state !== "insufficient" && explainEnabled(env) && env.TRANSLATION_API_KEY?.trim()) {
    const hash = materialHash(eligibility.materials);
    const key = `${eventKey}|${hash}`;
    const pending = inflight.get(key);
    if (pending) return pending;
    if (opts.sqlite) {
      try {
        const row = opts.sqlite.query(
          "SELECT explanation_json, rejected_json, log_json, created_at FROM event_explanations WHERE event_key=? AND material_hash=?",
        ).get(eventKey, hash) as { explanation_json: string | null; rejected_json: string; log_json: string; created_at: string } | null;
        if (row) {
          const age = now.getTime() - Date.parse(row.created_at);
          const ttl = row.explanation_json ? EXPLAIN_CACHE_TTL_MS : EXPLAIN_NEGATIVE_TTL_MS;
          if (age >= 0 && age < ttl) {
            const explanation = row.explanation_json ? JSON.parse(row.explanation_json) : null;
            const rejected = JSON.parse(row.rejected_json);
            const log = { ...JSON.parse(row.log_json), outcome: explanation ? "cache-hit" : "negative-cache" };
            return { status: log.outcome, explanation, rejected, log };
          }
        }
      } catch { /* 查库失败降级生成，不阻塞 */ }
    }
    const promise = generateExplanationInner(eventKey, eligibility, opts)
      .finally(() => inflight.delete(key));
    inflight.set(key, promise);
    return promise;
  }
  return generateExplanationInner(eventKey, eligibility, opts);
}

/** 落库（含被剔除句留痕）；表由 0014 加法迁移创建，旧代码忽略。 */
export function saveExplanation(
  sqlite: Database,
  eventKey: string,
  eligibility: Eligibility,
  result: GenerateResult,
): void {
  sqlite.query(
    `INSERT OR REPLACE INTO event_explanations
     (event_key, material_hash, state, explanation_json, rejected_json, log_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    eventKey, result.log.materialHash, eligibility.state,
    result.explanation ? JSON.stringify(result.explanation) : null,
    JSON.stringify(result.rejected), JSON.stringify(result.log), result.log.at,
  );
}

/**
 * 落库失败不阻塞下发：解释仍带完整逐句依据返回，失败原因记入
 * 返回值与日志字段，杜绝无法审计的线上内容被静默当作已留痕。
 */
export function persistExplanation(
  sqlite: Database,
  eventKey: string,
  eligibility: Eligibility,
  result: GenerateResult,
): { persisted: boolean; error?: string } {
  try {
    saveExplanation(sqlite, eventKey, eligibility, result);
    return { persisted: true };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    result.log.rejectionReasons = [...result.log.rejectionReasons, `持久化失败：${error}`];
    return { persisted: false, error };
  }
}
