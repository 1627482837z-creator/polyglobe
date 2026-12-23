/**
 * 站内阅读：服务端按需抓取单篇原文正文（2026-12-10 加，2026-12-10 彻底改造）。
 *
 * 架构（多级降级，见 README“站内阅读”一节）：
 * 1. URL 解析（resolveUrl.ts）：Google News 中转链接先经签名解析
 *    （googleNews.ts）换真实 URL 再抓正文，解析失败才标记失败；
 *    其余 URL 手动跟随重定向、校验 canonical、校验页面标题与期望标题匹配。
 * 2. 正文提取：优先 @mozilla/readability + linkedom（轻量 DOM，无 jsdom/
 *    无头浏览器）；Readability 失败或正文太短时，退回原有正则提取器；
 *    两者都失败才报失败，绝不编造正文。
 * 3. 图片：从 Readability 内容里取图（过滤 logo/广告），相对地址转绝对；
 *    正文图片在国内也可能打不开，前端加载失败时隐藏，不阻塞阅读。
 * 4. 缓存：内存缓存 1 小时（100 条）+ url_resolutions 表持久化解析记录
 *    （规范地址、来源、状态、失败码），重启不丢解析状态。
 *
 * 无头浏览器：默认不引入（见部署成本评估）。页面被判定为 js-required 时
 * 返回该失败码，前端明示，不静默降级成错误内容。
 */
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import { publisherBody } from "./publisherBody";
import { hostOf as publisherHost } from "./domainAliases";
import { db } from "./db";
import { decodeEntities } from "./decodeEntities";
import { htmlToTextParagraphs, normalizeHtmlText } from "./htmlNormalize";
import { normalizeUrl } from "./rss";
import { cleanReaderParagraphs, stripPublisherTextTail, stripTailBoilerplate } from "./readerText";
import {
  resolveArticleUrl,
  extractPageTitle,
  titleMatchScore,
  titlesMatch,
  titlesRenamedSameStory,
  validateArticleUrl,
  UrlResolveError,
  type UrlFailureCode,
  type UrlResolution,
} from "./resolveUrl";
import { feedBodies, urlResolutions } from "./schema";
import { qualifySummary, type SummaryKind } from "./summaryGovernance";
import { eq, inArray } from "drizzle-orm";
import {
  canRecheckQueuedBlock,
  classifyArticleFailure,
  domainCircuitOpen,
  FAILURE_CATEGORY_LABELS,
  getFreshVerdict,
  recordVerdict,
  updateVerdictSummary,
  type ArticleFailureCategory,
  type VerdictOrigin,
  type VerdictTrace,
} from "./articleVerdicts";

/** 解析器版本：提取规则变更时递增，正文内存缓存与译文缓存键含版本，
 * 旧污染正文/译文缓存随版本升级自动失效重解析（硬性要求2）。 */
export const ARTICLE_PARSER_VERSION = 5; // v5: Kompas/ReliefWeb 容器（2026-12-19 全频道抓取审计）

export type ArticleContentStatus =
  | "SUCCESS_FULL" | "SUCCESS_SUMMARY" | "TIMEOUT" | "PAYWALL"
  | "BOT_BLOCKED" | "JS_REQUIRED" | "HTTP_ERROR" | "EMPTY_BODY"
  | "PARSE_FAILED" | "SOURCE_UNAVAILABLE";

export type ArticleResult = {
  parserVersion: number;
  contentStatus: ArticleContentStatus;
  extraction?: { strategy: string; pollutionRate: number };
  /** SUCCESS_SUMMARY 包含媒体 RSS 正文和摘要，都不计入已验证网页全文。 */
  summaryOnly?: boolean;
  /** 摘要来源类型（第三批）：SUCCESS_SUMMARY 时返回，永不计全文 */
  summaryKind?: SummaryKind;
  /** 摘要降级时全文失败的真实原因 */
  fullTextFailure?: string;
  url: string;
  finalUrl: string;
  canonicalUrl?: string;
  /** 原始 Google News 中转链接（经签名解析进入时才有） */
  googleNewsUrl?: string;
  sourceDomain?: string;
  urlResolveStatus?: "resolved" | "failed";
  title: string;
  paragraphs: string[];
  images: { src: string; alt: string }[];
  publishedAt?: string;
  source?: string;
  fetchedAt: string;
  /** V2：原文页超 6MB 被截断读取，正文为已读部分提取（已过质量校验） */
  truncated?: boolean;
  /** 获取策略留痕：逐级尝试记录（primary/alternate:<域名>/summary/
   *  negative-cache/circuit-open/cache），只记录真实路径，不改判定。
   *  缓存/熔断命中只记命中本身，原始路径保留在判定表不被覆盖。 */
  fetchAttempts?: string[];
  /** P0.2-2 真正发起底层抓取的一方（singleflight 后加入者不覆盖） */
  fetchOrigin?: VerdictOrigin;
};

// Only the worker receives the independent page evidence. Never serialize HTML.
export const verificationPages = new WeakMap<ArticleResult, { html: string; landing: string }>();

/**
 * 对外状态码按失败分类诚实映射（2026-12-18 稳定性批）：抓取失败不再
 * 一律 502 冒充网关故障。502 只留给原文站 5xx/网络/解析类真上游问题；
 * 超时 504、限流 429、拒绝 403、付费 402、不存在 404、无正文/标题
 * 不符/需 JS 422、链接无效 400。非 502 的显式状态（如 409/422）不变。
 */
export function articleErrorStatus(status: number, code?: UrlFailureCode): number {
  if (status !== 502) return status;
  switch (code) {
    case "timeout": return 504;
    case "rate-limited": return 429;
    case "blocked": return 403;
    case "paywall": return 402;
    case "not-found": return 404;
    case "invalid-url": return 400;
    case "no-content":
    case "title-mismatch":
    case "js-required": return 422;
    default: return 502;
  }
}

export class ArticleError extends Error {
  status: number;
  code?: UrlFailureCode;
  /** 错误类别（403/404/超时/5xx 分级，见 articleVerdicts.ts） */
  category?: ArticleFailureCategory;
  httpStatus?: number;
  /** 命中负缓存：有效期内未再请求原文站 */
  cachedFailure?: boolean;
  verdictExpiresAt?: string;
  /** P0.2-1 失败路径留痕：本次请求真实走过的获取路径 */
  fetchAttempts?: string[];
  /** P0.2-2 真正发起底层抓取的一方 */
  fetchOrigin?: VerdictOrigin;
  constructor(
    status: number,
    message: string,
    code?: UrlFailureCode,
    extra?: {
      httpStatus?: number;
      cachedFailure?: boolean;
      verdictExpiresAt?: string;
      fetchAttempts?: string[];
      fetchOrigin?: VerdictOrigin;
    },
  ) {
    super(message);
    this.status = articleErrorStatus(status, code);
    this.code = code;
    this.httpStatus = extra?.httpStatus;
    this.category = classifyArticleFailure(code, extra?.httpStatus);
    this.cachedFailure = extra?.cachedFailure;
    this.verdictExpiresAt = extra?.verdictExpiresAt;
    this.fetchAttempts = extra?.fetchAttempts;
    this.fetchOrigin = extra?.fetchOrigin;
  }
}

const CACHE_TTL_MS = 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 100;
const PAYWALL_HINT_RE =
  /(付费墙|订阅后继续阅读|subscribe to (read|continue)|paywall|this article is for subscribers|sign in to (read|continue))/i;

/** 失败码中文说明（前端直接展示）。 */
export const FAILURE_LABELS: Record<UrlFailureCode, string> = {
  "google-news": "Google News 中转链接",
  "invalid-url": "链接无效",
  "http-error": "原文站返回错误",
  timeout: "抓取超时",
  blocked: "原文站拒绝访问",
  "rate-limited": "原文站限流",
  "not-found": "原文不存在",
  "server-error": "原文站服务器错误",
  network: "网络错误",
  "title-mismatch": "标题不一致",
  "no-content": "未提取到正文",
  "js-required": "页面依赖 JavaScript",
  paywall: "疑似付费墙",
};

/** 简单内存缓存：按归一化 URL，1 小时。 */
const cache = new Map<string, { data: ArticleResult; expires: number }>();

function getCached(key: string): ArticleResult | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expires) {
    cache.delete(key);
    return null;
  }
  return hit.data;
}

function setCached(key: string, data: ArticleResult): void {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(key, { data, expires: Date.now() + CACHE_TTL_MS });
}

async function recordResolution(
  key: string,
  canonicalUrl: string | undefined,
  source: string | undefined,
  status: string,
  failureCode?: string,
): Promise<void> {
  try {
    await db
      .insert(urlResolutions)
      .values({
        urlKey: key,
        canonicalUrl: canonicalUrl ?? null,
        source: source ?? null,
        status,
        failureCode: failureCode ?? null,
        resolvedAt: Date.now(),
      })
      .onConflictDoUpdate({
        target: urlResolutions.urlKey,
        set: {
          canonicalUrl: canonicalUrl ?? null,
          source: source ?? null,
          status,
          failureCode: failureCode ?? null,
          resolvedAt: Date.now(),
        },
      });
  } catch (err) {
    console.warn("[article] 解析记录写入失败（不阻塞阅读）:", (err as Error).message);
  }
}

function stripTags(s: string): string {
  // 统一规范化（htmlNormalize）：Parser 解析而非正则粗删，
  // 实体编码标记也不会在解码后还原成字面标签。
  return normalizeHtmlText(s);
}

const JUNK_RE =
  /^(订阅|注册|登录|关注我们|分享到|版权所有|免责声明|相关推荐|推荐阅读|点击查看|广告)/;

/** 样板文字（页眉/页脚/来源行/标题复读）：正文比较前必须先去掉，
 * 否则 Readability 只剩 150 字页脚也能“赢”过真正的短正文
 *（2026-12-10 央视普京文实测：3 句正文约 170 字，正则阈值 200 未达，
 *  Readability 的标题+来源+热线+备案号 150 字反而胜出）。 */
