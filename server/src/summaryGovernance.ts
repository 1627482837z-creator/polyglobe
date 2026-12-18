/**
 * 阶段1.3第三批 摘要治理（纯函数，可单测）：
 * 拦截标题回声摘要、核对摘要标题/来源。只决定摘要是否合格，
 * 不改变全文判定标准、不调整标题匹配阈值（冻结项）。
 * 背景：审计实证 49/49 条 summary = 标题 + 媒体名（+Google News
 * 样板尾巴），无信息增量，却被记 SUCCESS_SUMMARY，虚高摘要成功率。
 */

export type SummaryKind = "rss-description" | "rss-content" | "rss-body";

export type SummaryQualification =
  | { qualified: true; reason: "ok" }
  | {
      qualified: false;
      reason:
        | "empty"
        | "too-short"
        | "title-echo"
        | "title-mismatch"
        | "source-mismatch"
        | "live-promo";
    };

/** 归一化：小写、去标点/空白，只留字母数字与 CJK，便于回声比对。 */
export function normalizeSummaryText(s: string | null | undefined): string {
  return (s ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Google News description 样板尾巴（中英），不构成信息增量。 */
const BOILERPLATE = [
  "在google新闻上查看更多头条新闻和观点",
  "在google新闻上查看完整报道",
  "seemoreheadlinesandperspectivesongooglenews",
  "viewfullcoverageongooglenews",
  "seemoreongooglenews",
  "googlenews",
];

function stripBoilerplateAndSource(
  normalized: string,
  source: string | null | undefined,
): string {
  let out = normalized;
  for (const b of BOILERPLATE) out = out.split(b).join("");
  const src = normalizeSummaryText(source);
  if (src) out = out.split(src).join("");
  return out;
}

/**
 * 标题回声判定：归一化后摘要等于标题，或以标题开头且剩余部分
 * 去掉媒体名/Google News 样板后无实质信息（<12 字），或摘要被
 * 标题包含。标题后跟真实增量内容（剩余 >=12 字）不算回声。
 */
export function isTitleEchoSummary(
  summary: string | null | undefined,
  title: string | null | undefined,
  source?: string | null,
): boolean {
  const s = normalizeSummaryText(summary);
  const t = normalizeSummaryText(title);
  if (!s || !t) return false;
  if (s === t) return true;
  if (t.includes(s)) return true;
  // 摘要可能以媒体名开头：先剥媒体名/样板再比对
  const stripped = stripBoilerplateAndSource(s, source);
  if (stripped === t) return true;
  const remainderOf = (base: string) =>
    base.startsWith(t) ? base.slice(t.length) : null;
  for (const base of [stripped, s]) {
    const r = remainderOf(base);
    if (r === null) continue;
    if (stripBoilerplateAndSource(r, source).length < 12) return true;
    // 各语言 Google News 样板尾巴（Google Berita/Noticias/뉴스/Новости…）
    if (r.includes("google")) return true;
    // 相关报道列表形态：标题 + 媒体名 + 其他标题…，剩余部分无新增
    // 句末标点（真实摘要增量通常成句），或媒体名在剩余中重复出现
    const src = normalizeSummaryText(source);
    if (src && r.startsWith(src)) {
      const rest = r.slice(src.length);
      if (rest.includes(src)) return true;
      const punct = (x: string) =>
        (x.match(/[.!?。！？](?=\s|$)/g) ?? []).length;
      if (rest.length > 0 && punct(summary ?? "") <= punct(title ?? "")) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 直播宣传语摘要（2026-12-18 压测报告：ABC News LIVE 页摘要为
 * “24/7 coverage of breaking news and live events”）。这类样板不含
 * 本条新闻信息，不算摘要。只拦明确宣传句式，不误伤含 live 的真摘要。
 */
const LIVE_PROMO_RE =
  /(24\/7\s+(coverage|live|news)|coverage of breaking news|watch\s+(live|the latest)|streaming live|live coverage (of|from)|全天候(报道|直播)|24小时(滚动)?(报道|直播))/i;
export function isLivePromoSummary(
  summary: string | null | undefined,
): boolean {
  const text = (summary ?? "").trim();
  return text.length > 0 && text.length <= 160 && LIVE_PROMO_RE.test(text);
}

/** 标题一致性（摘要核对用）：归一化相等/包含，或 bigram Dice>=0.45
 * （与既有 titlesMatch 同阈值，本批不调整冻结阈值）。 */
export function summaryTitlesConsistent(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const x = normalizeSummaryText(a);
  const y = normalizeSummaryText(b);
  if (!x || !y) return true; // 一方缺失不据此否决，靠回声/来源核对
  if (x === y || x.includes(y) || y.includes(x)) return true;
  const grams = (s: string) => {
    const set = new Set<string>();
    for (let i = 0; i + 1 < s.length; i++) set.add(s.slice(i, i + 2));
    return set;
  };
  const gx = grams(x);
  const gy = grams(y);
  if (!gx.size || !gy.size) return false;
  let hit = 0;
  for (const g of gx) if (gy.has(g)) hit++;
  return (2 * hit) / (gx.size + gy.size) >= 0.45;
}

/** 来源一致性：归一化相等/互相包含（如 BBC / BBC News）；一方缺失不否决。 */
export function summarySourcesConsistent(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const x = normalizeSummaryText(a);
  const y = normalizeSummaryText(b);
  if (!x || !y) return true;
  return x === y || x.includes(y) || y.includes(x);
}

/**
 * 摘要合格性核对（入库与返回双重核对共用）：
 * 非空、足够长、非标题回声，且库中标题/来源与期望标题/来源一致，
 * 防 URL 复用/补链错位返回他文摘要。
 */
export function qualifySummary(input: {
  paragraphs: string[];
  storedTitle?: string | null;
  storedSource?: string | null;
  expectedTitle?: string | null;
  expectedSource?: string | null;
}): SummaryQualification {
  const text = input.paragraphs.join(" ").trim();
  if (!text) return { qualified: false, reason: "empty" };
  if (text.length < 30) return { qualified: false, reason: "too-short" };
  if (isLivePromoSummary(text)) return { qualified: false, reason: "live-promo" };
  const titleForEcho = input.expectedTitle || input.storedTitle;
  const sourceForEcho = input.expectedSource || input.storedSource;
  if (isTitleEchoSummary(text, titleForEcho, sourceForEcho)) {
    return { qualified: false, reason: "title-echo" };
  }
  if (
    input.expectedTitle &&
    input.storedTitle &&
    !summaryTitlesConsistent(input.expectedTitle, input.storedTitle)
  ) {
    return { qualified: false, reason: "title-mismatch" };
  }
  if (
    input.expectedSource &&
    input.storedSource &&
    !summarySourcesConsistent(input.expectedSource, input.storedSource)
  ) {
    return { qualified: false, reason: "source-mismatch" };
  }
  return { qualified: true, reason: "ok" };
}
