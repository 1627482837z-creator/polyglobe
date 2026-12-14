/**
 * 阶段2.1a 材料组装与资格判定（纯函数，无 LLM）。
 *
 * 红线（PLAN-2.1）：只用已验证正文/多源标题（+合格摘要）；
 * 资格 = 至少 1 篇 verified-full 且独立来源 ≥2；单独立来源不生成
 * （单条 verified-full 例外路径标注 single-source，whyItMatters
 * 固定文案）；低覆盖接受，显示信息不足，不降门槛。
 * 开关 EXPLAIN_ENABLED 默认关：关时服务端不下发解释字段，
 * 全站与阶段1一致。2.1b 生成/校验门未授权，本模块不调用 LLM。
 *
 * 独立来源计数（缺口4）：eventSources ≠ 独立来源数。
 * - 同媒体集团别名域名（1.5 登记）合并计 1
 * - 同通讯社转载合并计 1：署名通讯社 / 严格标题相同跨媒体 /
 *   标题 Jaccard ≥0.8 高度雷同（无法确定是否同源按不独立，保守）
 * - 标题相似不等于事实印证：仅标题材料只能支撑事件层级表述
 *
 * 材料快照（执行风险）：摘录来自组装时刻的材料文本快照
 * （标题/合格摘要原文），capturedAt 留痕；逐字子串校验在 2.1b
 * 对快照做，不事后重抓网页破坏审计链。
 *
 * 冲突结构化预标记（执行风险）：生成前对数字+单位、发布时间
 * 做跨材料比较，冲突事实点预标记，2.1b 不得合并为确定结论。
 * 责任归属无结构化信号时不臆测，留人工抽检。
 */
import { canonicalOutletDomain, hostOf } from "./domainAliases";
import { strictTitleKey, titleTokens } from "./events";
import type { NewsItem } from "./schema";

export const EXPLAIN_HOT_LIMIT = 8;
export const EXPLAIN_GLOBAL_LIMIT = 5;
/** 标题高度雷同阈值：≥此值按疑似同源转载合并（保守，误合并优于误独立） */
export const WIRE_SIMILARITY_THRESHOLD = 0.8;

export function explainEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.EXPLAIN_ENABLED === "1" || env.EXPLAIN_ENABLED === "true";
}

export type ExplainMaterial = {
  basisId: string;
  publisher: string;
  sourceUrl: string;
  /** 材料快照文本：标题（+合格摘要），摘录必须为其逐字子串 */
  snapshotText: string;
  kind: "full" | "summary" | "title";
  publishedAt: string | null;
  publishedAtKind?: NewsItem["publishedAtKind"];
  capturedAt: string;
};

export type ConflictMark = {
  field: "number" | "publishedAt";
  detail: string;
  basisIds: string[];
};

export type Eligibility = {
  state: "eligible" | "insufficient" | "single-source";
  reason: string;
  verifiedFullCount: number;
  independentSources: number;
  materials: ExplainMaterial[];
  conflicts: ConflictMark[];
};

const WIRE_NAMES = [
  "associated press", "reuters", "agence france-presse", "afp",
  "新华社", "美联社", "路透社", "法新社", "塔斯社", "共同社", "韩联社",
];

function isWireSource(source: string): boolean {
  const s = source.trim().toLowerCase();
  return WIRE_NAMES.some((w) => s.includes(w)) || s === "ap";
}

/** 独立来源键：别名域名正名优先，其次媒体名归一。 */
function outletKey(item: NewsItem): string {
  const domain = canonicalOutletDomain(item.linkDomain ?? item.sourceDomain ?? hostOf(item.canonicalUrl ?? item.originalUrl));
  return domain ? `domain:${domain}` : `name:${item.source.trim().toLowerCase()}`;
}

function titleJaccard(a: string, b: string): number {
  const A = titleTokens(a);
  const B = titleTokens(b);
  if (A.size === 0 || B.size === 0) return 0;
  const shared = [...A].filter((x) => B.has(x)).length;
  return shared / (A.size + B.size - shared);
}

/**
 * 独立来源计数：并查集合并同机构/同通讯社转载/高度雷同标题，
 * 返回独立组数与每组代表。无法确定是否同源按不独立（保守合并）。
 */
export function countIndependentSources(items: NewsItem[]): number {
  const parent = items.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i];
      const b = items[j];
      if (outletKey(a) === outletKey(b)) union(i, j);
      else if (isWireSource(a.source) || isWireSource(b.source)) {
        // 通讯社稿被转载：与高度雷同标题合并；通讯社之间不自动合并
        if (!(isWireSource(a.source) && isWireSource(b.source)) &&
            titleJaccard(a.title, b.title) >= 0.45) union(i, j);
      } else if (strictTitleKey(a.title) === strictTitleKey(b.title) && strictTitleKey(a.title).length >= 8) {
        union(i, j); // 跨媒体严格标题相同：疑似同源转载
      } else if (titleJaccard(a.title, b.title) >= WIRE_SIMILARITY_THRESHOLD) {
        union(i, j); // 高度雷同：无法确定是否同源，按不独立
      }
    }
  }
  return new Set(items.map((_, i) => find(i))).size;
}

/** 材料组装：只收 verified-full / 合格摘要 / 标题，快照留痕。 */
export function assembleMaterials(items: NewsItem[], now = new Date()): ExplainMaterial[] {
  return items.map((item, i) => {
    const kind: ExplainMaterial["kind"] =
      item.readerState === "verified-full" ? "full"
      : item.readerState === "summary-only" && item.summary ? "summary"
      : "title";
    const snapshotText = kind === "summary" ? `${item.title}\n${item.summary}` : item.title;
    return {
      basisId: `m${i + 1}`,
      publisher: item.source,
      sourceUrl: item.canonicalUrl ?? item.originalUrl ?? item.url,
      snapshotText,
      kind,
      publishedAt: item.publishedAt,
      publishedAtKind: item.publishedAtKind,
      capturedAt: now.toISOString(),
    };
  });
}