function isBoilerplate(t: string, title = "", preserveShort = false): boolean {
  if (t.length < (preserveShort ? 4 : 20)) return true;
  if (JUNK_RE.test(t)) return true;
  if (/版权所有|京ICP备|备案号|©|Copyright/i.test(t)) return true;
  if (/^来源：/.test(t)) return true;
  if (/^正在阅读：/.test(t)) return true;
  // BBC 等站的图注/视频样板（2026-12-11 实测混入正文）
  if (/^(Image source|Image caption|Media caption|To play this video)\b/i.test(t)) return true;
  // 订阅推荐标题列表（2026-12-13 NBC 实测）：整段是
  // “FOR SUBSCRIBERS + 推荐标题”连排，重复词触发翻译质量门，
  // 整篇被拦回原文。标记出现 ≥2 次即样板；正文里偶然提一次
  // subscribers 不误杀。
  if ((t.match(/\bFOR SUBSCRIBERS\b/gi) ?? []).length >= 2) return true;
  // 分享/订阅页脚样板（NBC 实测：“See your feed › Share Add
  // NBC News to Google …”）。强标记单独出现即样板，正文叙述
  // 里不会出现这类操作文案。
  if (/\bSee your feed\b/i.test(t)) return true;
  if (/\bAdd [\w ]{1,40} to Google\b/.test(t)) return true;
  if (/^(Recommended|More from|Related stories|Most popular|Read more)\b/i.test(t))
    return true;
  if (title && t === title) return true;
  return false;
}

/** 页脚样板标记嵌在正文段尾时截断标记之后（标记前正文保留）。 */
const FOOTER_CUT_RE = /\bSee your feed\b|\bAdd [\w ]{1,40} to Google\b/;

/**
 * JS/CSS 代码段判定（2026-12-11 乱码杂质修复）：央视播放器脚本、
 * 中新网畅言评论脚本、人民网 CSS 被当正文段落。必须多特征组合
 * 判断，单个关键词不误杀——科技文章正文里讨论 window/document
 * 是正常内容，只有同时出现多个代码形态才判杂质。
 */
