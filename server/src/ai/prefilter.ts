/**
 * 规则预筛（B2）：PASS / BLOCK / UNKNOWN 三值，纯规则、零模型调用。
 *   - BLOCK：广告/占位/引流/无实质标题/同题重复 → 不送模型；
 *   - PASS：标题与材料完整、明确候选 → 优先送模型；
 *   - UNKNOWN：短标题/材料少，不丢弃，排在 PASS 之后送模型由模型判定（keep）。
 * 判断口径是「是否全球公共新闻候选」，不是 AI 行业口径。
 */

export type PrefilterLabel = "PASS" | "BLOCK" | "UNKNOWN";
export type PrefilterVerdict = { label: PrefilterLabel; reason: string };

export type PrefilterInput = {
  key: string;
  title: string;
  summary?: string | null;
  url?: string;
  source?: string;
};

export const PREFILTER_VERSION = "pf1";

const BLOCK_PATTERNS: [RegExp, string][] = [
  [/^(广告|推广|sponsored|advertisement|promo)\b/i, "广告标记"],
  [/点击(查看|观看|领取|下载)|扫码(关注|下载)|加微信|领红包|优惠券|限时特惠|立即购买|下单立减/, "引流/促销"],
  [/^(subscribe|sign up|download the app)\b/i, "订阅/下载引导"],
  [/^\s*(home|menu|login|sign in|more)\s*$/i, "导航占位"],
];

const HAS_CONTENT_RE = /[\p{L}\p{N}]/u;

function normTitleKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .trim();
}

/** 单条规则预筛（不看其他条目）。 */
export function prefilterOne(input: PrefilterInput): PrefilterVerdict {
  const title = (input.title ?? "").trim();
  if (title.length < 4) return { label: "BLOCK", reason: "标题为空或过短" };
  if (!HAS_CONTENT_RE.test(title)) return { label: "BLOCK", reason: "标题无实质内容" };
  for (const [re, reason] of BLOCK_PATTERNS) {
    if (re.test(title)) return { label: "BLOCK", reason };
  }
  if (title.length > 300) return { label: "UNKNOWN", reason: "标题超长待模型判定" };
  const summaryLen = (input.summary ?? "").trim().length;
  if (title.length >= 16 || (title.length >= 12 && summaryLen >= 20)) {
    return { label: "PASS", reason: "标题与材料完整" };
  }
  return { label: "UNKNOWN", reason: "信息较少待模型判定" };
}

/**
 * 批量预筛：先逐条判定，再做全快照「归一标题完全相同」去重（保留首条，其余 BLOCK）。
 * 返回 Map<key, verdict>。
 */
export function prefilterBatch(items: PrefilterInput[]): Map<string, PrefilterVerdict> {
  const out = new Map<string, PrefilterVerdict>();
  const seenTitles = new Set<string>();
  for (const it of items) {
    const v = prefilterOne(it);
    if (v.label === "BLOCK") {
      out.set(it.key, v);
      continue;
    }
    const tk = normTitleKey(it.title);
    if (tk.length >= 8) {
      if (seenTitles.has(tk)) {
        out.set(it.key, { label: "BLOCK", reason: "同题重复（保留首条）" });
        continue;
      }
      seenTitles.add(tk);
    }
    out.set(it.key, v);
  }
  return out;
}