const NUMBER_RE = /(\d[\d,]*(?:\.\d+)?)\s*(%|人|亿美元|万美元|亿元|万元|美元|元|公里|米|吨|例|名|岁|天|小时|分钟)?/g;

/** 冲突结构化预标记：同单位数字跨材料不一致、发布时间差 >24h。 */
export function markConflicts(materials: ExplainMaterial[]): ConflictMark[] {
  const marks: ConflictMark[] = [];
  const byUnit = new Map<string, Map<string, string[]>>();
  for (const m of materials) {
    for (const match of m.snapshotText.matchAll(NUMBER_RE)) {
      const unit = match[2] ?? "";
      if (!unit) continue; // 无单位数字上下文不明，不做结构化比较
      const value = match[1].replace(/,/g, "");
      const perValue = byUnit.get(unit) ?? new Map<string, string[]>();
      const ids = perValue.get(value) ?? [];
      if (!ids.includes(m.basisId)) ids.push(m.basisId);
      perValue.set(value, ids);
      byUnit.set(unit, perValue);
    }
  }
  for (const [unit, perValue] of byUnit) {
    if (perValue.size > 1) {
      marks.push({
        field: "number",
        detail: `单位「${unit}」数字不一致：${[...perValue.entries()].map(([v, ids]) => `${v}(${ids.join(",")})`).join(" vs ")}`,
        basisIds: [...perValue.values()].flat(),
      });
    }
  }
  const times = materials.filter((m) => m.publishedAt && m.publishedAtKind === "exact");
  for (let i = 0; i < times.length; i++) {
    for (let j = i + 1; j < times.length; j++) {
      const dt = Math.abs(Date.parse(times[i].publishedAt!) - Date.parse(times[j].publishedAt!));
      if (dt > 24 * 3600_000) {
        marks.push({
          field: "publishedAt",
          detail: `发布时间差超过24小时：${times[i].basisId} ${times[i].publishedAt} vs ${times[j].basisId} ${times[j].publishedAt}`,
          basisIds: [times[i].basisId, times[j].basisId],
        });
      }
    }
  }
  return marks;
}

/** 资格判定：至少1篇verified-full且独立来源≥2；单条全文例外标注。 */
export function judgeEligibility(items: NewsItem[], now = new Date()): Eligibility {
  const materials = assembleMaterials(items, now);
  const verifiedFullCount = items.filter((i) => i.readerState === "verified-full").length;
  const independentSources = items.length ? countIndependentSources(items) : 0;
  const conflicts = markConflicts(materials);
  const base = { verifiedFullCount, independentSources, materials, conflicts };
  if (verifiedFullCount === 0) {
    return { ...base, state: "insufficient", reason: "无已验证全文，材料不足" };
  }
  if (independentSources >= 2) {
    return { ...base, state: "eligible", reason: "已验证全文≥1且独立来源≥2" };
  }
  if (items.length === 1) {
    return { ...base, state: "single-source", reason: "单条已验证全文，单一来源标注，whyItMatters固定文案" };
  }
  return { ...base, state: "insufficient", reason: "独立来源不足2（转载合并后），不生成" };
}

export type FocusEvent = {
  eventId: string | null;
  items: NewsItem[];
  from: "hot" | "global";
};

/**
 * 重点事件选取：热点前8 + 全球前5，先按 eventId 去重再算集合，
 * 去重后 ≤13。无 eventId 单条以 URL 为键去重。
 */
export function selectFocusEvents(hotItems: NewsItem[], globalItems: NewsItem[]): FocusEvent[] {
  const seen = new Set<string>();
  const out: FocusEvent[] = [];
  const take = (items: NewsItem[], limit: number, from: FocusEvent["from"]) => {
    let taken = 0;
    for (const item of items) {
      if (taken >= limit) break;
      const key = item.eventId ?? `url:${item.canonicalUrl ?? item.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      taken++;
      out.push({ eventId: item.eventId ?? null, items: [item], from });
    }
  };
  take(hotItems, EXPLAIN_HOT_LIMIT, "hot");
  take(globalItems, EXPLAIN_GLOBAL_LIMIT, "global");
  return out;
}

/**
 * 中文实体候选保守识别（2.1b 专名校验门预备，风险拦截器非真实性证明）：
 * 以机构/地名后缀结尾、且未在材料文本出现的中文词组 = 新增实体候选。
 * 误杀接受并报告剔除率，不为降低剔除率放宽（放宽需单独授权）。
 */
const CN_ENTITY_SUFFIX = /(?:市|省|县|区|国|公司|集团|大学|学院|医院|部|局|委|厅|银行|法院|政府|协会|中心)$/;
export function chineseEntityCandidates(sentence: string, materialText: string): string[] {
  const out: string[] = [];
  for (const run of sentence.match(/[一-鿿]{2,12}/g) ?? []) {
    for (let len = Math.min(run.length, 8); len >= 3; len--) {
      for (let i = 0; i + len <= run.length; i++) {
        const cand = run.slice(i, i + len);
        if (CN_ENTITY_SUFFIX.test(cand) && !materialText.includes(cand) && !out.includes(cand)) {
          out.push(cand);
        }
      }
    }
  }
  // 只留最长候选，避免子串重复计数虚增剔除率
  return out.filter((c) => !out.some((o) => o !== c && o.includes(c)));
}