const CODE_FEATURES: RegExp[] = [
  /\b(var|let|const)\s+[\w$]+\s*=/, // 变量声明赋值
  /\bfunction\s*[\w$]*\s*\([^)]*\)\s*\{/, // 函数定义
  /\b(window|document)\.[\w$]+/, // window./document. 访问
  /\bplayerParas\b|\bchangyan\b|\b_config\s*=/, // 已知播放器/评论脚本标记
  /[.#][a-zA-Z][\w-]*[^{}]*\{[^}]*:[^}]*\}/, // CSS 规则 .类名{属性:值}
  /[\w$]+\s*:\s*["'][^"']*["']\s*[,}]/, // JS 对象字面量键值
  /=>\s*\{|\baddEventListener\s*\(|\bquerySelector(All)?\s*\(/,
  /;\s*(var|let|const|if|for|return|window|document)\b/, // 分号后接代码语句
];

export function isCodeJunk(full: string): boolean {
  // V2：只测前 8000 字。截断/超大页面会产生 MB 级"段落"（未闭合
  // 注释/脚本块），CSS 规则正则对其二次回溯可挂住 CPU 数十秒；
  // 代码特征必然出现在段落开头，输出段落本就截断到 2000 字。
  const t = full.length > 8000 ? full.slice(0, 8000) : full;
  // 多条 CSS 规则连排就是样式表残留，不是正文讨论 CSS
  const cssRules = t.match(/[.#][a-zA-Z][\w-]*[^{}]*\{[^}]*:[^}]*\}/g);
  if (cssRules && cssRules.length >= 2) return true;
  let score = 0;
  for (const re of CODE_FEATURES) {
    if (re.test(t)) score++;
    if (score >= 2) return true;
  }
  // 强标记单独出现也算：正文里不会出现播放器参数对象名
  if (/\bplayerParas\b|window\.changyan/.test(t)) return true;
  return false;
}

/** 出现即截断其后全部内容（编辑署名/评论区/脚本配置之后都不是正文）。 */
const TRUNCATE_RE = /【编辑[:：]|发表评论|\bvar\s+_config\s*=/;

/**
 * 段落统一清洗出口（正则路径与 Readability 路径共用）：
 * 实体解码 → 样板/代码杂质过滤 → 截断标记处理 → 去重。
 * Readability 旧版不走 decodeEntities、不滤代码段，是杂质入口之一。
 */
const RELATED_HEADING_RE =
  /^(相关阅读|相关新闻|推荐阅读|热门推荐|猜你喜欢|延伸阅读|related (stories|articles|news)|recommended( for you)?|most popular|more from .+|read next|関連記事|関連ニュース|あわせて読みたい|おすすめ記事|관련 기사|관련 뉴스)\s*[:：]?$/i;

export function cleanTextParagraphs(
  raw: string[],
  title = "",
  opts?: { preserveShort?: boolean },
): string[] {
  const out: string[] = [];
  // 先统一规范化：JSON-LD articleBody / DOM textContent 里可能带
  // 原始或实体编码 HTML，一段展开为多段后再走样板/代码过滤。
  for (const p of raw.flatMap((x) => htmlToTextParagraphs(x))) {
    let t = decodeEntities(p).replace(/\s+/g, " ").trim();
    // 分享页脚标记嵌在段尾：截掉标记及其后，段首正文保留；
    // 整段就是页脚时截后不足 20 字，下面的样板过滤会丢弃。
    const footerCut = t.search(FOOTER_CUT_RE);
    if (footerCut !== -1) t = t.slice(0, footerCut).trim();
    const cut = t.search(TRUNCATE_RE);
    if (cut !== -1) {
      t = t.slice(0, cut).trim();
      if (t.length >= 20 && !isBoilerplate(t, title, opts?.preserveShort) && !isCodeJunk(t)) {
        if (out[out.length - 1] !== t) out.push(t.slice(0, 2000));
      }
      break; // 截断标记之后全是评论/脚本/署名区，不再收
    }
    // 正文后推荐区标题：已有正文时其后全是推荐列表，截断；
    // 文章开头出现同名小标题则只丢该行不误杀全文。
    if (RELATED_HEADING_RE.test(t)) {
      if (out.length >= 2) break;
      continue;
    }
    if (isBoilerplate(t, title, opts?.preserveShort)) continue;
    if (isCodeJunk(t)) continue;
    if (out[out.length - 1] === t) continue;
    out.push(t.slice(0, 2000));
    if (out.length >= 60) break;
  }
  return stripTailBoilerplate(out);
}

function cleanParagraphs(raw: string[]): string[] {
  return cleanTextParagraphs(raw.map((p) => stripTags(p)));
}

function paragraphsFrom(html: string): string[] {
  const blocks = [...html.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)].map((m) => m[1]);
  return cleanParagraphs(blocks);
}

/** 只认 article/main 可信容器；找不到返回空，禁止退回整页 body（硬性要求3）。 */
function pickRegion(html: string): string {
  return (
    html.match(/<article[^>]*>([\s\S]*?)<\/article>/i)?.[1] ??
    html.match(/<main[^>]*>([\s\S]*?)<\/main>/i)?.[1] ??
    ""
  );
}

/** 污染率：样板/代码/广告推荐标记段落占比（质量检测，阶段1）。 */
export function assessPollution(paragraphs: string[]): number {
  if (paragraphs.length === 0) return 1;
  const bad = paragraphs.filter(
    (t) =>
      isBoilerplate(t, "", true) ||
      isCodeJunk(t) ||
      RELATED_HEADING_RE.test(t) ||
      /(广告|advertisement|sponsored content)/i.test(t.slice(0, 40)),
  ).length;
  return bad / paragraphs.length;
}

// ---- DOM 预清理 + 容器评分（阶段1污染专项） ----
const JUNK_CLASS_RE =
  /(^|[-_ ])(advertisement|advert|ads|ad-container|sponsored|recommend(ed|ation)?s?|related(-news|-stories|-articles)?|trending|popular-posts|sidebar|side-bar|comments?|social-share|share-bar|newsletter|paywall|subscribe|subscription|promo|byline|author-card|author-profile|writer-profile|follow-box|preferred-source|google-preferred|outbrain|taboola|breadcrumb|pagination|tag-list|topic-list)([-_ ]|$)/i;
const TRUSTED_CLASS_RE = /(article[-_ ]?(body|content|text)|story[-_ ]?body|post[-_ ]?content|entry[-_ ]?content)/i;

function suppressBbcRelatedCards(document: ReturnType<typeof parseHTML>["document"], url: string): Set<string> | null {
  let base: URL;
  try { base = new URL(url); } catch { return null; }
  const bbc = /^(?:www\.)?bbc\.(?:com|co\.uk)$/i;
  if (!bbc.test(base.hostname)) return null;
  const labels = new Set<string>();
  // Links often wrap the heading, so counting anchors *inside* each text
  // block misses the recommendation. Only use real link-card markup here.
  for (const card of document.querySelectorAll(
    'article [data-component="links-block"],article [data-component="related-content"],article [data-testid="related-content"]',
  )) {
    const titles: string[] = [];
    for (const link of card.querySelectorAll("a[href]")) {
      try {
        const href = new URL(link.getAttribute("href")!, base);
        if (!bbc.test(href.hostname) || href.pathname === base.pathname ||
            !/\/(?:news\/articles|news\/[\w-]+-\d+|[\w-]+\/articles)\//.test(href.pathname + "/")) continue;
      } catch { continue; }
      const title = (link.querySelector("h2,h3,h4") ?? link).textContent?.replace(/\s+/g, " ").trim();
      if (title && title.length >= 14) titles.push(normalizeBbcLinkLabel(title));
    }
    const standaloneProse = [...card.querySelectorAll("p")].some(p => {
      const text = normalizeBbcLinkLabel(p.textContent ?? "");
      return text && !p.closest("a[href]") && !titles.includes(text);
    });
    if (titles.length && !standaloneProse && !card.querySelector('[data-component="text-block"],blockquote')) {
      for (const title of titles) labels.add(title);
      card.remove();
    }
  }
  return labels;
}

function normalizeBbcLinkLabel(text: string): string {
  return decodeEntities(text).replace(/\s+/g, " ").trim();
}

function cleanPublisherCandidate(paras: string[], url: string, bbcLabels?: Set<string> | null): string[] {
  const retained = bbcLabels?.size
    ? paras.filter((p) => !bbcLabels.has(normalizeBbcLinkLabel(p)))
    : paras;
  return stripPublisherTextTail(retained, url);
}

function precleanDocument(document: any): void {
  for (const el of [...document.querySelectorAll(
    "script,style,noscript,template,iframe,svg,form,button,nav,header,footer,aside,select,textarea,input",
  )]) el.remove();
  // class/id 语义为广告/推荐/侧栏/评论/分享的节点移除；正文容器类名受保护，
  // 不无差别删同名节点（元素自身是 article/main 或带 articleBody 时保留）。
  for (const el of [...document.querySelectorAll("*")].reverse()) {
    const tag = String(el.tagName || "").toLowerCase();
    if (tag === "article" || tag === "main" || tag === "body" || tag === "html") continue;
    if (el.getAttribute?.("itemprop") === "articleBody") continue;
    const ident = `${el.getAttribute?.("class") ?? ""} ${el.getAttribute?.("id") ?? ""}`;
    if (TRUSTED_CLASS_RE.test(ident)) continue;
    if (JUNK_CLASS_RE.test(ident)) el.remove();
  }
}

const SITE_CONTAINER_SELECTORS: [string, string[]][] = [
  ["chinanews.com", [".left_zw", "#cont_1_1_2", ".content", "#detail"]],
  ["cctv.com", ["#text_area", ".text_area", ".cnt_bd", "#content_area", ".content_area", "#detail"]],
  ["xinhuanet.com", ["#detail", ".detail", "#content"]],
  ["people.com.cn", [".rm_txt_con", ".box_con", "#rwb_zw", ".article"]],
  ["bbc.", ["article", "[data-component='text-block']"]],
  ["reuters.com", ["article", "[data-testid='ArticleBody']"]],
  ["cnn.com", ["article", ".article__content", "#article-content"]],
  ["washingtonpost.com", ["article", ".article-body", "#article-body"]],
  ["cbsnews.com", ["article", ".content__body", "main"]],
  ["nbcnews.com", ["article", ".article-body__content", "main"]],
  ["kompas.com", [".read__content"]],
  ["reliefweb.int", [".rw-article__content", ".rw-report__content"]],
];

export function extractDomContainer(
  html: string,
  finalUrl: string,
  title = "",
): { paragraphs: string[]; strategy: string; pollutionRate: number } {
  let document: any;
  try {
    document = parseHTML(html).document;
  } catch {
    return { paragraphs: [], strategy: "dom-none", pollutionRate: 1 };
  }
  const bbcLabels = suppressBbcRelatedCards(document, finalUrl);
  const region = publisherBody(document, publisherHost(finalUrl) ?? "");
  if (region && "main" in region) {
    const blocks: string[] = [];
    let heading = "";
    const selector = region.publisher === "Diario y Radio Universidad Chile" ? "p,h2,h3,h5" : "p,h2,h3";
    for (const el of region.main.querySelectorAll(selector)) {
      if (region.publisher === "Diario y Radio Universidad Chile" &&
          el.matches('p[style="text-align: center;"]') && el.textContent?.trim() === "∗∗" && !el.children.length) {
        heading += "∗∗ ";
        continue;
      }
      if (region.publisher === "SAnews" && el.querySelector("br")) {
        el.querySelectorAll("br").forEach(br=>br.replaceWith("\n"));
        blocks.push(...(el.textContent ?? "").split(/\n\s*\n/));
        continue;
      }
      // Keep a section title with its first paragraph. The gate still compares
      // the reader with every character in the independent, ungrouped DOM.
      if (region.publisher === "Premium Times Nigeria" && el.matches("h3")) {
        heading = (el.textContent ?? "").trim() + " ";
        continue;
      }
      blocks.push(heading + (el.textContent ?? ""));
      heading = "";
    }
    const paragraphs = cleanPublisherCandidate(cleanTextParagraphs(blocks, title, { preserveShort: true }), finalUrl, bbcLabels);
    return { paragraphs, strategy: region.strategy, pollutionRate: assessPollution(paragraphs) };
  }
  precleanDocument(document);
  let host = "";
  try { host = new URL(finalUrl).hostname.toLowerCase(); } catch { /* ignore */ }
  const siteSelectors = SITE_CONTAINER_SELECTORS.find(([h]) => host.includes(h))?.[1] ?? [];
  const selectorGroups: [string, string][] = [
    ...(/(^|\.)apnews\.com$/.test(host) ? [["ap-body", ".RichTextStoryBody"] as [string, string]] : []),
    ...siteSelectors.map((s): [string, string] => [`site:${s}`, s]),
    ["itemprop", "[itemprop='articleBody']"],
    ["article", "article"],
    ["main", "main"],
    ["class", ".article-body,.article__content,.article-content,.story-body,.post-content,.entry-content"],
    ["id", "#detail,#content,#article,#article-body,#article-content"],
  ];
  type Cand = { paragraphs: string[]; strategy: string; score: number; pollutionRate: number };
  const candidates: Cand[] = [];
  const seenEl = new Set<any>();
  for (const [strategy, selector] of selectorGroups) {
    let els: any[] = [];
    try { els = [...document.querySelectorAll(selector)]; } catch { continue; }
    for (const el of els.slice(0, 8)) {
      if (seenEl.has(el)) continue;
      seenEl.add(el);
      const blocks: string[] = [];
      let linkChars = 0;
      let totalChars = 0;
      for (const b of [...el.querySelectorAll("p,h2,h3,h4,blockquote,li")]) {
        // li 内含 p 时只取 p，避免重复
        if (String(b.tagName).toLowerCase() === "li" && b.querySelector?.("p")) continue;
        const text = decodeEntities(String(b.textContent ?? "")).replace(/\s+/g, " ").trim();
        if (!text) continue;
        const linkText = [...(b.querySelectorAll?.("a") ?? [])]
          .map((a: any) => String(a.textContent ?? "").trim()).join("").length;
        linkChars += linkText;
        totalChars += text.length;
        // 链接密度过高的短块是推荐标题列；正文段含正常链接（低密度）保留
        if (text.length < 200 && linkText / Math.max(1, text.length) > 0.65) continue;
        blocks.push(text);
      }
      // 容器本身无块级子元素时（如 div 正文整块）退到其文本按行切
      const rawParas = blocks.length
        ? blocks
        : String(el.textContent ?? "").split(/\n+/).map((x: string) => x.trim()).filter(Boolean);
      const paragraphs = cleanPublisherCandidate(cleanTextParagraphs(rawParas, title, { preserveShort: true }), finalUrl, bbcLabels);
      const chars = paragraphs.join("").length;
      if (chars < 60) continue;
      const linkDensity = totalChars ? linkChars / totalChars : 0;
      if (linkDensity > 0.6) continue;
      const pollutionRate = assessPollution(paragraphs);
      // AP wraps the photo gallery and story in the same article.
      if (strategy === "ap-body" && pollutionRate === 0 && paragraphs.length >= 2) {
        return { paragraphs, strategy: "dom-ap-body", pollutionRate };
      }
      const titleBonus = title && paragraphs.join("").includes(title.slice(0, 12)) ? 50 : 0;
      const score = chars * (1 - linkDensity) * (1 - pollutionRate) + paragraphs.length * 10 + titleBonus;
      candidates.push({ paragraphs, strategy: `dom-${strategy}`, score, pollutionRate });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (!best) return { paragraphs: [], strategy: "dom-none", pollutionRate: 1 };
  return { paragraphs: best.paragraphs, strategy: best.strategy, pollutionRate: best.pollutionRate };
}

/**
 * 原有轻量正文提取（无依赖，正则 + 字符串处理），现作为 Readability
 * 失败时的兜底：优先 <article>/<main>，否则取 <body>；去掉
 * script/style/nav/header/footer/aside；取最长的 <p> 段落块。
 */
export function extractArticleRegex(
  html: string,
  fallbackTitle: string,
): { title: string; paragraphs: string[] } {
  const noScript = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|template|iframe|svg)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(nav|header|footer|aside|form)[^>]*>[\s\S]*?<\/\1>/gi, " ");

  // content 引号成对匹配，标题内撇号不截断（ANSA "Morto l'attentatore" 误杀修复）
  const titleMatch =
    noScript.match(/<meta[^>]+property=["']og:title["'][^>]+content="([^"]+)"/i) ||
    noScript.match(/<meta[^>]+property=["']og:title["'][^>]+content='([^']+)'/i) ||
    noScript.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  let title = titleMatch ? stripTags(titleMatch[1]) : fallbackTitle;
  title = title.replace(/\s+[-|—–]\s+[^-|—–]{1,40}$/, "").trim() || fallbackTitle;

  let paragraphs = paragraphsFrom(pickRegion(html));
  if (paragraphs.length === 0) {
    // 央视等站正文 <p> 写在 script 字符串里：只取 script 内的 <p> 段，
    // 不是退回整页 body（硬性要求3），段落仍过统一清洗。
    const scriptParas = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)]
      .flatMap((m) => [...m[1].matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)].map((x) => x[1]));
    paragraphs = cleanParagraphs(scriptParas);
  }
  // 短正文（如央视 3 句约 170 字）也要接受：阈值 200 会把它漏掉，
  // 然后 Readability 的页脚反而胜出。段落已过 cleanParagraphs 过滤，
  // 120 字 + ≥2 段即为真实短文。
  if (paragraphs.length >= 2 && paragraphs.join("").length >= 120) {
    return { title, paragraphs };
  }

  const region = pickRegion(noScript);
  const pBlocks = [...region.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)].map((m) => m[1]);
  paragraphs = cleanParagraphs(pBlocks);

  if (paragraphs.length < 2) {
    const blocks = region
      .split(/<\/(div|section|blockquote)>/i)
      .map((b) => stripTags(b))
      .filter((t) => t.length >= 120);
    paragraphs = cleanParagraphs(blocks);
  }

  const total = paragraphs.join("").length;
  if (paragraphs.length < 2 || total < 200) {
    const hint = PAYWALL_HINT_RE.test(noScript)
      ? "（疑似付费墙/订阅内容）"
      : "（可能为付费墙、反爬或 JS 渲染页面）";
    throw new ArticleError(
      502,
      `未提取到正文${hint}，请点“打开原文”在浏览器里看`,
      PAYWALL_HINT_RE.test(noScript) ? "paywall" : "no-content",
    );
  }
  return { title, paragraphs };
}

/** 从 HTML 里取发布时间（article:published_time / og / <time> / 新华网 meta）。 */
function extractPublishedAt(html: string): string | undefined {
  const m =
    html.match(/<meta[^>]+property=["']article:published_time["'][^>]+content=["']([^"']+)["']/i) ??
    html.match(/<meta[^>]+name=["']publishdate["'][^>]+content=["']([^"']+)["']/i) ??
    html.match(/<meta[^>]+name=["']pubdate["'][^>]+content=["']([^"']+)["']/i) ??
    html.match(/<time[^>]+datetime=["']([^"']+)["']/i);
  if (!m) return undefined;
  const d = new Date(m[1]);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

const IMG_JUNK_RE = /logo|newslog|avatar|icon|advert|ad-|banner|sprite|placeholder/i;

/** 从 Readability 内容 HTML 里取图：过滤 logo/广告，相对地址转绝对，最多 6 张。 */
function extractImages(contentHtml: string, baseUrl: string): { src: string; alt: string }[] {
  const out: { src: string; alt: string }[] = [];
  const seen = new Set<string>();
  for (const m of contentHtml.matchAll(/<img[^>]+src=["']([^"']+)["'][^>]*>/gi)) {
    const rawSrc = m[1].trim();
    if (!rawSrc || rawSrc.startsWith("data:")) continue;
    if (IMG_JUNK_RE.test(rawSrc)) continue;
    let abs: string;
    try {
      abs = new URL(rawSrc, baseUrl).toString();
    } catch {
      continue;
    }
    if (!abs.startsWith("http")) continue;
    if (seen.has(abs)) continue;
    seen.add(abs);
    const alt = m[0].match(/alt=["']([^"']*)["']/i)?.[1] ?? "";
    out.push({ src: abs, alt: decodeEntities(alt).slice(0, 120) });
    if (out.length >= 6) break;
  }
  return out;
}

/**
 * 结构化正文兜底（2026-12-11 RIA 兼容）：RIA 等站正文不在 <p> 里，
 * 而在 div.article__text 段落块与 JSON-LD articleBody。Readability
 * 通常能提 div 正文，此兜底在其失败/太短时接住，不编造、不绕墙：
 * 1) JSON-LD articleBody（NewsArticle 等结构化数据）；
 * 2) class 含 article__text / article-text 的 div 块文本。
 */
/** A publisher may serialize the entire articleBody as one flat string.
 * Preserve the original sentences before the cleaner's 2,000-char paragraph cap.
 * Reject unusually large/unsplittable structured candidates rather than silently
 * promoting their truncated prefix. No changes to the publisher/title gate. */
function splitStructuredParagraphs(body: string): string[] | null {
  if (body.length > 120_000) return null;
  const blocks = htmlToTextParagraphs(body);
  const out: string[] = [];
  for (const raw of blocks) {
    let text = decodeEntities(raw).replace(/\s+/g, " ").trim();
    while (text.length > 2000) {
      const prefix = text.slice(0, 2000);
      // Prefer a genuine sentence end, otherwise keep the candidate as-is
      // unavailable: splitting a non-prose blob could inflate quality scores.
      const ends = [...prefix.matchAll(/[.!?](?:["'”’)]*)\s+|[。！？]/gu)];
      const last = ends.at(-1);
      if (!last || last.index === undefined || last.index < 700) return null;
      const cut = last.index + last[0].length;
      out.push(text.slice(0, cut).trim());
      text = text.slice(cut).trim();
      if (out.length >= 60) return null;
    }
    if (text) out.push(text);
    if (out.length > 60) return null;
  }
  if (out.join("\n").length > 60_000) return null;
  return out;
}

export function extractStructuredBody(html: string): string[] {
  for (const m of html.matchAll(
    /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  )) {
    try {
      const data = JSON.parse(m[1].trim()) as unknown;
      const nodes = Array.isArray(data) ? data : [data];
      for (const node of nodes) {
        const body = (node as { articleBody?: unknown })?.articleBody;
        if (typeof body === "string" && body.trim().length >= 60) {
          const raw = body.split(/\n+/).map((x) => x.trim()).filter(Boolean);
          const longFlat = raw.some(p => p.length > 2000);
          // Some premium pages embed a full articleBody even though their
          // visible page is only a preview. Never recover hidden premium text
          // through the long-body improvement; leave access/preview handling intact.
          if (longFlat && (/["']isAccessibleForFree["']\s*:\s*["']?false/i.test(html) ||
              /\b(?:data-paywall=["']true|rel=["']next)["']/i.test(html))) continue;
          const split = longFlat ? splitStructuredParagraphs(raw.join("\n")) : raw;
          if (!split) continue;
          const paras = cleanTextParagraphs(split);
          if (paras.join("").length >= 60) return paras;
        }
      }
    } catch {
      /* JSON-LD 解析失败跳过，继续下一块 */
    }
  }
  const blocks = [
    ...html.matchAll(
      /<div[^>]+class=["'][^"']*article(?:__text|-text)[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi,
    ),
  ].map((m) => stripTags(m[1]));
  const paras = cleanTextParagraphs(blocks.filter((b) => b.length >= 20));
  return paras.join("").length >= 60 ? paras : [];
}

/**
 * 正文提取（多级降级，取两者中正文更长的）：
 * 1. Readability + linkedom；2. 正则提取器（直接读 <p>，央视把正文 <p>
 *    写在 script 字符串里时只有它能提到）；两者都跑，取总字数多的那个
 *    （Readability 在央视页只剩标题/页脚 164 字时，正则的 954 字胜出）。
 * 3. 都失败/太短时走短讯兜底（#detail 等区域最长文本块，≥60 字）。
 * 图片：Readability 内容图 + og:image 兜底（Readability 在 linkedom 下
 * 会剥掉 <img>，所以 og:image 是主要图源）。
 */
/** Explicit access metadata attached to articleBody is not a teaser-length
 * heuristic. Do not expose the embedded paid text even via another parser. */
export function hasRestrictedArticleBody(html: string): boolean {
  if (!/isAccessibleForFree/i.test(html)) return false;
  for (const m of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const data = JSON.parse(m[1].trim());
      const nodes = Array.isArray(data) ? data : [data];
      for (const n of nodes) {
        if (!n || typeof n !== "object") continue;
        const items = Array.isArray(n["@graph"]) ? [n,...n["@graph"]] : [n];
        if (items.some(node => node && typeof node.articleBody === "string" &&
          (node.isAccessibleForFree === false || (typeof node.isAccessibleForFree === "string" && node.isAccessibleForFree.trim().toLowerCase() === "false")))) return true;
      }
    } catch { /* malformed structured data does not establish a paywall */ }
  }
  return false;
}

function extractContent(
  html: string,
  finalUrl: string,
  fallbackTitle: string,
): {
  title: string;
  paragraphs: string[];
  images: { src: string; alt: string }[];
  publishedAt?: string;
  strategy: string;
  pollutionRate: number;
} {
  if (hasRestrictedArticleBody(html)) {
    throw new ArticleError(402, "原文站明确标记为付费/受限正文，仅可通过媒体原文入口阅读", "paywall");
  }
  const publishedAt = extractPublishedAt(html);
  // 按句切段：linkedom 下 Readability 的 textContent 常常是一整块无换行文本。
  const splitSentences = (text: string): string[] => {
    const sentences = text.match(/[^。！？.!?\n]+[。！？.!?]?/g) ?? [];
    const paras: string[] = [];
    let cur = "";
    for (const s of sentences) {
      const t = s.replace(/\s+/g, " ").trim();
      if (!t) continue;
      if (cur.length + t.length > 500 && cur.length >= 200) {
        paras.push(cur);
        cur = t;
      } else {
        cur = cur ? `${cur} ${t}` : t;
      }
    }
    if (cur) paras.push(cur);
    return paras.filter((p) => p.length >= 20).slice(0, 60);
  };
  // 一级：Readability（可能抛错、可能只剩标题/页脚，见下文比较）
  let rParas: string[] = [];
  let rTitle = "";
  let rImages: { src: string; alt: string }[] = [];
  let bbcLabels: Set<string> | null = null;
  try {
    const { document } = parseHTML(html);
    bbcLabels = suppressBbcRelatedCards(document, finalUrl);
    precleanDocument(document);
    const parsed = new Readability(document).parse();
    if (parsed?.textContent) {
      let paras = parsed.textContent
        .split(/\n+/)
        .map((x) => x.replace(/\s+/g, " ").trim())
        .filter((x) => x.length >= 20);
      if (paras.length < 2) paras = splitSentences(parsed.textContent);
      // Readability 常把标题/来源/页脚也当正文：先去样板，再比较字数，
      // 否则 150 字页脚会赢过真正的短正文（见 isBoilerplate）。
      // 与正则路径共用清洗出口：实体解码 + 代码/样板杂质过滤 + 截断。
      rParas = cleanPublisherCandidate(cleanTextParagraphs(paras, fallbackTitle), finalUrl, bbcLabels);
      rTitle = decodeEntities(parsed.title || "")
        .replace(/\s+/g, " ")
        .replace(/\s+[-|—–]\s+[^-|—–]{1,40}$/, "")
        .trim();
      rImages = extractImages(parsed.content ?? "", finalUrl);
    }
  } catch (err) {
    console.warn("[article] Readability 提取失败，走正则兜底：", (err as Error).message);
  }
  // 二级：正则提取器（直接读 <p>，含 script 字符串里的正文）
  let xParas: string[] = [];
  let xTitle = "";
  try {
    const x = extractArticleRegex(html, fallbackTitle);
    xParas = cleanPublisherCandidate(x.paragraphs, finalUrl, bbcLabels);
    xTitle = x.title;
  } catch {
    /* 走三级 */
  }
  // 取三者中正文总字数多的（结构化兜底接 RIA 类 div/JSON-LD 正文）；
  // 都不够 60 字才走三级短讯兜底。
  const sParas = cleanPublisherCandidate(extractStructuredBody(html), finalUrl, bbcLabels);
  const dom = extractDomContainer(html, finalUrl, fallbackTitle);
  // 质量调整字数：污染率高的候选打折；DOM 容器可信度加权，
  // 避免 Readability 把推荐区算进字数而胜出（阶段1）。
  const cand = [
    { paras: dom.paragraphs, strategy: dom.strategy, pollution: dom.pollutionRate, weight: 1.15 },
    { paras: rParas, strategy: "readability", pollution: assessPollution(rParas), weight: 1 },
    { paras: xParas, strategy: "regex-container", pollution: assessPollution(xParas), weight: 1 },
    { paras: sParas, strategy: "structured", pollution: assessPollution(sParas), weight: 1.05 },
  ]
    .map((c) => ({ ...c, chars: c.paras.join("").length }))
    .filter((c) => c.chars >= 60 && c.pollution <= 0.34)
    .sort((a, b) => b.chars * (1 - b.pollution) * b.weight - a.chars * (1 - a.pollution) * a.weight);
  const chosen = cand.find(c => c.strategy === "dom-ap-body" || c.strategy.startsWith("dom-publisher:")) ?? cand[0];
  if (chosen) {
    const useR = chosen.strategy === "readability";
    let images = useR ? rImages : [];
    if (images.length === 0) {
      const og = (html.match(
        /<meta[^>]+property=["']og:image["'][^>]+content="([^"]+)"/i,
      ) ?? html.match(
        /<meta[^>]+property=["']og:image["'][^>]+content='([^']+)'/i,
      ))?.[1];
      if (og && !IMG_JUNK_RE.test(og)) {
        try {
          images = [{ src: new URL(og, finalUrl).toString(), alt: "" }];
        } catch {
          /* 忽略无效 og:image */
        }
      }
    }
    const title = (useR ? rTitle : xTitle) || fallbackTitle;
    return {
      title: title.replace(/\s+[-|—–]\s+[^-|—–]{1,40}$/, "").trim() || fallbackTitle,
      paragraphs: chosen.paras.map((x) => x.slice(0, 2000)),
      images,
      publishedAt,
      strategy: chosen.strategy,
      pollutionRate: chosen.pollution,
    };
  }
  // 三级：短讯兜底——有些站（如新华网快讯）正文只有一句话（约 80 字），
  // 前两级按字数会误判。取 #detail / #content / <article> 区域里最长的
  // 干净文本块，≥60 字即接受（标题已在解析层校验过，不编造）。
  const region =
    html.match(/<div[^>]+id=["'](?:detail|content|article)[^>]*>([\s\S]*?)<\/div>/i)?.[1] ??
    pickRegion(html);
  const best = region
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .split(/<\/(div|section|p)>/i)
    .map((b) => stripTags(b))
    .filter((t) => t.length >= 60)
    .sort((a, b) => b.length - a.length)[0];
  if (best) {
    const title = extractPageTitle(html) || fallbackTitle;
    return {
      title: title.replace(/\s+[-|—–]\s+[^-|—–]{1,40}$/, "").trim() || fallbackTitle,
      paragraphs: cleanPublisherCandidate(cleanTextParagraphs(splitSentences(best)), finalUrl, bbcLabels).slice(0, 10),
      images: [],
      publishedAt,
      strategy: "short-trusted-region",
      pollutionRate: 0,
    };
  }
  throw new ArticleError(
    502,
    "未提取到正文（可能为付费墙、反爬或 JS 渲染页面），请点“打开原文”在浏览器里看",
    PAYWALL_HINT_RE.test(html) ? "paywall" : "no-content",
  );
}

/**
 * V2 截断正文质量门：页面超 6MB 只读了前段时，提取出的正文必须
 * ≥3 段且 ≥600 字才算可读（正常新闻正文量级）；不够说明正文主体
 * 在截断点之后或提取到的是导航/推荐碎片，如实降级不虚标可读。
 * 非截断页面不走此门（短讯 ≥60 字旧口径不变）。
 */
export function truncatedContentIsReadable(paragraphs: string[]): boolean {
  return paragraphs.length >= 3 && paragraphs.join("").length >= 600;
}

/**
 * 页面声明的公开替代入口（阶段2）：amphtml / handheld / print alternate。
 * 只用页面自己声明的链接、只接受同站，不猜 URL、不绕付费墙。
 */
export function extractAlternateUrls(html: string, baseUrl: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>([normalizeUrl(baseUrl)]);
  for (const m of html.matchAll(/<link[^>]+>/gi)) {
    const tag = m[0];
    const rel = tag.match(/rel=["']([^"']+)["']/i)?.[1]?.toLowerCase() ?? "";
    const media = tag.match(/media=["']([^"']+)["']/i)?.[1]?.toLowerCase() ?? "";
    const type = tag.match(/type=["']([^"']+)["']/i)?.[1]?.toLowerCase() ?? "";
    const isAlt =
      rel.includes("amphtml") ||
      (rel.includes("alternate") && (media.includes("handheld") || type.includes("amp")));
    if (!isAlt) continue;
    const href = tag.match(/href="([^"]+)"/i)?.[1] ?? tag.match(/href='([^']+)'/i)?.[1];
    if (!href) continue;
    try {
      const abs = new URL(decodeEntities(href), baseUrl);
      const base = new URL(baseUrl);
      const hostOf = (h: string) => h.toLowerCase().split(".").slice(-2).join(".");
      if (hostOf(abs.hostname) !== hostOf(base.hostname)) continue;
      const key = normalizeUrl(abs.toString());
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(abs.toString());
    } catch { /* 无效链接跳过 */ }
    if (out.length >= 2) break;
  }
  return out;
}


/**
 * P0.1 公开替代入口登记表（人工核查，2026-12-14 实测）：
 * 只登记媒体公开提供的 AMP/print 入口模式，不猜 URL、不绕反爬/付费墙；
 * 原页或替代页遇访问限制即停。未登记域名不尝试任何模式变换。
 * - standardmedia.co.ke：原文 403，?output=1 公开版 200（样本实测）。
 * - theguardian.com：官方 AMP 子域 amp.theguardian.com 公开可达（实测 200）。
 * La Jornada/Reuters/Politico 等实测替代模式仍 403/robots 禁止，不登记。
 */
export const ALTERNATE_ENTRY_REGISTRY: Record<string, { note: string; build: (u: URL) => string | null }> = {
  "standardmedia.co.ke": {
    note: "?output=1 公开版（2026-12-14 实测原文403/替代200）",
    build: (u) => { const v = new URL(u); v.searchParams.set("output", "1"); return v.toString(); },
  },
  "theguardian.com": {
    note: "官方 AMP 子域 amp.theguardian.com（2026-12-14 实测 200）",
    build: (u) => { const v = new URL(u); v.hostname = "amp.theguardian.com"; return v.toString(); },
  },
};

/** 登记表替代入口（纯函数）：未登记域名返回空，绝不模式猜测。 */
export function registeredAlternateUrls(rawUrl: string): string[] {
  let u: URL;
  try { u = new URL(rawUrl); } catch { return []; }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const entry = ALTERNATE_ENTRY_REGISTRY[host];
  if (!entry) return [];
  const alt = entry.build(u);
  if (!alt || normalizeUrl(alt) === normalizeUrl(rawUrl)) return [];
  return [alt];
}

/** 状态映射：B 十三类 → 专项十状态（统一口径）。 */
export function contentStatusForCategory(
  category: ArticleFailureCategory | undefined,
): ArticleContentStatus {
  switch (category) {
    case "timeout": return "TIMEOUT";
    case "paywall": return "PAYWALL";
    case "blocked": case "rate-limited": return "BOT_BLOCKED";
    case "js-required": return "JS_REQUIRED";
    case "no-content": return "EMPTY_BODY";
    case "title-mismatch": return "PARSE_FAILED";
    case "network": case "google-news": return "SOURCE_UNAVAILABLE";
    default: return "HTTP_ERROR";
  }
}

export type QualifiedSummary = {
  paragraphs: string[];
  summaryKind: SummaryKind;
  fetchedAt: number;
};

const FEED_TEASER_END = /(?:\.{3}|…|\[\.{3}\]|read (?:more|the full story)|continue reading|seguir leyendo|leer m[aá]s)\s*[.>›»]*$/i;

/** An intact publisher RSS body is useful even when HTML retrieval fails.
 * Never promote a description, truncated preview or news-aggregator list. */
export function validFeedBody(paragraphs: string[]): boolean {
  if (paragraphs.length > 60 || paragraphs.some(p => !p.trim() || p.length > 2000)) return false;
  const text = paragraphs.join("\n");
  return text.length <= 60_000 && truncatedContentIsReadable(paragraphs)
    && !PAYWALL_HINT_RE.test(text) && !assessPollution(paragraphs)
    && !FEED_TEASER_END.test(text)
    && !/(?:<!--|<\\+\/|article_custom_fields|seo_meta_keywords|HTML_TAG_(?:START|END))/i.test(text);
}

export function extractFeedBody(raw: string, title: string, url: string): string[] | null {
  if (!raw || raw.length > 120_000 || PAYWALL_HINT_RE.test(raw)) return null;
  const blocks = htmlToTextParagraphs(raw).filter(t =>
    !/^The post .+ appeared first on .+\.$/i.test(t)
    && !/^The Astana Times provides news and information from Kazakhstan/i.test(t));
  if (blocks.length > 60 || blocks.some(p => p.length > 2000) || FEED_TEASER_END.test(blocks.at(-1) ?? "")) return null;
  const anchors = raw.match(/<a\b/gi)?.length ?? 0;
  if (anchors > Math.max(3, blocks.length * 2)) return null;
  if (anchors) {
    const prose = normalizeHtmlText(raw.replace(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi, ""));
    if (prose.length < blocks.join("").length / 2) return null;
  }
  const paragraphs = cleanReaderParagraphs(cleanTextParagraphs(blocks, title, { preserveShort: true }), url);
  return validFeedBody(paragraphs) ? paragraphs : null;
}

/**
 * 查合格摘要（第三批）：按 URL 命中后必须核对库中标题/来源与期望
 * 标题/来源一致，且非标题回声，才返回；不合格（回声/错位）视为
 * 无摘要，走如实失败，绝不把标题重复包装成摘要成功。
 * 旧行 summary_kind 为 null 时按 rss-description 标注（feed_bodies
 * 历史来源即 RSS description/content，段落形态无法区分时取保守值）。
 */
async function lookupSummary(
  keys: string[],
  expected?: { title?: string; source?: string },
): Promise<QualifiedSummary | null> {
  try {
    const rows = await db.select().from(feedBodies)
      .where(inArray(feedBodies.urlKey, [...new Set(keys)]));
    const priority = (kind: string | null) => kind === "rss-body" ? 2 : kind === "rss-content" ? 1 : 0;
    rows.sort((a, b) => priority(b.summaryKind) - priority(a.summaryKind) || b.fetchedAt - a.fetchedAt);
    for (const row of rows) {
      let paras: unknown;
      try { paras = JSON.parse(row.paragraphsJson); } catch { continue; }
      if (!Array.isArray(paras) || !paras.length || !paras.every((x) => typeof x === "string")) {
        continue;
      }
      if (row.summaryKind === "rss-body" && !validFeedBody(paras)) continue;
      const q = qualifySummary({
        paragraphs: paras as string[],
        storedTitle: row.title,
        storedSource: row.source,
        expectedTitle: expected?.title,
        expectedSource: expected?.source,
      });
      if (!q.qualified) continue;
      return {
        paragraphs: paras as string[],
        fetchedAt: row.fetchedAt,
        summaryKind: row.summaryKind === "rss-body" ? "rss-body"
          : row.summaryKind === "rss-content" ? "rss-content" : "rss-description",
      };
    }
  } catch (err) {
    console.warn("[article] RSS摘要查询失败（不阻塞）：", (err as Error).message);
  }
  return null;
}

export function summaryResult(
  base: { url: string; finalUrl: string; canonicalUrl?: string; title: string; source?: string },
  summary: QualifiedSummary,
  failure: string,
  fetchAttempts: string[],
  fetchOrigin?: VerdictOrigin,
): ArticleResult {
  return {
    parserVersion: ARTICLE_PARSER_VERSION,
    contentStatus: "SUCCESS_SUMMARY",
    summaryOnly: true,
    summaryKind: summary.summaryKind,
    fullTextFailure: failure,
    url: base.url, finalUrl: base.finalUrl, canonicalUrl: base.canonicalUrl,
    title: base.title, paragraphs: summary.paragraphs, images: [], source: base.source,
    fetchedAt: new Date(summary.fetchedAt).toISOString(),
    fetchAttempts: [...fetchAttempts, summary.summaryKind === "rss-body" ? "rss-body" : "summary"],
    fetchOrigin,
  };
}

/** 留痕用最终域名（第二批）：解析失败返回 null，不编造。 */
function domainOf(url: string | undefined | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

/** 留痕基底：解析器版本 + 最终域名，其余字段按实测补。 */
function traceBase(finalUrl?: string | null): VerdictTrace {
  return {
    parserVersion: ARTICLE_PARSER_VERSION,
    finalDomain: domainOf(finalUrl),
  };
}

/**
 * P0.2-1 Singleflight + 失败留痕。
 *
 * 合并口径：同归一化 URL 的在途抓取只执行一次（网络/解析/提取共享），
 * 但标题校验、媒体来源与摘要资格在 finalize 阶段逐请求独立执行——
 * 合并的是抓取，不是身份判断。force 永不加入在途执行（绕负缓存/熔断
 * 语义不变），且以启动序号 + 全局写锁保证后启动的 force 判定/缓存
 * 不被先启动的旧执行迟到覆盖。负缓存/熔断命中只在响应记命中本身，
 * 不回写判定表，原始获取路径不被覆盖。
 */
type ResolvedOk = Extract<UrlResolution, { status: "ok" }>;
type ResolvedFailed = Extract<UrlResolution, { status: "failed" }>;
type ExtractedContent = ReturnType<typeof extractContent>;

type SharedOutcome = {
  seq: number;
  /** P0.2-2 发起方：判定归因与队列预算以此为准 */
  origin: VerdictOrigin;
  key: string;
  cacheKey: string;
  fetchAttempts: string[];
  /** 仲裁标记（同一执行多请求 finalize 时防重复/矛盾回写） */
  baseWritten?: boolean;
  okWritten?: boolean;
  resolutionWritten?: boolean;
  okResolutionWritten?: boolean;
} & (
  | { kind: "negative"; verdict: NonNullable<Awaited<ReturnType<typeof getFreshVerdict>>>; category: ArticleFailureCategory }
  | { kind: "circuit"; reason: string; retryAfterUntil?: number }
  | { kind: "resolved-failed"; resolved: ResolvedFailed }
  | {
      kind: "extract-failed";
      err: ArticleError;
      resolved: ResolvedOk;
      recordKey: string;
      finalUrl: string;
    }
  | {
      kind: "truncated";
      msg: string;
      content: ExtractedContent;
      resolved: ResolvedOk;
      recordKey: string;
      finalUrl: string;
    }
  | {
      kind: "ok";
      content: ExtractedContent;
      resolved: ResolvedOk;
      recordKey: string;
      finalUrl: string;
    }
);

const inFlight = new Map<string, { seq: number; promise: Promise<SharedOutcome> }>();
let executionSeq = 0;
const latestSeqByKey = new Map<string, number>();

function registerSeq(key: string, seq: number): void {
  if ((latestSeqByKey.get(key) ?? 0) < seq) latestSeqByKey.set(key, seq);
  // 序号表有界：超限淘汰最旧且不在途的键，防长期运行无限增长
  if (latestSeqByKey.size > 5000) {
    for (const k of latestSeqByKey.keys()) {
      if (latestSeqByKey.size <= 5000) break;
      if (!inFlight.has(k)) latestSeqByKey.delete(k);
    }
  }
}

/** 判定/缓存写入串行化：写锁内复核启动序号，旧执行迟到写直接丢弃。 */
let writeChain: Promise<unknown> = Promise.resolve();
function enqueueWrite(fn: () => Promise<void>): Promise<void> {
  const run = writeChain.then(fn, fn);
  writeChain = run.catch(() => {});
  return run;
}
function enqueueGuardedWrite(
  outcome: SharedOutcome,
  keys: string[],
  fn: () => Promise<void>,
): Promise<void> {
  return enqueueWrite(async () => {
    if (keys.some((k) => (latestSeqByKey.get(k) ?? 0) > outcome.seq)) return;
    await fn();
  });
}

/** 共享抓取执行：不带任何请求方标题/来源，身份校验留到 finalize。 */
async function executeFetch(
  rawUrl: string | null,
  u: URL,
  key: string,
  cacheKey: string,
  force: boolean,
  seq: number,
  origin: VerdictOrigin,
): Promise<SharedOutcome> {
  const base = { seq, key, cacheKey, origin };
  // Failed user reads stay cached. A mixed-success site's older queue 403
  // gets one user check, respecting server waits and the domain circuit.
  const verdict = await getFreshVerdict(key);
  if (verdict?.verdict === "failed" && ((verdict.retryAfterUntil ?? 0) > Date.now() ||
      (!force && !(origin === "user" && await canRecheckQueuedBlock(verdict, u.hostname))))) {
    return {
      ...base,
      fetchAttempts: ["negative-cache"],
      kind: "negative",
      verdict,
      category: verdict.category ?? "http-error",
    };
  }
  // 域名熔断（阶段3）：同域名近期多次失败时新 URL 不再打原文站；
  // 用户可重试普通熔断，但仍遵守原站明确指定的 Retry-After。
  {
    const circuit = await domainCircuitOpen(u.hostname.toLowerCase());
    if (circuit.open && (!force || circuit.retryAfterUntil)) {
      return {
        ...base,
        fetchAttempts: ["circuit-open"],
        kind: "circuit",
        retryAfterUntil: circuit.retryAfterUntil,
        reason: circuit.retryAfterUntil ? waitMessage(circuit.retryAfterUntil)
          : `原文站 ${u.hostname} 近期多次抓取失败（${circuit.failures} 次），已熔断至 ${new Date(circuit.until!).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}，期间不再请求原文站；点“重试”可强制抓取`,
      };
    }
  }

  const stopOnRestriction = (result: Extract<UrlResolution, { status: "failed" }>) =>
    Boolean(result.retryAfterMs) || ["blocked", "rate-limited", "paywall", "js-required"].includes(result.failureCode);
  const fetchAttempts: string[] = ["primary"];
  let resolved = await resolveArticleUrl(rawUrl);
  // 仅对非访问限制的失败尝试公开备用地址。
  if (resolved.status === "failed" && !resolved.googleNewsUrl && !resolved.retryAfterMs &&
      ["network", "timeout", "server-error", "not-found", "http-error"].includes(resolved.failureCode)) {
    for (const alt of registeredAlternateUrls(rawUrl ?? "")) {
      fetchAttempts.push(`alternate:${domainOf(alt) ?? "unknown"}`);
      const altResolved = await resolveArticleUrl(alt);
      if (altResolved.status === "ok" || stopOnRestriction(altResolved)) {
        resolved = altResolved;
        break;
      }
    }
  }
  if (resolved.status === "failed") {
    if (resolved.canonicalUrl) registerSeq(normalizeUrl(resolved.canonicalUrl), seq);
    return { ...base, fetchAttempts, kind: "resolved-failed", resolved };
  }
  // 解析记录键：Google News 条目记在真实 URL 名下，不覆盖 GN 缓存行
  const recordKey = resolved.googleNewsUrl
    ? normalizeUrl(resolved.canonicalUrl ?? resolved.finalUrl)
    : key;
  registerSeq(recordKey, seq);
  const finalUrl = resolved.canonicalUrl ?? resolved.finalUrl;

  let content: ExtractedContent | undefined;
  const parseStarted = Date.now();
  try {
    content = extractContent(resolved.html, finalUrl, resolved.title || "");
    const parseMs = Date.now() - parseStarted;
    if (parseMs > 5000) console.warn(`[article] 解析耗时 ${parseMs}ms（解析超时观测）${finalUrl}`);
  } catch (err) {
    if (!(err instanceof ArticleError)) throw err;
    // 阶段2：canonical 提取失败后试页面声明的 AMP/移动版与同站 canonical
    const alternates = [
      ...extractAlternateUrls(resolved.html, finalUrl),
      ...registeredAlternateUrls(finalUrl),
      ...(resolved.canonicalUrl && normalizeUrl(resolved.canonicalUrl) !== normalizeUrl(resolved.finalUrl)
        ? [resolved.canonicalUrl] : []),
    ].slice(0, 2);
    for (const alt of err.code === "paywall" ? [] : alternates) {
      fetchAttempts.push(`alternate:${domainOf(alt) ?? "unknown"}`);
      const altResolved = await resolveArticleUrl(alt);
      if (altResolved.status !== "ok") {
        if (stopOnRestriction(altResolved)) {
          return { ...base, fetchAttempts, kind: "resolved-failed", resolved: {
            ...altResolved, googleNewsUrl: resolved.googleNewsUrl, canonicalUrl: resolved.canonicalUrl,
          } };
        }
        continue;
      }
      try {
        content = extractContent(altResolved.html, alt, altResolved.title || "");
        break;
      } catch (error) {
        if (error instanceof ArticleError && error.code === "paywall") {
          return { ...base, fetchAttempts, kind: "extract-failed", err: error, resolved, recordKey, finalUrl };
        }
      }
    }
    if (!content) {
      return {
        ...base, fetchAttempts, kind: "extract-failed",
        err, resolved, recordKey, finalUrl,
      };
    }
  }
  if (resolved.truncated && !truncatedContentIsReadable(content.paragraphs)) {
    return {
      ...base, fetchAttempts, kind: "truncated",
      msg: "原文页面过大（超过 6MB），已读部分未提取到足够正文，请点“打开原文”在浏览器里看",
      content, resolved, recordKey, finalUrl,
    };
  }
  return { ...base, fetchAttempts, kind: "ok", content, resolved, recordKey, finalUrl };
}

/** 失败判定回写（仲裁：同一执行只写一次基础判定；后到请求方若有
 * 合格摘要只补写摘要列，不覆盖原始 fetchAttempts）。 */
async function writeFailedVerdict(
  outcome: SharedOutcome,
  keys: string[],
  input: {
    code: UrlFailureCode | undefined;
    httpStatus: number | undefined;
    reason: string;
    canonicalUrl?: string;
    trace?: VerdictTrace;
    summary?: QualifiedSummary | null;
    resolution?: { key: string; canonicalUrl?: string; source?: string; code?: string };
  },
): Promise<void> {
  if (outcome.okWritten) return;
  if (outcome.baseWritten) {
    if (input.summary) {
      const summaryKind = input.summary.summaryKind;
      await enqueueWrite(() => updateVerdictSummary(keys, summaryKind));
    }
    return;
  }
  outcome.baseWritten = true;
  const attempts = input.summary
    ? [...outcome.fetchAttempts, input.summary.summaryKind === "rss-body" ? "rss-body" : "summary"]
    : [...outcome.fetchAttempts];
  const resolution = input.resolution && !outcome.resolutionWritten
    ? (outcome.resolutionWritten = true, input.resolution)
    : undefined;
  await enqueueGuardedWrite(outcome, keys, async () => {
    if (resolution) {
      await recordResolution(
        resolution.key, resolution.canonicalUrl, resolution.source,
        "failed", resolution.code,
      );
    }
    await recordVerdict(keys, {
      verdict: "failed",
      category: classifyArticleFailure(input.code, input.httpStatus),
      retryAfterMs: outcome.kind === "resolved-failed" ? outcome.resolved.retryAfterMs : undefined,
      httpStatus: input.httpStatus,
      reason: input.reason,
      canonicalUrl: input.canonicalUrl,
      trace: {
        ...traceBase(input.canonicalUrl ?? outcome.key),
        ...input.trace,
        fetchAttempts: attempts,
      },
      summaryQualified: Boolean(input.summary),
      summaryKind: input.summary?.summaryKind ?? null,
      origin: outcome.origin,
    });
  });
}

function waitMessage(until: number) {
  return `原文站要求等待，请在北京时间 ${new Date(until).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })} 后重试。`;
}

/** 逐请求 finalize：标题/来源/摘要独立校验，共享的只是抓取结果。 */
async function finalizeOutcome(
  outcome: SharedOutcome,
  requestUrl: string,
  expected?: { title?: string; source?: string },
): Promise<ArticleResult> {
  const { key } = outcome;
  // The de-duplication key drops www, trailing slashes and query parameters.
  // Keep each caller's actual article address for the publisher link.
  if (outcome.kind === "negative") {
    const { verdict, category } = outcome;
    const summary = await lookupSummary([key], expected);
    if (summary) {
      // 第三批：合格摘要回写 summary-only（不刷新判定 TTL、不覆盖原始路径）
      if (!verdict.summaryQualified || verdict.summaryKind !== summary.summaryKind) {
        await enqueueWrite(() => updateVerdictSummary([key], summary.summaryKind));
      }
      return summaryResult(
        { url: key, finalUrl: verdict.canonicalUrl ?? requestUrl, canonicalUrl: verdict.canonicalUrl ?? undefined, title: expected?.title ?? "（无标题）", source: expected?.source },
        summary,
        verdict.retryAfterUntil && verdict.retryAfterUntil > Date.now() ? waitMessage(verdict.retryAfterUntil)
          : `${verdict.reason ?? FAILURE_CATEGORY_LABELS[category]}（负缓存有效期内未再请求原文站）`,
        outcome.fetchAttempts,
        outcome.origin,
      );
    }
    throw new ArticleError(
      502,
      verdict.retryAfterUntil && verdict.retryAfterUntil > Date.now() ? waitMessage(verdict.retryAfterUntil)
        : `${verdict.reason ?? FAILURE_CATEGORY_LABELS[category]}（上次验证失败，${new Date(verdict.expiresAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })} 前使用负缓存；可点“重试”重新抓取）`,
      category as UrlFailureCode,
      {
        httpStatus: verdict.httpStatus ?? undefined,
        cachedFailure: true,
        verdictExpiresAt: new Date(verdict.expiresAt).toISOString(),
        fetchAttempts: [...outcome.fetchAttempts],
        fetchOrigin: outcome.origin,
      },
    );
  }
  if (outcome.kind === "circuit") {
    const summary = await lookupSummary([key], expected);
    if (summary) {
      return summaryResult(
        { url: key, finalUrl: requestUrl, title: expected?.title ?? "（无标题）", source: expected?.source },
        summary, outcome.reason, outcome.fetchAttempts, outcome.origin,
      );
    }
    throw new ArticleError(502, outcome.reason, outcome.retryAfterUntil ? "rate-limited" : "blocked", {
      verdictExpiresAt: outcome.retryAfterUntil ? new Date(outcome.retryAfterUntil).toISOString() : undefined,
      cachedFailure: true,
      fetchAttempts: [...outcome.fetchAttempts],
      fetchOrigin: outcome.origin,
    });
  }
  if (outcome.kind === "resolved-failed") {
    const { resolved } = outcome;
    const canonicalKey = resolved.canonicalUrl
      ? normalizeUrl(resolved.canonicalUrl)
      : null;
    const summary = await lookupSummary(
      [key, ...(canonicalKey ? [canonicalKey] : [])],
      expected,
    );
    // Google News 解析失败时 GN 缓存已记录失败原因，这里不再写
    // url_resolutions，避免覆盖 GN 缓存行；解析成功但正文失败时
    // 记录在真实 URL 名下，与 GN 缓存行（GN 链接名下）分离。
    const resolution = resolved.googleNewsUrl && resolved.canonicalUrl
      ? { key: normalizeUrl(resolved.canonicalUrl), canonicalUrl: resolved.canonicalUrl, source: expected?.source, code: resolved.failureCode }
      : !resolved.googleNewsUrl
        ? { key, canonicalUrl: undefined, source: expected?.source, code: resolved.failureCode }
        : undefined;
    await writeFailedVerdict(
      outcome,
      [key, ...(canonicalKey ? [canonicalKey] : [])],
      {
        code: resolved.failureCode,
        httpStatus: resolved.httpStatus,
        reason: resolved.failureReason,
        canonicalUrl: resolved.canonicalUrl,
        summary,
        resolution,
      },
    );
    // A publisher's wait and our negative-cache expiry can differ.
    const saved = resolved.retryAfterMs ? await getFreshVerdict(key) : null;
    const until = saved?.retryAfterUntil ?? (resolved.retryAfterMs ? Date.now() + resolved.retryAfterMs : undefined);
    const reason = until ? waitMessage(until) : resolved.failureReason;
    if (summary) {
      return summaryResult(
        { url: key, finalUrl: resolved.canonicalUrl ?? requestUrl, canonicalUrl: resolved.canonicalUrl, title: expected?.title ?? "（无标题）", source: expected?.source },
        summary, reason, outcome.fetchAttempts, outcome.origin,
      );
    }
    throw new ArticleError(502, reason, resolved.failureCode, {
      verdictExpiresAt: saved ? new Date(saved.expiresAt).toISOString() : undefined,
      httpStatus: resolved.httpStatus,
      fetchAttempts: [...outcome.fetchAttempts],
      fetchOrigin: outcome.origin,
    });
  }

  const { resolved, recordKey, finalUrl } = outcome;
  // 逐请求标题校验：页面标题先行（与原 resolve 层校验同口径），
  // 提取标题其次；任一请求方不匹配只拒绝该请求方，不张冠李戴。
  // 原站改稿兜底（2026-12-23）：标题对不上但新旧标题字面有重叠、且正文
  // 确实在讲快照标题那件事（titlesRenamedSameStory）→ 视为同一篇被原站
  // 改了标题，放行，不误报 title-mismatch；任一条件不满足照旧拒绝。
  const pageText = outcome.kind === "ok" ? outcome.content.paragraphs.join(" ") : "";
  const resolvedMismatch =
    expected?.title && resolved.title && !titlesMatch(expected.title, resolved.title) &&
    !titlesRenamedSameStory(expected.title, resolved.title, pageText)
      ? resolved.title
      : null;
  const contentMismatch =
    !resolvedMismatch && outcome.kind === "ok" &&
    expected?.title && outcome.content.title &&
    !titlesMatch(expected.title, outcome.content.title) &&
    !titlesRenamedSameStory(expected.title, outcome.content.title, pageText)
      ? outcome.content.title
      : null;
  const mismatchTitle = resolvedMismatch ?? contentMismatch;
  if (mismatchTitle) {
    const msg = `最终页面标题与新闻标题不一致（页面标题：“${mismatchTitle.slice(0, 60)}”），为防止张冠李戴，不展示该文`;
    const summary = await lookupSummary([key, recordKey], expected);
    await writeFailedVerdict(outcome, [key, recordKey], {
      code: "title-mismatch",
      httpStatus: undefined,
      reason: msg,
      canonicalUrl: resolved.canonicalUrl,
      trace: contentMismatch && outcome.kind === "ok"
        ? {
            extractionStrategy: outcome.content.strategy,
            paragraphs: outcome.content.paragraphs.length,
            chars: outcome.content.paragraphs.reduce((n, x) => n + x.length, 0),
            titleScore: titleMatchScore(expected!.title!, outcome.content.title),
            finalDomain: domainOf(finalUrl),
          }
        : {
            titleScore: titleMatchScore(expected!.title!, resolved.title),
            finalDomain: domainOf(finalUrl),
          },
      summary,
      resolution: { key: recordKey, canonicalUrl: resolved.canonicalUrl, source: expected?.source, code: "title-mismatch" },
    });
    if (summary) {
      return summaryResult(
        { url: key, finalUrl, canonicalUrl: resolved.canonicalUrl, title: expected?.title ?? "（无标题）", source: expected?.source },
        summary, msg, outcome.fetchAttempts, outcome.origin,
      );
    }
    throw new ArticleError(502, msg, "title-mismatch", {
      fetchAttempts: [...outcome.fetchAttempts],
      fetchOrigin: outcome.origin,
    });
  }

  if (outcome.kind === "extract-failed") {
    const { err } = outcome;
    const summary = await lookupSummary([key, recordKey], expected);
    await writeFailedVerdict(outcome, [key, recordKey], {
      code: err.code,
      httpStatus: err.httpStatus,
      reason: err.message,
      canonicalUrl: resolved.canonicalUrl,
      trace: {
        finalDomain: domainOf(finalUrl),
        titleScore: expected?.title && resolved.title
          ? titleMatchScore(expected.title, resolved.title)
          : null,
      },
      summary,
      resolution: { key: recordKey, canonicalUrl: resolved.canonicalUrl, source: expected?.source, code: err.code },
    });
    if (summary) {
      return summaryResult(
        { url: key, finalUrl, canonicalUrl: resolved.canonicalUrl, title: expected?.title ?? resolved.title ?? "（无标题）", source: expected?.source },
        summary, err.message, outcome.fetchAttempts, outcome.origin,
      );
    }
    throw new ArticleError(err.status, err.message, err.code, {
      httpStatus: err.httpStatus,
      fetchAttempts: [...outcome.fetchAttempts],
      fetchOrigin: outcome.origin,
    });
  }
  if (outcome.kind === "truncated") {
    const { msg, content } = outcome;
    const summary = await lookupSummary([key, recordKey], expected);
    await writeFailedVerdict(outcome, [key, recordKey], {
      code: "no-content",
      httpStatus: undefined,
      reason: msg,
      canonicalUrl: resolved.canonicalUrl,
      trace: {
        extractionStrategy: content.strategy,
        paragraphs: content.paragraphs.length,
        chars: content.paragraphs.reduce((n, x) => n + x.length, 0),
        titleScore: expected?.title && content.title
          ? titleMatchScore(expected.title, content.title)
          : null,
        finalDomain: domainOf(finalUrl),
      },
      summary,
      resolution: { key: recordKey, canonicalUrl: resolved.canonicalUrl, source: expected?.source, code: "no-content" },
    });
    if (summary) {
      return summaryResult(
        { url: key, finalUrl, canonicalUrl: resolved.canonicalUrl, title: expected?.title ?? content.title ?? "（无标题）", source: expected?.source },
        summary, msg, outcome.fetchAttempts, outcome.origin,
      );
    }
    throw new ArticleError(502, msg, "no-content", {
      fetchAttempts: [...outcome.fetchAttempts],
      fetchOrigin: outcome.origin,
    });
  }

  const { content } = outcome;
  const result: ArticleResult = {
    parserVersion: ARTICLE_PARSER_VERSION,
    contentStatus: "SUCCESS_FULL",
    extraction: { strategy: content.strategy, pollutionRate: content.pollutionRate },
    url: resolved.googleNewsUrl ? finalUrl : key,
    finalUrl,
    canonicalUrl: resolved.canonicalUrl,
    ...(resolved.googleNewsUrl
      ? {
          googleNewsUrl: resolved.googleNewsUrl,
          sourceDomain: resolved.sourceDomain,
          urlResolveStatus: resolved.urlResolveStatus,
        }
      : {}),
    title: content.title || resolved.title || expected?.title || "（无标题）",
    paragraphs: content.paragraphs,
    images: content.images,
    source: expected?.source,
    fetchedAt: new Date().toISOString(),
    fetchAttempts: [...outcome.fetchAttempts],
    fetchOrigin: outcome.origin,
    ...(resolved.truncated ? { truncated: true } : {}),
  };
  // 阅读级标准：点开实时抓取（user）与队列抓取同等保留页面证据供发布门验证。
  if (outcome.fetchAttempts.length === 1) {
    verificationPages.set(result, { html: resolved.html, landing: resolved.finalUrl });
  }
  // publishedAt 优先用页面提取的，缺失时不编造
  if (content.publishedAt) result.publishedAt = content.publishedAt;
  if (!outcome.okWritten) {
    outcome.okWritten = true;
    const attempts = [...outcome.fetchAttempts];
    await enqueueGuardedWrite(outcome, [key, recordKey], async () => {
      if (!outcome.okResolutionWritten) {
        outcome.okResolutionWritten = true;
        await recordResolution(recordKey, resolved.canonicalUrl, expected?.source, "resolved");
      }
      // 成功回写已验证，覆盖旧失败判定（含同执行先到的标题不匹配判定）
      await recordVerdict([key, recordKey], {
        verdict: "ok",
        canonicalUrl: resolved.canonicalUrl ?? finalUrl,
        trace: {
          ...traceBase(finalUrl),
          extractionStrategy: content.strategy,
          paragraphs: content.paragraphs.length,
          chars: content.paragraphs.reduce((n, x) => n + x.length, 0),
          titleScore: expected?.title && content.title
            ? titleMatchScore(expected.title, content.title)
            : null,
          fetchAttempts: attempts,
        },
        origin: outcome.origin,
      });
      setCached(outcome.cacheKey, { ...result });
    });
  }
  return result;
}

/**
 * 按需抓一篇原文正文。缓存 1 小时。
 * expected.title 存在时做标题校验（不匹配就失败，不张冠李戴）；
 * 同 URL 并发合并抓取，但每请求独立校验标题/来源/摘要资格。
 */
export async function fetchArticle(
  rawUrl: string | null,
  expected?: { title?: string; source?: string },
  opts?: { force?: boolean; origin?: VerdictOrigin; requirePage?: boolean },
): Promise<ArticleResult> {
  const origin: VerdictOrigin = opts?.origin ?? "user";
  let u: URL;
  try {
    u = validateArticleUrl(rawUrl);
  } catch (err) {
    if (err instanceof UrlResolveError) {
      // 未发出任何请求：留痕为空数组，错误响应同名字段透传
      throw new ArticleError(err.status, err.message, err.code, {
        httpStatus: err.httpStatus,
        fetchAttempts: [],
        fetchOrigin: origin,
      });
    }
    throw err;
  }
  const key = normalizeUrl(u.toString());
  const cacheKey = `parser-v${ARTICLE_PARSER_VERSION}:${key}`;
  const cached = opts?.requirePage ? null : getCached(cacheKey);
  if (cached) {
    // 缓存命中同样逐请求校验标题，缓存不成为张冠李戴通道；
    // 原站改稿兜底与线上路径同口径（用缓存正文核验旧标题是否仍是本文内容）。
    if (
      expected?.title && cached.title && cached.title !== "（无标题）" &&
      !titlesMatch(expected.title, cached.title) &&
      !titlesRenamedSameStory(expected.title, cached.title, (cached.paragraphs ?? []).join(" "))
    ) {
      throw new ArticleError(
        502,
        `最终页面标题与新闻标题不一致（页面标题：“${cached.title.slice(0, 60)}”），为防止张冠李戴，不展示该文`,
        "title-mismatch",
        { fetchAttempts: ["cache"], fetchOrigin: origin },
      );
    }
    return {
      ...cached,
      source: expected?.source ?? cached.source,
      fetchAttempts: ["cache"],
      fetchOrigin: origin,
    };
  }
  const force = Boolean(opts?.force);
  const requestUrl = u.username || u.password ? key : u.href;
  const existing = inFlight.get(key);
  if (existing && !force) {
    const outcome = await existing.promise;
    return finalizeOutcome(outcome, requestUrl, expected);
  }
  const seq = ++executionSeq;
  registerSeq(key, seq);
  const promise = executeFetch(rawUrl, u, key, cacheKey, force, seq, origin);
  const entry = { seq, promise };
  inFlight.set(key, entry);
  try {
    const outcome = await promise;
    return await finalizeOutcome(outcome, requestUrl, expected);
  } finally {
    if (inFlight.get(key) === entry) inFlight.delete(key);
  }
}

/** P0.2-2：该 URL 是否已有在途抓取（队列派发前跳过，不重复计预算）。 */
export function isArticleFetchInFlight(rawUrl: string): boolean {
  try {
    return inFlight.has(normalizeUrl(rawUrl));
  } catch {
    return false;
  }
}
