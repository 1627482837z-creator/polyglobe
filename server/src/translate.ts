import { createHash, createHmac } from "node:crypto";
import { and, eq, inArray, lt } from "drizzle-orm";
import { db, sqliteDb } from "./db";
import { normalizeUrl } from "./rss";
import { decodeEntities } from "./decodeEntities";
import { normalizeParagraphs } from "./htmlNormalize";
import { cleanReaderParagraphs, stripTemplateMarkers } from "./readerText";
import { ARTICLE_PARSER_VERSION, isCodeJunk } from "./article";
import { articleTranslations, translations } from "./schema";
import { googleGateway } from "./translateGateway";
import {
  fetchTextViaProxyDetailed,
  invalidateProxyCache,
  ProxyHttpError,
  resolveProxyConfig,
  type ProxyConfig,
} from "./proxyFetch";

export { resetGoogleGatewayForTests } from "./translateGateway";

/**
 * 翻译提供方抽象（链式 fallback）。
 *
 * 标题链路（auto 时，按顺序逐个尝试，成功即停，失败留给下一家）：
 *   LLM（有 TRANSLATION_API_KEY 时） > Google 免费 > MyMemory 免费 > 阿里云官方（保底） > 火山官方（保底） > Azure 官方（保底） > 回原文
 *   国内保底顺序 2026-12-23 调整：阿里云本地实测通过排前；火山至今用量
 *   为 0、从未实测通过，排后且短超时+失败冷却，不挡阿里云兜底。
 *   境外提供方（LLM/Google/MyMemory/Azure）本地有代理时走 proxyFetch
 *   CONNECT 隧道（与新闻抓取同一代理识别与缓存），无代理（线上）直连
 *   不变；国内提供方（阿里云/火山）始终直连。隧道失败进入冷却，
 *   境外提供方快速失败落到国内保底，不等长超时。
 * - Google：免 key 非官方接口 translate.googleapis.com/translate_a/single?client=gtx，
 *   无 SLA、可能被反爬拦（本机实测：即使带浏览器 UA 也回 Sorry 页面）。
 *   失败不抛错，只返回 null，交给下一家。
 * - MyMemory：原有免费免 key（匿名约 5000 字符/天/IP，超限后诚实降级为原文）。
 * - 火山：官方机器翻译 TranslateText，每月前 200 万字符免费、超出后付费；
 *   需 TRANSLATION_VOLC_ACCESS_KEY_ID + TRANSLATION_VOLC_SECRET_ACCESS_KEY，
 *   没配 key 自动跳过；本地月度记账到 180 万字符（免费额 90%）硬停，
 *   绝不超额扣费（2026-12-19 Ethan 授权接入，子用户 xiaodi 仅翻译权限）。
 * - 阿里云：官方机器翻译通用版 TranslateGeneral，每月前 100 万字符免费、
 *   超出后付费；需 TRANSLATION_ALIYUN_ACCESS_KEY_ID +
 *   TRANSLATION_ALIYUN_ACCESS_KEY_SECRET，没配 key 自动跳过；本地月度记账
 *   到 90 万字符（免费额 90%）硬停，绝不超额扣费（2026-12-19 Ethan 授权
 *   再加一层兜底）。
 * - Azure：官方 Microsoft Translator，F0 免费层每月 200 万字符，
 *   需 TRANSLATION_AZURE_KEY + TRANSLATION_AZURE_REGION；没配 key 时自动跳过，
 *   配了就是最后一道保底——前面全挂了才烧它的额度。
 * - 微软 Edge 免费（edge.microsoft.com/translate/auth）：已死，2026-08 实测
 *   直连和走代理都返回 404，故不进链路；微软路线由 Azure 官方接口替代。
 * - LLM：可选，TRANSLATION_API_KEY 设置后走 OpenAI 兼容接口。
 *
 * 正文自动模式优先 Google，再由已配置的其他服务补译。
 * 始终遵守原项目语义：批次 1:1 校验失败回原文、不缓存；
 * 不支持的语言诚实报错；全部提供方失败时逐条回原文（ok=false，不缓存）。
 */

/**
 * 正文翻译输入上限（2026-12-13 与提取口径对齐）：提取层最多给
 * 60 段（article.ts cleanTextParagraphs），CBS 长篇实测 60 段
 * 21569 字，旧的 20000 字硬限把提取放行的正文在翻译门口拒掉，
 * 且未进翻译链。60000 字约 150 个 400 字块、阿里云并发 10，正常长文
 * 量级可覆盖；超限仍诚实 400，不无限放行烧免费额度。
 */
export const MAX_ARTICLE_PARAGRAPHS = 60;
export const MAX_ARTICLE_TRANSLATE_CHARS = 60000;

/** 正文翻译输入校验：合法返回 null，否则返回诚实错误文案。 */
export function validateArticleTranslateInput(
  paragraphs: unknown,
): string | null {
  // 返回 null 时 paragraphs 必为 string[]（调用方据此窄化）
  if (!Array.isArray(paragraphs) || paragraphs.length === 0)
    return "paragraphs 为空";
  if (paragraphs.length > MAX_ARTICLE_PARAGRAPHS)
    return `单次最多翻译 ${MAX_ARTICLE_PARAGRAPHS} 段正文`;
  if (paragraphs.some((p) => typeof p !== "string"))
    return "paragraphs 须为字符串数组";
  const totalChars = paragraphs.reduce((n, p) => n + (p as string).length, 0);
  if (totalChars > MAX_ARTICLE_TRANSLATE_CHARS)
    return `正文过长（超过 ${MAX_ARTICLE_TRANSLATE_CHARS} 字），不翻译`;
  return null;
}

/** 下拉框提供的目标语言（2026-12-11 收窄：只支持中文和英语）。 */
export const SUPPORTED_LANGS = [
  { code: "zh-Hans", name: "简体中文" },
  { code: "en", name: "English" },
] as const;

export type SupportedLang = (typeof SUPPORTED_LANGS)[number]["code"];

/**
 * 已知不支持的语言：后端拒绝，诚实报错，不假装译了。
 * 2026-12-11 收窄后，原 17 种里的其余 15 种也进这里，文案明确说
 * 是已下线、不是未知语言；hi/fa/ur/mn 本就未支持，保留原口径。
 * 注意：这里只限制目标语言（targetLang）。源语言（sourceLang）
 * 仍可以是任意频道语言（如日语新闻译成英文），不受此限。
 */
export const UNSUPPORTED_LANGS: Record<string, string> = {
  hi: "印地语（hi）暂不支持翻译",
  fa: "波斯语（fa）暂不支持翻译",
  ur: "乌尔都语（ur）暂不支持翻译",
  mn: "蒙古语（mn）暂不支持翻译",
  zh: "请使用 zh-Hans（简体中文），zh 不被接受",
  "zh-CN": "请使用 zh-Hans（简体中文），zh-CN 不被接受",
  ja: "日语（ja）已下线，仅支持中文（zh-Hans）和英语（en）",
  ko: "韩语（ko）已下线，仅支持中文（zh-Hans）和英语（en）",
  es: "西班牙语（es）已下线，仅支持中文（zh-Hans）和英语（en）",
  fr: "法语（fr）已下线，仅支持中文（zh-Hans）和英语（en）",
  de: "德语（de）已下线，仅支持中文（zh-Hans）和英语（en）",
  it: "意大利语（it）已下线，仅支持中文（zh-Hans）和英语（en）",
  pt: "葡萄牙语（pt）已下线，仅支持中文（zh-Hans）和英语（en）",
  ru: "俄语（ru）已下线，仅支持中文（zh-Hans）和英语（en）",
  ar: "阿拉伯语（ar）已下线，仅支持中文（zh-Hans）和英语（en）",
  tr: "土耳其语（tr）已下线，仅支持中文（zh-Hans）和英语（en）",
  th: "泰语（th）已下线，仅支持中文（zh-Hans）和英语（en）",
  vi: "越南语（vi）已下线，仅支持中文（zh-Hans）和英语（en）",
  id: "印尼语（id）已下线，仅支持中文（zh-Hans）和英语（en）",
  pl: "波兰语（pl）已下线，仅支持中文（zh-Hans）和英语（en）",
  uk: "乌克兰语（uk）已下线，仅支持中文（zh-Hans）和英语（en）",
};

export class UnsupportedLanguageError extends Error {
  constructor(lang: string) {
    super(
      UNSUPPORTED_LANGS[lang] ??
        `语言 ${lang} 不在支持列表中（仅支持 ${SUPPORTED_LANGS.map((l) => l.code).join("、")}）`,
    );
    this.name = "UnsupportedLanguageError";
  }
}

export function isSupportedLang(lang: string): lang is SupportedLang {
  return SUPPORTED_LANGS.some((l) => l.code === lang);
}

/** 标题的稳定缓存键：取 URL 的 SHA-256 前 24 位。 */
export function itemKey(channelId: string, url: string, title: string, lang = "en"): string {
  const content = JSON.stringify([url, decodeEntities(title), translationSource(title, lang, channelId)]);
  return channelId + ":" + createHash("sha256").update(content).digest("hex").slice(0, 24);
}

// Override English defaults only for high-confidence mixed-feed scripts.
export function translationSource(text: string, declared: string, channelId?: string): string {
  if (declared !== "en") return declared;
  const sample = text.slice(0, 2048);
  const letters = sample.match(/\p{L}/gu)?.length ?? 0;
  const dominant = (re: RegExp) => (sample.match(re)?.length ?? 0) >= Math.max(5, letters * .65);
  if (!/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(sample) && dominant(/\p{Script=Han}/gu)) return "zh-Hans";
  if (dominant(/\p{Script=Arabic}/gu)) {
    if (channelId === "ir" || /[پچژگ]/.test(sample)) return "fa";
  }
  return declared;
}

/** MyMemory / Google 用的语言代码映射。 */
function myMemoryLang(code: string): string {
  return code === "zh-Hans" ? "zh-CN" : code;
}

function googleLang(code: string): string {
  return code === "zh-Hans" ? "zh-CN" : code;
}

/** Azure 直接接受 zh-Hans，其余与项目代码一致。 */
function azureLang(code: string): string {
  return code;
}

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** MyMemory 报错文案：出现在 translatedText 里时必须当作失败，不能展示或缓存。 */
const TRANSLATION_ERROR_TEXT =
  /MYMEMORY WARNING|PLEASE SELECT TWO DISTINCT LANGUAGES|QUERY LENGTH LIMIT EXCEEDED/i;

function isTranslationErrorText(text: string): boolean {
  return TRANSLATION_ERROR_TEXT.test(text);
}


/**
 * 译文质量校验（2026-12-11 修复缓存污染）。
 *
 * 背景：BBC 波斯语正文经免费接口返回了满篇重复的“巴扎尔/巴德/巴里”
 * 夹杂俄文/孟加拉文片段的垃圾译文，旧校验只查非空与错误文案，
 * 把它判成功、写缓存、计入成功率，之后再点永远读缓存。
 *
 * 这里只拦明显垃圾，不做语言学判断，阈值宁可宽松：
 * - 异常文字系统占比过高（如中文译文里大段西里尔/阿拉伯/希伯来文）
 * - 目标文字占比过低（长文本译成中文却几乎没有汉字）
 * - 字符 n-gram 重复率过高 / 同字连排 / 同词刷屏（接口复读机）
 * - 长度与原文严重不成比例、整段原样返回原文、替换符乱码
 * 短标题（<40 字）基本只查文字系统，避免误杀人名、比分、城市列表
 * 这类天然重复的合法标题。校验不过 = 该提供方失败，留给下一家；
 * 全部不过 = 诚实回原文（ok=false），不写缓存、不计成功。
 */
const SCRIPT_PATTERNS: [string, RegExp][] = [
  ["Han", /\p{Script=Han}/u],
  ["Latin", /\p{Script=Latin}/u],
  ["Cyrillic", /\p{Script=Cyrillic}/u],
  ["Arabic", /\p{Script=Arabic}/u],
  ["Hebrew", /\p{Script=Hebrew}/u],
  ["Bengali", /\p{Script=Bengali}/u],
  ["Devanagari", /\p{Script=Devanagari}/u],
  ["Thai", /\p{Script=Thai}/u],
  ["Hangul", /\p{Script=Hangul}/u],
  ["Hiragana", /\p{Script=Hiragana}/u],
  ["Katakana", /\p{Script=Katakana}/u],
  ["Greek", /\p{Script=Greek}/u],
  ["Armenian", /\p{Script=Armenian}/u],
  ["Georgian", /\p{Script=Georgian}/u],
];
const LETTER = /\p{L}/u;

export function isPlausibleTranslation(
  source: string,
  translated: string,
  targetLang: string,
): boolean {
  const text = translated.trim();
  if (!text || isTranslationErrorText(text)) return false;
  // 替换符/控制字符是解码或接口乱码的明确信号
  if ((text.match(/\uFFFD/g) ?? []).length >= 3) return false;

  const letters = [...text].filter((c) => LETTER.test(c));
  const sourceLetters = [...source].filter((c) => LETTER.test(c)).length;
  if (letters.length === 0) {
    // 纯数字/符号（如比分、日期）原样返回是合法的
    return sourceLetters === 0;
  }
  const scriptCount = new Map<string, number>();
  for (const c of letters) {
    for (const [name, re] of SCRIPT_PATTERNS) {
      if (re.test(c)) {
        scriptCount.set(name, (scriptCount.get(name) ?? 0) + 1);
        break;
      }
    }
  }
  const han = scriptCount.get("Han") ?? 0;
  const latin = scriptCount.get("Latin") ?? 0;
  const expected = targetLang === "zh-Hans" ? han + latin : latin;
  const unexpected = letters.length - expected;
  // 中文译文可含英文人名/品牌，英文译文应以拉丁字母为主；
  // 其它文字系统成段出现说明接口串话或没翻。
  if (unexpected >= 8 && unexpected / letters.length > 0.12) return false;
  if (letters.length >= 30 && sourceLetters >= 40) {
    if (targetLang === "zh-Hans" && han / letters.length < 0.2) return false;
    if (targetLang === "en" && latin / letters.length < 0.7) return false;
  }

  const normalize = (t: string) =>
    [...t.toLowerCase()].filter((c) => LETTER.test(c)).join("");
  const norm = normalize(text);
  const normSource = normalize(source);
  // 长文本整段原样返回 = 没翻（短专名原样保留不算）
  if (normSource.length >= 20 && norm === normSource) return false;
  // 长度严重不成比例：截断残篇或复读膨胀
  if (sourceLetters >= 50) {
    const ratio = text.length / Math.max(1, source.trim().length);
    // 方向相关上限：中文源 → 拉丁文目标正常膨胀 3–4.5 倍（每汉字约
    // 2–3 个英文字母加空格），旧的 3.5 上限卡住的正是正常译文
    // （2026-12-11 央视中→英误杀），先放宽到 5.0，仍不够：2026-12-11
    // 线上实测 Google 真实中→英比值 4.59 / 4.78 / 4.83 / 4.94，定位到
    // 的第 5 段（94 字密集引文）两半实测 5.54 / 5.02、合起来约 5.31，
    // 忠实的中等啰嗦译文 6.37——5.0 仍卡正常译文。现放宽到 6.5：
    // 覆盖实测真实分布 + 忠实啰嗦渲染，>6.5 的离谱膨胀仍拦；复读
    // 垃圾另由三元组/同词刷屏检查拦，不靠比值兜底。
    // 其它方向（英→中译文变短、同系语言）保持 3.5。
    const sourceHan = [...source].filter((c) => /\p{Script=Han}/u.test(c)).length;
    const maxRatio =
      sourceHan / Math.max(1, sourceLetters) > 0.5 && targetLang !== "zh-Hans" ? 6.5 : 3.5;
    if (ratio > maxRatio || ratio < 0.1) return false;
  }
  if (sourceLetters >= 100 && letters.length < sourceLetters * 0.08) return false;

  // 同字连排（巴巴巴巴…/и и и и…）：合法文本极少连排 10 个同字
  if (/(.)\1{9,}/u.test(norm)) return false;

  if (norm.length >= 40) {
    // 词级刷屏（按分隔符切词的语言/带顿号分隔的垃圾译文）
    const tokens = text
      .toLowerCase()
      .split(/[^\p{L}]+/u)
      .filter((t) => t.length >= 2);
    if (tokens.length >= 15) {
      const freq = new Map<string, number>();
      for (const t of tokens) freq.set(t, (freq.get(t) ?? 0) + 1);
      const top = Math.max(...freq.values());
      if (top >= 10 && top / tokens.length >= 0.3) return false;
    }
    // 字符三元组复读：如“巴扎尔”在一段里出现十几次
    const trigrams = new Map<string, number>();
    for (let i = 0; i + 3 <= norm.length; i++) {
      const g = norm.slice(i, i + 3);
      trigrams.set(g, (trigrams.get(g) ?? 0) + 1);
    }
    const topTrigram = Math.max(...trigrams.values());
    if (topTrigram >= 10 && (topTrigram * 3) / norm.length >= 0.2) return false;
  }
  // 二元组多样性：只对中文目标生效。正常中文段落 distinct/total 多在
  // 0.6 以上，复读垃圾会跌到 0.4 以下；同时要求最高频二元组确实刷屏，
  // 避免误杀主题词集中的合法段落。拉丁文目标跳过这一条：拉丁字母的
  // 二元组最多只有 26×26=676 种，任何稍长的正常英文比值都必然往 0.3
  // 附近走（实测正常英文长译文 0.335），不是复读（2026-12-11 误杀）。
  // 英文复读仍由上面的三元组复读与同词刷屏检查拦。
  if (norm.length >= 50 && targetLang === "zh-Hans") {
    const bigrams = new Map<string, number>();
    for (let i = 0; i + 2 <= norm.length; i++) {
      const g = norm.slice(i, i + 2);
      bigrams.set(g, (bigrams.get(g) ?? 0) + 1);
    }
    const total = norm.length - 1;
    const topBigram = Math.max(...bigrams.values());
    if (bigrams.size / total < 0.4 && topBigram >= 8) return false;
  }
  return true;
}

/**
 * 不可翻译段判定（2026-12-11 代码段透传）：正文提取漏进来的 JS/CSS/
 * 播放器代码段不是自然语言，不该进翻译。
 *
 * 漏网原因（0cfc447 那批“文章乱码杂质修复”只拦住了有代码语句形态
 * 的段）：央视视频代码段 `[!--begin:htmlVideoCode--]90598b…newPlayer
 * [!--end:htmlVideoCode--` 是纯文本参数串，不在 <script> 标签里，
 * 没有 var/function/window./分号等代码语句特征，isCodeJunk 打分 0，
 * 于是原样进了正文；Google 再原样返回，质量校验按“整段原样返回 =
 * 没翻”拦掉，而正文翻译全有或全无，一段拦住整篇就挂。
 *
 * 修法选在 translateArticle 入口透传而不在提取层再加滤（报告里写清
 * 理由）：提取层改动会影响阅读弹窗展示（误判会直接丢段落），而翻译
 * 入口透传只影响译文——代码段在译文里原样保留，正文段照常翻；且
 * 与来源/标记形状无关，以后换个标记漏进来同样兜底。
 * 判定要保守：正常引文/数字段不能误判——只有强标记或 isCodeJunk
 * 的多特征组合才算（科技正文讨论 window 等单特征不算，见 article.test.ts）。
 */
const UNTRANSLATABLE_MARKERS: RegExp[] = [
  /\[!--(begin|end):/i, // 央视视频/音频代码段 [!--begin:htmlVideoCode--]
  /<!--(begin|end):/i, // 同上，未被 stripTags 剥掉的原始形态
  /htmlVideoCode|htmlAudioCode/i, // 央视播放器代码段关键字
];

export function isUntranslatableSegment(t: string): boolean {
  if (!t.trim()) return false;
  for (const re of UNTRANSLATABLE_MARKERS) if (re.test(t)) return true;
  return isCodeJunk(t);
}

/**
 * 推文嵌入段透传（2026-12-20 SA Rugby 橄榄球文翻译失败修复）。
 *
 * 正文提取把嵌入推文拆成多段混进正文：合并段（配文 + 📺 Stream
 * #标签 + 两条 t.co 链接）、配文复述段、Stream 链接段、署名日期行
 * （— SuperSport Rugby (@SSRugby) December 19, 2026），22 段里占
 * 9 段。这类段翻译引擎基本原样保留，译文汉字占比跌破质量校验红线，
 * 四家 provider 全被拦下，正文全有或全无整篇回原文。
 *
 * 修法与代码段透传同理：只在翻译入口跳过，原文展示不变，校验阈值
 * 不动。判定保守：
 * - 强标记段：署名日期行；或含 t.co 链接且整段不长（≤320 字，
 *   推文配文量级）——长正文段引用 t.co 不整段跳，只剥链接（见
 *   translateArticle 的 cleanParas）；
 * - 配文复述段：与邻近（±3 段内）强标记段互为子串的短段，是提取
 *   把同一条推文拆开的复述，一并透传；
 * - 正常正文含 @handle / 普通链接 / 话题标签不触发：没有 t.co、
 *   不是署名行、也不与强标记段重复，就照常翻译。
 */
const TWEET_ATTRIBUTION =
  /^[—–-]\s*.{1,60}\(@[A-Za-z0-9_]{1,30}\)\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s*\d{4}\s*$/;
const TCO_LINK = /https?:\/\/t\.co\/\S+/i;

export function isTweetEmbedSegment(t: string): boolean {
  const text = t.trim();
  if (!text) return false;
  if (TWEET_ATTRIBUTION.test(text)) return true;
  return text.length <= 320 && TCO_LINK.test(text);
}

/** 找出全部推文嵌入段下标：强标记段 + 邻近的配文复述段。 */
export function tweetEmbedIndexes(paragraphs: string[]): Set<number> {
  const strong = paragraphs.flatMap((p, i) =>
    isTweetEmbedSegment(p) ? [i] : [],
  );
  const out = new Set(strong);
  const norm = (t: string) =>
    t.toLowerCase().replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim();
  for (const i of strong) {
    const base = norm(paragraphs[i]);
    if (!base) continue;
    for (let j = Math.max(0, i - 3); j <= Math.min(paragraphs.length - 1, i + 3); j++) {
      if (out.has(j)) continue;
      const other = norm(paragraphs[j]);
      // 复述段是强标记段的子串（配文被拆出单列），或反之；短段才算，
      // 长正文段即使与推文配文有重叠也不误伤。
      if (
        other.length >= 8 &&
        paragraphs[j].trim().length <= 120 &&
        (base.includes(other) || other.includes(base))
      ) {
        out.add(j);
      }
    }
  }
  return out;
}

/**
 * 段内强代码形态剥离（2026-12-12 PPTV 正文翻译失败修复）。
 *
 * 整段代码已有 isUntranslatableSegment 透传，但广告 JS 混进正文段
 * 中间时整段判定不成立：PPTV 泰文段中段嵌
 * `if(typeof runGoogleAds!=='undefined'){...googletag.cmd.push(...)}`，
 * 切块后含代码的一块拉丁字母占 71%，Google/MyMemory 译文保留代码
 * 后汉字占比跌破红线双双被质量校验拦下，正文全有或全无整篇回原文。
 * 服务端 warning 本是“质量校验未通过”，与额度/超时/缓存无关。
 *
 * 修法：切块前只从“翻译输入”里剥掉强代码形态的连续片段，原文
 * 展示不变（阅读弹窗原文仍是抓取到的段落，译文里不再带广告代码）。
 * 不放宽防垃圾阈值：汉字占比校验不做“扣除原文拉丁份额”——英文源
 * 文章拉丁占比近 100%，扣除等于废掉近无汉字拦截；剥离已治根因。
 *
 * 保守判定，防误删正常正文中的专名/数字/英文引文：
 * - 起点必须是强代码形态（typeof 守卫、var/let/const 赋值、
 *   function 定义、IIFE、window/document/googletag 调用或赋值、
 *   *.cmd.push(function)），普通英文句子/引文不触发；
 * - 片段按括号配平扫描（引号内不计），在语句边界结束；
 * - 片段须 ≥40 字且命中 ≥2 类代码特征，单特征（如科技正文引用
 *   一句 window.location 赋值）不剥；
 * - 片段内引号外出现 >24 个非拉丁字母（泰/汉等自然语言）即放弃
 *   剥离——代码里不会夹整句正文，夹了说明扫描越界进正文了。
 */
const INLINE_CODE_START =
  /\bif\s*\(\s*typeof\s+[\w$]+|\b(?:var|let|const)\s+[\w$]+\s*=|\bfunction\s+[\w$]+\s*\([^)]*\)\s*\{|\(function\s*\(|\b(?:window|document|googletag)(?:\.[\w$]+)+\s*(?:=|\()|[\w$]+(?:\.[\w$]+)*\.cmd\.push\s*\(\s*function/g;

const INLINE_CODE_FEATURES: RegExp[] = [
  /\btypeof\s+[\w$]+\s*!==?/,
  /\b(?:var|let|const)\s+[\w$]+\s*=/,
  /\bfunction\s*[\w$]*\s*\([^)]*\)\s*\{/,
  /\b(?:window|document|googletag)\.[\w$]+/,
  /[\w$]+\.cmd\.push\s*\(/,
  /=>\s*\{/,
  /\baddEventListener\s*\(|\bquerySelector(?:All)?\s*\(/,
  /!==|===/,
  /;\s*(?:var|let|const|if|for|return|window|document|function)\b/,
  /[\w$]+\s*:\s*["'][^"']*["']\s*[,}]/,
];

/** 代码片段之后紧跟的仍是代码语句（连续多条语句一起剥）。 */
const INLINE_CODE_CONTINUATION =
  /^(?:else\b|if\s*\(\s*typeof\s+[\w$]+|(?:var|let|const)\s+[\w$]+\s*=|function\s+[\w$]+\s*\(|\(function\s*\(|(?:window|document|googletag)(?:\.[\w$]+)+\s*(?:=|\()|[\w$]+(?:\.[\w$]+)*\()/;

/**
 * 从强代码起点扫描片段终点（括号配平、引号内不计）。
 * 返回终点下标（不含），扫描越界进自然语言或括号不配平返回 null。
 */
function scanInlineCodeSpan(text: string, start: number): number | null {
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let sawBrace = false;
  let quote: string | null = null;
  let nonLatinLetters = 0;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      continue;
    }
    if (/\p{L}/u.test(c) && !/\p{Script=Latin}/u.test(c)) {
      // 引号外的泰/汉等自然语言字母：代码片段里不该成句出现
      if (++nonLatinLetters > 24) return null;
    }
    if (c === "{") {
      brace++;
      sawBrace = true;
    } else if (c === "}") brace--;
    else if (c === "(") paren++;
    else if (c === ")") paren--;
    else if (c === "[") bracket++;
    else if (c === "]") bracket--;
    if (brace < 0 || paren < 0 || bracket < 0) {
      // 撞上不属于本片段的闭合符：片段在此之前结束（须已配平过）
      return sawBrace || i > start ? i : null;
    }
    if (brace === 0 && paren === 0 && bracket === 0) {
      if (c === ";") {
        const rest = text.slice(i + 1).trimStart();
        if (!INLINE_CODE_CONTINUATION.test(rest)) return i + 1;
      } else if (c === "}" && sawBrace) {
        const rest = text.slice(i + 1).trimStart();
        // } 后接 else/;/./) 说明语句还没完，继续扫；接正文则到此结束
        if (!/^(?:else\b|[;.)])/.test(rest) && !INLINE_CODE_CONTINUATION.test(rest)) {
          return i + 1;
        }
      }
    }
  }
  // 扫到段尾：括号配平才算完整片段，不配平宁可不剥
  return brace === 0 && paren === 0 && bracket === 0 && !quote
    ? text.length
    : null;
}

export function stripInlineCodeJunk(text: string): string {
  let out = text;
  // 连排 ≥2 条 CSS 规则是样式表残留；单条规则可能是正文讨论，保留
  out = out.replace(
    /(?:[.#][a-zA-Z][\w-]*[^{}]*\{[^}]*:[^}]*\}\s*){2,}/g,
    " ",
  );
  let result = "";
  let cursor = 0;
  INLINE_CODE_START.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INLINE_CODE_START.exec(out)) !== null) {
    const start = m.index;
    if (start < cursor) continue;
    const end = scanInlineCodeSpan(out, start);
    if (end === null || end - start < 40) continue;
    const span = out.slice(start, end);
    const features = INLINE_CODE_FEATURES.filter((re) => re.test(span)).length;
    if (features < 2) continue;
    result += out.slice(cursor, start) + " ";
    cursor = end;
    INLINE_CODE_START.lastIndex = end;
  }
  if (cursor === 0) return out;
  result += out.slice(cursor);
  return result.replace(/\s{2,}/g, " ").trim();
}

/** 比较两种语言是否相同（zh / zh-Hans / zh-CN 视为同一种）。 */
function sameLang(a: string, b: string): boolean {
  const norm = (c: string) => (c === "zh-Hans" || c === "zh" ? "zh-CN" : c);
  return norm(a) === norm(b);
}

/**
 * 境外翻译提供方统一传输（2026-12-23 本地翻译走隧道）：
 * - 本地识别到代理（显式 RSS_PROXY_URL/HTTPS_PROXY 或自动识别，与新闻
 *   抓取共用 resolveProxyConfig 的缓存）时，经 CONNECT 隧道发送，
 *   method/body/headers 原样透传（含 Authorization，不落任何日志）。
 * - 无代理（线上 Railway）走直连 fetch，行为与改前一致；代理识别结果
 *   带缓存，不逐请求探测。
 * - 隧道本身失败（连不上代理/CONNECT 被拒/TLS/超时）：进入 60 秒冷却，
 *   冷却期内境外提供方直接快速失败，链路落到阿里云/火山直连保底，
 *   不像旧直连那样每家等 15-60 秒超时；同时失效代理缓存，冷却后
 *   重新识别（代理软件可能刚打开/换端口）。目标站返回的 HTTP 错误
 *   （429/403/5xx 等）不是隧道故障，原样返回状态码，不触发冷却。
 * - 隧道超时比直连短：本地代理节点不稳时快速降级优先于等结果。
 */
export type OverseasFetchResult = { status: number; text: string };
type TranslateTransportDeps = {
  resolveProxy: () => Promise<ProxyConfig | null>;
  tunnelFetch: (
    url: string,
    proxy: ProxyConfig,
    timeoutMs: number,
    opts: { method: "GET" | "POST"; body?: string; headers?: Record<string, string> },
  ) => Promise<{ text: string }>;
};
const realTransportDeps: TranslateTransportDeps = {
  resolveProxy: resolveProxyConfig,
  tunnelFetch: (url, proxy, timeoutMs, opts) =>
    fetchTextViaProxyDetailed(url, proxy, timeoutMs, opts),
};
let transportDeps: TranslateTransportDeps = realTransportDeps;
let tunnelDownUntil = 0;
/** 火山失败冷却截止时刻（见 translateBatchViaVolc）。 */
let volcDownUntil = 0;
const TUNNEL_DOWN_COOLDOWN_MS = 60_000;

/** 测试注入隧道传输与重置提供方冷却状态；传 null 恢复真实传输。 */
export function setTranslateTransportForTests(
  deps: TranslateTransportDeps | null,
): void {
  transportDeps = deps ?? realTransportDeps;
  tunnelDownUntil = 0;
  volcDownUntil = 0;
}

async function overseasFetch(
  url: string,
  opts: {
    method?: "GET" | "POST";
    headers?: Record<string, string>;
    body?: string;
    /** 直连超时（线上口径，保持改前数值） */
    timeoutMs: number;
    /** 隧道超时（本地口径，更短，快速降级） */
    tunnelTimeoutMs: number;
  },
): Promise<OverseasFetchResult | null> {
  if (Date.now() < tunnelDownUntil) return null; // 隧道冷却中：快速失败
  const proxy = await transportDeps.resolveProxy().catch(() => null);
  if (proxy) {
    try {
      const { text } = await transportDeps.tunnelFetch(
        url,
        proxy,
        opts.tunnelTimeoutMs,
        { method: opts.method ?? "GET", body: opts.body, headers: opts.headers },
      );
      return { status: 200, text };
    } catch (err) {
      if (err instanceof ProxyHttpError) {
        return { status: err.status, text: err.responsePrefix };
      }
      tunnelDownUntil = Date.now() + TUNNEL_DOWN_COOLDOWN_MS;
      invalidateProxyCache();
      return null;
    }
  }
  const res = await fetch(url, {
    method: opts.method ?? "GET",
    headers: opts.headers,
    body: opts.body,
    signal: AbortSignal.timeout(opts.timeoutMs),
  }).catch(() => null);
  if (!res) return null;
  const text = await res.text().catch(() => "");
  return { status: res.status, text };
}

async function translateViaMyMemory(
  title: string,
  sourceLang: string,
  targetLang: string,
): Promise<string | null> {
  const params = new URLSearchParams({
    q: title,
    langpair: `${myMemoryLang(sourceLang)}|${myMemoryLang(targetLang)}`,
  });
  const email = process.env.TRANSLATION_EMAIL;
  // MyMemory 认的参数名是 de（不是 email）：带邮箱才从匿名 5000 升到约 50000 字符/天
  if (email) params.set("de", email);
  const res = await overseasFetch(
    `https://api.mymemory.translated.net/get?${params}`,
    { timeoutMs: 15_000, tunnelTimeoutMs: 10_000 },
  );
  if (!res || res.status < 200 || res.status >= 300) return null;
  let json: {
    responseData?: { translatedText?: string };
    quotaFinished?: boolean;
    responseStatus?: number;
  };
  try {
    json = JSON.parse(res.text) as typeof json;
  } catch {
    return null;
  }
  const text = json.responseData?.translatedText?.trim();
  if (!text) return null;
  if (json.responseStatus && json.responseStatus !== 200) return null;
  // MyMemory 会把错误文案放在 translatedText 里返回，必须识别为失败，
  // 否则错误文案会被当成译文展示甚至写入缓存（曾出现标题变成
  // "PLEASE SELECT TWO DISTINCT LANGUAGES" 的脏数据）。
  if (isTranslationErrorText(text)) return null;
  if (json.quotaFinished) return null;
  return text;
}

/** 解析 Google gtx 返回的嵌套数组：[[["译文","原文",...]],...] -> 拼接每段 [0]。 */
export function parseGoogleResponse(json: unknown): string | null {
  if (!Array.isArray(json) || !Array.isArray(json[0])) return null;
  const parts: string[] = [];
  for (const seg of json[0] as unknown[]) {
    if (Array.isArray(seg) && typeof seg[0] === "string" && seg[0].trim()) {
      parts.push(seg[0]);
    }
  }
  const text = parts.join("").trim();
  return text || null;
}

/**
 * Google 翻译统一经全局网关（translateGateway）：标题与正文共用
 * 并发 1 调度、间隔限速、429 指数冷却、403 熔断。冷却/队列过长时
 * 直接返回 null 走 MyMemory 等备用，绝不阻塞新闻管线；
 * 错误响应不进译文缓存（调用方质量校验与缓存口径不变）。
 */
async function translateViaGoogle(
  title: string,
  sourceLang: string,
  targetLang: string,
  failure?: (reason: string) => void,
): Promise<string | null> {
  return googleGateway.run(async () => {
    const params = new URLSearchParams({
      client: "gtx",
      sl: googleLang(sourceLang),
      tl: googleLang(targetLang),
      dt: "t",
      q: title,
    });
    const res = await overseasFetch(
      `https://translate.googleapis.com/translate_a/single?${params}`,
      {
        headers: { "User-Agent": BROWSER_UA, Accept: "*/*" },
        timeoutMs: 15_000,
        tunnelTimeoutMs: 12_000,
      },
    );
    if (!res) { failure?.("网络错误"); return { text: null, status: 0 }; }
    if (res.status < 200 || res.status >= 300) { failure?.("HTTP " + res.status); return { text: null, status: res.status }; }
    const text = res.text;
    // 被反爬时返回 Sorry HTML 页，不是 JSON：按 blocked 熔断处理
    if (!text.trimStart().startsWith("[")) {
      failure?.("响应格式异常");
      return { text: null, status: res.status, blocked: true };
    }
    try {
      return { text: parseGoogleResponse(JSON.parse(text) as unknown), status: res.status };
    } catch {
      failure?.("响应格式异常");
      return { text: null, status: res.status, blocked: true };
    }
  });
}

async function translateBatchViaLlm(
  titles: string[],
  sourceLang: string,
  targetLang: string,
): Promise<string[] | null> {
  const apiKey = process.env.TRANSLATION_API_KEY;
  const base = (process.env.TRANSLATION_API_BASE ?? "https://api.openai.com/v1").replace(/\/$/, "");
  const model = process.env.TRANSLATION_MODEL ?? "gpt-4o-mini";
  if (!apiKey) return null;
  const numbered = titles.map((t, i) => `${i + 1}. ${t}`).join("\n");
  const res = await overseasFetch(`${base}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [
        {
          role: "system",
          content:
            "You are a news headline translator. Translate each headline from the source language to the target language. Return ONLY a JSON array of translated strings, in the same order and with exactly the same number of items as the input. Do not add explanations.",
        },
        {
          role: "user",
          content: `Source language: ${sourceLang}\nTarget language: ${targetLang}\nHeadlines:\n${numbered}`,
        },
      ],
    }),
    timeoutMs: 60_000,
    tunnelTimeoutMs: 25_000,
  });
  if (!res || res.status < 200 || res.status >= 300) return null;
  let json: { choices?: { message?: { content?: string } }[] };
  try {
    json = JSON.parse(res.text) as typeof json;
  } catch {
    return null;
  }
  const content = json.choices?.[0]?.message?.content?.trim();
  if (!content) return null;
  try {
    const parsed = JSON.parse(content) as unknown;
    if (!Array.isArray(parsed)) return null;
    // 1:1 校验：数量必须一致，否则整批回原文、不缓存
    if (parsed.length !== titles.length) return null;
    if (parsed.some((x) => typeof x !== "string" || !x.trim())) return null;
    return parsed as string[];
  } catch {
    return null;
  }
}

/** Azure 是否配好了保底 key（key + region 缺一不可）。 */
export function isAzureConfigured(): boolean {
  return Boolean(
    process.env.TRANSLATION_AZURE_KEY?.trim() &&
      process.env.TRANSLATION_AZURE_REGION?.trim(),
  );
}

/**
 * Azure Translator 官方接口批量翻译（保底）。
 * 一次请求最多 20 条标题（Azure 单次上限 100 条文本/5 万字符，标题很短，20 条留足余量）。
 * 失败返回 null，调用方留给回原文，不写脏缓存。
 */
async function translateBatchViaAzure(
  titles: string[],
  sourceLang: string,
  targetLang: string,
): Promise<string[] | null> {
  const key = process.env.TRANSLATION_AZURE_KEY?.trim();
  const region = process.env.TRANSLATION_AZURE_REGION?.trim();
  if (!key || !region) return null;
  const endpoint = (
    process.env.TRANSLATION_AZURE_ENDPOINT ??
    "https://api.cognitive.microsofttranslator.com"
  ).replace(/\/$/, "");
  const params = new URLSearchParams({
    "api-version": "3.0",
    from: azureLang(sourceLang),
    to: azureLang(targetLang),
  });
  const res = await overseasFetch(`${endpoint}/translate?${params}`, {
    method: "POST",
    headers: {
      "Ocp-Apim-Subscription-Key": key,
      "Ocp-Apim-Subscription-Region": region,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(titles.map((t) => ({ Text: t }))),
    timeoutMs: 30_000,
    tunnelTimeoutMs: 15_000,
  });
  if (!res || res.status < 200 || res.status >= 300) return null;
  let json: { translations?: { text?: string }[] }[] | null;
  try {
    json = JSON.parse(res.text) as typeof json;
  } catch {
    return null;
  }
  if (!Array.isArray(json) || json.length !== titles.length) return null;
  const out: string[] = [];
  for (const item of json) {
    const text = item?.translations?.[0]?.text?.trim();
    if (!text) return null;
    out.push(text);
  }
  return out;
}

/** 火山是否配好了保底 key（Access Key ID + Secret 缺一不可）。 */
export function isVolcConfigured(): boolean {
  return Boolean(
    process.env.TRANSLATION_VOLC_ACCESS_KEY_ID?.trim() &&
      process.env.TRANSLATION_VOLC_SECRET_ACCESS_KEY?.trim(),
  );
}

/**
 * 火山语种代码映射（官方语言支持表，2026-12-19 核）：
 * 简体中文是 zh（不是 zh-Hans/zh-CN）；频道语种 en/ja/ko/ar/fa/th/it/es/
 * pt/fr/de/ru/uk/pl/tr/id/vi/hi/ur/mn 官方均支持全向互译（含蒙古语 mn）。
 * 表外语种返回 null，调用方诚实跳过该源，不发注定 -415 的请求。
 */
const VOLC_LANGS = new Set([
  "zh", "zh-Hant", "en", "ja", "ko", "ar", "fa", "th", "it", "es", "pt",
  "fr", "de", "ru", "uk", "pl", "tr", "id", "vi", "hi", "ur", "mn", "nl",
  "sv", "da", "nb", "no", "fi", "hu", "cs", "hr", "el", "he", "ro", "bg",
  "sr", "sk", "sl", "lt", "lv", "et", "ca", "ms", "tl", "bn", "ta", "te",
  "ml", "mr", "pa", "gu", "kn", "my", "km", "lo", "ka", "hy", "az", "kk",
  "ky", "tg", "tk", "uz", "ps", "ku", "ckb", "am", "sw", "so", "ha", "yo",
  "ig", "zu", "xh", "af", "sq", "bs", "mk", "cy", "gl", "eu",
]);
export function volcLang(code: string): string | null {
  if (code === "zh-Hans" || code === "zh-CN" || code === "zh") return "zh";
  return VOLC_LANGS.has(code) ? code : null;
}

/** 火山月度硬上限：免费额 200 万字符的 90%，到线停源绝不超额扣费。 */
export const VOLC_MONTHLY_CHAR_CAP = 1_800_000;

/** 计费自然月键（Asia/Shanghai，火山按自然月结算）。 */
export function volcMonthKey(now = Date.now()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(new Date(now));
  const y = parts.find((p) => p.type === "year")!.value;
  const m = parts.find((p) => p.type === "month")!.value;
  return `${y}-${m}`;
}

/**
 * 预留式记账：发请求前先把本批字符数原子记入当月账本，
 * 记不下（超硬上限）返回 false 整批跳过。请求失败也已记账——
 * 宁可少用免费额，不冒超额扣费风险。标题与正文共用同一账本，
 * 跨月新月份键自动从 0 开始。
 */
export function reserveProviderChars(
  provider: string,
  chars: number,
  cap: number,
  now = Date.now(),
): boolean {
  if (chars <= 0) return true;
  if (chars > cap) return false;
  const month = volcMonthKey(now);
  sqliteDb.exec(
    `CREATE TABLE IF NOT EXISTS translation_usage (
       provider TEXT NOT NULL, month TEXT NOT NULL,
       chars INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
       PRIMARY KEY (provider, month))`,
  );
  const tx = sqliteDb.transaction(() => {
    sqliteDb
      .query(
        "INSERT OR IGNORE INTO translation_usage (provider, month, chars, updated_at) VALUES (?, ?, 0, ?)",
      )
      .run(provider, month, now);
    const r = sqliteDb
      .query(
        `UPDATE translation_usage SET chars = chars + ?, updated_at = ?
         WHERE provider = ? AND month = ? AND chars + ? <= ?`,
      )
      .run(chars, now, provider, month, chars, cap);
    return r.changes > 0;
  });
  return tx();
}

export function reserveVolcChars(chars: number, now = Date.now()): boolean {
  return reserveProviderChars("volcengine", chars, VOLC_MONTHLY_CHAR_CAP, now);
}

/**
 * 火山 OpenAPI 签名 V4（HMAC-SHA256，官方鉴权签名文档）：
 * CanonicalRequest → StringToSign → 派生 signing key → Authorization。
 * 导出供单元测试用固定向量验证。
 */
export function signVolcRequest(opts: {
  accessKeyId: string;
  secretAccessKey: string;
  host: string;
  query: string;
  body: string;
  date: Date;
}): { authorization: string; xDate: string } {
  const xDate = opts.date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const shortDate = xDate.slice(0, 8);
  const region = "cn-north-1";
  const service = "translate";
  const signedHeaders = "content-type;host;x-date";
  const canonicalHeaders =
    `content-type:application/json\n` +
    `host:${opts.host}\n` +
    `x-date:${xDate}\n`;
  const payloadHash = createHash("sha256").update(opts.body).digest("hex");
  const canonicalRequest = [
    "POST",
    "/",
    opts.query,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");
  const scope = `${shortDate}/${region}/${service}/request`;
  const stringToSign = [
    "HMAC-SHA256",
    xDate,
    scope,
    createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");
  const hmac = (key: string | Buffer, data: string) =>
    createHmac("sha256", key).update(data).digest();
  const kDate = hmac(opts.secretAccessKey, shortDate);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, "request");
  const signature = createHmac("sha256", kSigning)
    .update(stringToSign)
    .digest("hex");
  return {
    xDate,
    authorization:
      `HMAC-SHA256 Credential=${opts.accessKeyId}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

/**
 * 火山机器翻译批量翻译（保底，直连不走隧道）。官方限制：单批 ≤16 条、
 * 总长 ≤5000 字符，内部按双限分批；任一批失败整批返回 null 留给下一家
 * （已记账字符不退，见 reserveVolcChars）。错误响应
 * （ResponseMetadata.Error）不当译文。
 * 2026-12-23：火山至今用量为 0、从未实测通过，超时 30s→8s 且失败后
 * 冷却 10 分钟直接跳过，不让未验证的保底反复拖慢链路；阿里云已排到
 * 火山前面先行兜底。月度硬上限 180 万与记账不变。
 */
async function translateBatchViaVolc(
  texts: string[],
  sourceLang: string,
  targetLang: string,
): Promise<string[] | null> {
  const accessKeyId = process.env.TRANSLATION_VOLC_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.TRANSLATION_VOLC_SECRET_ACCESS_KEY?.trim();
  if (!accessKeyId || !secretAccessKey) return null;
  if (Date.now() < volcDownUntil) return null; // 失败冷却中：快速跳过
  const fail = (): null => {
    volcDownUntil = Date.now() + 10 * 60_000;
    return null;
  };
  const src = volcLang(sourceLang);
  const tgt = volcLang(targetLang);
  if (!src || !tgt) return null;
  const host = "translate.volcengineapi.com";
  const query = "Action=TranslateText&Version=2020-06-01";
  const out: string[] = [];
  let batch: string[] = [];
  let batchChars = 0;
  const batches: string[][] = [];
  for (const t of texts) {
    if (batch.length >= 16 || (batch.length > 0 && batchChars + t.length > 5000)) {
      batches.push(batch);
      batch = [];
      batchChars = 0;
    }
    batch.push(t);
    batchChars += t.length;
  }
  if (batch.length > 0) batches.push(batch);
  for (const b of batches) {
    const chars = b.reduce((n, t) => n + t.length, 0);
    if (!reserveVolcChars(chars)) return null;
    const body = JSON.stringify({
      SourceLanguage: src,
      TargetLanguage: tgt,
      TextList: b,
    });
    const { authorization, xDate } = signVolcRequest({
      accessKeyId,
      secretAccessKey,
      host,
      query,
      body,
      date: new Date(),
    });
    const res = await fetch(`https://${host}/?${query}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Host: host,
        "X-Date": xDate,
        Authorization: authorization,
      },
      body,
      signal: AbortSignal.timeout(8_000),
    }).catch(() => null);
    if (!res || !res.ok) return fail();
    const json = (await res.json().catch(() => null)) as {
      TranslationList?: { Translation?: string }[];
      ResponseMetadata?: { Error?: { Code?: string; Message?: string } | null };
    } | null;
    if (!json || json.ResponseMetadata?.Error) return fail();
    const list = json.TranslationList;
    if (!Array.isArray(list) || list.length !== b.length) return fail();
    for (const item of list) {
      const text = item?.Translation?.trim();
      if (!text || isTranslationErrorText(text)) return fail();
      out.push(text);
    }
  }
  return out.length === texts.length ? out : null;
}


/** 阿里云是否配好了保底 key（AccessKey ID + Secret 缺一不可）。 */
export function isAliyunConfigured(): boolean {
  return Boolean(
    process.env.TRANSLATION_ALIYUN_ACCESS_KEY_ID?.trim() &&
      process.env.TRANSLATION_ALIYUN_ACCESS_KEY_SECRET?.trim(),
  );
}

/**
 * 阿里云语种代码映射（官方语言代码列表，2026-12-19 核）：
 * 简体中文是 zh、繁体 zh-tw；蒙古语 mn 仅支持与中文互译（本站正是译入
 * 中文，够用）。表外语种返回 null，调用方诚实跳过该源。
 */
const ALIYUN_LANGS = new Set([
  "zh", "zh-tw", "en", "ja", "ko", "ar", "fa", "th", "it", "es", "pt",
  "fr", "de", "ru", "uk", "pl", "tr", "id", "vi", "hi", "ur", "mn", "nl",
  "sv", "da", "no", "fi", "hu", "cs", "hr", "el", "he", "ro", "bg",
  "sr", "sk", "sl", "lt", "lv", "et", "ca", "ms", "tl", "bn", "ta", "te",
  "ml", "mr", "pa", "gu", "kn", "my", "km", "lo", "ka", "hy", "az", "kk",
  "ky", "tg", "tk", "uz", "ps", "ku", "am", "sw", "so", "ha", "yo",
  "ig", "zu", "xh", "af", "sq", "bs", "mk", "cy", "gl", "eu",
]);
export function aliyunLang(code: string): string | null {
  if (code === "zh-Hans" || code === "zh-CN" || code === "zh") return "zh";
  if (code === "zh-Hant" || code === "zh-TW") return "zh-tw";
  if (code === "nb") return "no";
  return ALIYUN_LANGS.has(code) ? code : null;
}

/** 阿里云月度硬上限：免费额 100 万字符的 90%，到线停源绝不超额扣费。 */
export const ALIYUN_MONTHLY_CHAR_CAP = 900_000;

export function reserveAliyunChars(chars: number, now = Date.now()): boolean {
  return reserveProviderChars("aliyun", chars, ALIYUN_MONTHLY_CHAR_CAP, now);
}

/** 阿里云 RPC 签名百分号编码：RFC 3986，空格 %20、* %2A、~ 不编码。 */
function aliyunPercentEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}

/**
 * 阿里云 OpenAPI RPC 签名（HMAC-SHA1，SignatureVersion 1.0，官方签名机制）：
 * 参数按名排序百分号编码 → stringToSign = POST&%2F&编码(规范化参数) →
 * 以 AccessKeySecret + "&" 为密钥 HMAC-SHA1 后 Base64。
 * 返回可直接作 form body 的编码串（含 Signature）。导出供固定向量测试。
 */
export function signAliyunRequest(opts: {
  accessKeyId: string;
  accessKeySecret: string;
  params: Record<string, string>;
  date: Date;
  nonce: string;
}): { signature: string; body: string } {
  const all: Record<string, string> = {
    ...opts.params,
    AccessKeyId: opts.accessKeyId,
    Format: "JSON",
    SignatureMethod: "HMAC-SHA1",
    SignatureNonce: opts.nonce,
    SignatureVersion: "1.0",
    Timestamp: opts.date.toISOString().replace(/\.\d{3}Z$/, "Z"),
    Version: "2018-10-12",
  };
  const canonical = Object.keys(all)
    .sort()
    .map((k) => `${aliyunPercentEncode(k)}=${aliyunPercentEncode(all[k])}`)
    .join("&");
  const stringToSign = `POST&%2F&${aliyunPercentEncode(canonical)}`;
  const signature = createHmac("sha1", opts.accessKeySecret + "&")
    .update(stringToSign)
    .digest("base64");
  const body =
    canonical + `&Signature=${aliyunPercentEncode(signature)}`;
  return { signature, body };
}

/**
 * 阿里云机器翻译通用版批量翻译（保底，直连不走隧道）。官方
 * TranslateGeneral 单条文本一次请求、SourceText ≤5000 字符、QPS 上限 50。
 *
 * 2026-12-23 本地提速：
 * - 合并短块：多个文本以换行拼成一个请求（总长封顶 4000 字符留余量），
 *   返回后按换行拆回逐条；拆分数量对不上/有空段时回退逐条请求，
 *   绝不让译文错位。含换行的文本不参与合并（单条请求）。
 * - 全局并发封顶 10（信号量，跨调用共享）：官方 QPS 50，封顶 10 给
 *   重试与其它调用留余量，也避免多频道同时翻译叠加冲击。
 * - 超时 30s→10s；只对网络错误/HTTP 5xx 重试一次，4xx 与业务错误码
 *   不重试（重试也不会变好，只拖时间）。
 * - 部分失败不整批作废：单条最终失败只让该条返回空字符串，其余照常
 *   返回；调用方质量校验把空字符串留作失败项（不缓存、不计成功）。
 * 记账：每条只在首次尝试前 reserveAliyunChars 一次，合并分隔符与
 * 回退/重试的重发不重复记账——月度硬上限是内部护栏，少量低估有界；
 * 已记账字符不退。月度硬上限 90 万不变。
 * 错误响应（Code 非 200）不当译文。未配 key/语种不支持仍整批 null。
 */
const ALIYUN_MERGE_MAX_CHARS = 4000;
const ALIYUN_MAX_CONCURRENCY = 10;
const ALIYUN_TIMEOUT_MS = 10_000;
let aliyunInflight = 0;
const aliyunWaiters: Array<() => void> = [];
async function withAliyunSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (aliyunInflight >= ALIYUN_MAX_CONCURRENCY) {
    await new Promise<void>((resolve) => aliyunWaiters.push(resolve));
  } else {
    aliyunInflight++;
  }
  try {
    return await fn();
  } finally {
    const next = aliyunWaiters.shift();
    if (next) next(); // 名额直接转交等待者，inflight 不变
    else aliyunInflight--;
  }
}

type AliyunAttempt =
  | { ok: true; text: string }
  | { ok: false; retryable: boolean; isolate: boolean };

async function translateBatchViaAliyun(
  texts: string[],
  sourceLang: string,
  targetLang: string,
): Promise<string[] | null> {
  const accessKeyId = process.env.TRANSLATION_ALIYUN_ACCESS_KEY_ID?.trim();
  const accessKeySecret =
    process.env.TRANSLATION_ALIYUN_ACCESS_KEY_SECRET?.trim();
  if (!accessKeyId || !accessKeySecret) return null;
  const src = aliyunLang(sourceLang);
  const tgt = aliyunLang(targetLang);
  if (!src || !tgt) return null;
  const out: string[] = texts.map(() => "");

  async function attemptOnce(text: string): Promise<AliyunAttempt> {
    const { body } = signAliyunRequest({
      accessKeyId: accessKeyId!,
      accessKeySecret: accessKeySecret!,
      params: {
        Action: "TranslateGeneral",
        FormatType: "text",
        Scene: "general",
        SourceLanguage: src!,
        SourceText: text,
        TargetLanguage: tgt!,
      },
      date: new Date(),
      nonce: createHash("sha256")
        .update(`${Date.now()}-${Math.random()}`)
        .digest("hex"),
    });
    const res = await withAliyunSlot(() =>
      fetch("https://mt.cn-hangzhou.aliyuncs.com/", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        signal: AbortSignal.timeout(ALIYUN_TIMEOUT_MS),
      }).catch(() => null),
    );
    // 网络错误/超时：可重试；合并请求时不回退逐条（逐条大概率同样失败）
    if (!res) return { ok: false, retryable: true, isolate: false };
    if (!res.ok) {
      return {
        ok: false,
        retryable: res.status >= 500,
        isolate: res.status < 500,
      };
    }
    const json = (await res.json().catch(() => null)) as {
      Code?: number | string;
      Data?: { Translated?: string };
    } | null;
    const translated = json?.Data?.Translated?.trim();
    if (
      !json ||
      Number(json.Code) !== 200 ||
      !translated ||
      isTranslationErrorText(translated)
    ) {
      // 业务错误码/无效响应：不重试；合并时回退逐条隔离问题文本
      return { ok: false, retryable: false, isolate: true };
    }
    return { ok: true, text: translated };
  }

  async function attemptWithRetry(text: string): Promise<AliyunAttempt> {
    const first = await attemptOnce(text);
    if (first.ok || !first.retryable) return first;
    return attemptOnce(text);
  }

  // 记账与资格筛选：超限/空文本/额度到顶只废该条
  const eligible: number[] = [];
  for (let i = 0; i < texts.length; i++) {
    const text = texts[i];
    if (!text.trim() || text.length > 5000) continue;
    if (!reserveAliyunChars(text.length)) continue;
    eligible.push(i);
  }

  // 分组：连续文本拼到封顶为止；含换行或本身超封顶的单条成组
  const groups: number[][] = [];
  let cur: number[] = [];
  let curChars = 0;
  const flush = () => {
    if (cur.length > 0) groups.push(cur);
    cur = [];
    curChars = 0;
  };
  for (const i of eligible) {
    const len = texts[i].length;
    if (texts[i].includes("\n") || len > ALIYUN_MERGE_MAX_CHARS) {
      flush();
      groups.push([i]);
      continue;
    }
    const added = cur.length === 0 ? len : len + 1; // +1 换行分隔符
    if (curChars + added > ALIYUN_MERGE_MAX_CHARS) flush();
    cur.push(i);
    curChars += cur.length === 1 ? len : len + 1;
  }
  flush();

  async function translateOne(i: number): Promise<void> {
    const r = await attemptWithRetry(texts[i]);
    if (r.ok) out[i] = r.text;
  }

  async function translateGroup(group: number[]): Promise<void> {
    if (group.length === 1) return translateOne(group[0]);
    const joined = group.map((i) => texts[i]).join("\n");
    const r = await attemptWithRetry(joined);
    if (r.ok) {
      const parts = r.text.split(/\r?\n/).map((p) => p.trim());
      if (parts.length === group.length && parts.every((p) => p.length > 0)) {
        group.forEach((idx, n) => {
          out[idx] = parts[n];
        });
        return;
      }
      // 拆分对不上：回退逐条，绝不让译文错位
    } else if (!r.isolate) {
      return; // 网络/5xx 已重试仍失败：整组失败，不逐条放大请求
    }
    await Promise.all(group.map(translateOne));
  }

  const queue = [...groups];
  const workers = Array.from(
    { length: Math.min(ALIYUN_MAX_CONCURRENCY, queue.length) },
    async () => {
      while (queue.length > 0) {
        await translateGroup(queue.shift()!);
      }
    },
  );
  await Promise.all(workers);
  return out;
}

export type TranslateItem = {
  /** 频道 id（与 url 一起生成稳定缓存键） */
  channelId: string;
  url: string;
  title: string;
  sourceLang?: string;
};

export type TranslateResult = {
  channelId: string;
  url: string;
  key: string;
  title: string;
  translated: string;
  fromCache: boolean;
  /** false = 提供方失败/超限，返回原文（诚实降级） */
  ok: boolean;
};

type Provider = "llm" | "google" | "mymemory" | "volcengine" | "aliyun" | "azure" | "none";

/** 解析 TRANSLATION_PROVIDER，auto 时返回完整链路（标题翻译用）。 */
export function resolveChain(): Provider[] {
  const p = (process.env.TRANSLATION_PROVIDER ?? "auto").toLowerCase();
  if (p === "none") return ["none"];
  if (p === "llm") {
    return process.env.TRANSLATION_API_KEY ? ["llm"] : ["mymemory"];
  }
  if (p === "google") return ["google"];
  if (p === "mymemory") return ["mymemory"];
  if (p === "volcengine") return isVolcConfigured() ? ["volcengine"] : ["none"];
  if (p === "aliyun") return isAliyunConfigured() ? ["aliyun"] : ["none"];
  if (p === "azure") return isAzureConfigured() ? ["azure"] : ["none"];
  // auto：LLM（有 key）> Google 免费 > MyMemory 免费 > 阿里云保底 > 火山保底 > Azure 保底
  // （官方保底配了 key 才进链；2026-12-23 阿里云实测通过排火山前，
  // 火山未实测通过排后短超时+冷却，Azure 最后）
  const chain: Provider[] = [];
  if (process.env.TRANSLATION_API_KEY) chain.push("llm");
  chain.push("google", "mymemory");
  if (isAliyunConfigured()) chain.push("aliyun");
  if (isVolcConfigured()) chain.push("volcengine");
  if (isAzureConfigured()) chain.push("azure");
  return chain;
}


function articleChain(): Provider[] {
  const chain = resolveChain();
  return chain.includes("google") ? ["google", ...chain.filter(p => p !== "google")] : chain;
}

/**
 * 批量翻译。流程：校验语言 → 查缓存 → 按链路逐家尝试未命中项 →
 * 成功写缓存，全部失败回原文（ok=false，不缓存）。
 */
export type TranslateStats = {
  /** 本小时实际尝试翻译的条数（缓存命中、同语言直达不计入分母） */
  attempted: number;
  succeeded: number;
  /** 成功率 0-1；attempted 为 0 时为 null */
  rate: number | null;
};

// 本小时翻译成功率计数（内存版，服务重启清零）。
// 只计真正走了提供方链路的条数（missed），缓存命中与同语言直达不计，
// 避免靠缓存刷高成功率。成功只计通过质量校验的译文：接口返回垃圾
// 译文算失败。文章正文翻译按“每篇 1 次尝试”计入（成功=整篇过校验），
// 避免长文章的块数淹没标题样本，也避免正文翻车时页面还显示 100%。
let statsHour = -1;
let statsAttempted = 0;
let statsSucceeded = 0;
function recordStats(attempted: number, succeeded: number, now: number): void {
  rollStatsHour(now);
  statsAttempted += attempted;
  statsSucceeded += succeeded;
}
function rollStatsHour(now: number): void {
  const hour = Math.floor(now / 3_600_000);
  if (hour !== statsHour) {
    statsHour = hour;
    statsAttempted = 0;
    statsSucceeded = 0;
  }
}

export async function translateTitles(
  items: TranslateItem[],
  targetLang: string,
): Promise<{
  results: TranslateResult[];
  provider: string;
  warning?: string;
  stats: TranslateStats;
}> {
  if (!isSupportedLang(targetLang)) {
    throw new UnsupportedLanguageError(targetLang);
  }
  const now = Date.now();
  // 输入先清 HTML 实体：&ldquo; 原样送翻译会原样出现在译文里
  // （2026-12-11 实测），解成 “ 再翻；回原文时也回干净的原文。
  items = items.map(it => ({ ...it, sourceLang: translationSource(it.title, it.sourceLang ?? "en", it.channelId) }));
  const results: TranslateResult[] = [];
  const missed: (TranslateItem & { key: string })[] = [];
  const candidates: (TranslateItem & { key: string })[] = [];
  for (const item of items) {
    const key = itemKey(item.channelId, item.url, item.title, item.sourceLang);
    item.title = decodeEntities(item.title);
    // 源语言与目标语言相同（如中文新闻译成中文）时不调接口：直接返回原文，
    // 既省额度，也避免 MyMemory 对同语言返回错误文案。
    if (sameLang(item.sourceLang ?? "en", targetLang)) {
      results.push({
        channelId: item.channelId,
        url: item.url,
        key,
        title: item.title,
        translated: item.title,
        fromCache: false,
        ok: true,
      });
      continue;
    }
    candidates.push({ ...item, key });
  }
  // 缓存一次批量查回（2026-12-23 优化）：旧实现逐条 db.select 是 N+1，
  // 一次刷新 50 条标题就是 50 次 SQLite 查询；改为 inArray 单次查回。
  const cacheRows = candidates.length === 0
    ? []
    : await db
        .select()
        .from(translations)
        .where(
          and(
            inArray(translations.itemKey, [...new Set(candidates.map((c) => c.key))]),
            eq(translations.lang, targetLang),
          ),
        );
  const cachedByKey = new Map(cacheRows.map((r) => [r.itemKey, r.translatedText]));
  const staleKeys: string[] = [];
  for (const item of candidates) {
    const cachedText = cachedByKey.get(item.key);
    if (cachedText === undefined) {
      missed.push(item);
      continue;
    }
    // 旧缓存可能存有错误文案或垃圾译文（质量校验上线前写入的）：
    // 读取时按当前原文复检，不过就删掉并当作未命中重新翻译，
    // 不用整表清空，合法缓存不受影响。
    if (!isPlausibleTranslation(item.title, cachedText, targetLang)) {
      staleKeys.push(item.key);
      missed.push(item);
      continue;
    }
    results.push({
      channelId: item.channelId,
      url: item.url,
      key: item.key,
      title: item.title,
      translated: decodeEntities(cachedText),
      fromCache: true,
      ok: true,
    });
  }
  if (staleKeys.length > 0) {
    await db
      .delete(translations)
      .where(
        and(
          inArray(translations.itemKey, [...new Set(staleKeys)]),
          eq(translations.lang, targetLang),
        ),
      );
  }

  // 同批去重（2026-12-23 优化）：同一 (sourceLang, title) 只送提供方翻一次。
  // 同一条新闻常同时出现在多个频道/多个推荐位，标题一模一样只是 itemKey
  // 不同；旧实现重复送翻既费额度又拖慢整批。去重后只翻组内第一条（代表项），
  // 成功/失败再回填到组内每个成员（缓存仍逐条写，失败仍逐条回原文）。
  const contentGroups = new Map<string, (TranslateItem & { key: string })[]>();
  for (const item of missed) {
    const g = `${item.sourceLang ?? "en"}\u0000${item.title}`;
    const list = contentGroups.get(g);
    if (list) list.push(item);
    else contentGroups.set(g, [item]);
  }
  let remaining: (TranslateItem & { key: string })[] = [];
  const membersByKey = new Map<string, (TranslateItem & { key: string })[]>();
  for (const list of contentGroups.values()) {
    const rep = list[0];
    remaining.push(rep);
    membersByKey.set(rep.key, list);
  }
  const expandGroup = (list: (TranslateItem & { key: string })[]) =>
    list.flatMap((it) => membersByKey.get(it.key) ?? [it]);

  const chain = resolveChain();
  const attempted: string[] = [];
  // 至少一条拿到过提供方返回的译文、却被质量校验拦下：失败原因不是
  // 额度/服务不可用，warning 要分开写（与正文 translateArticle 同理）。
  let validationRejected = false;

  async function saveSuccess(item: TranslateItem & { key: string }, rawTranslated: string) {
    const translated = decodeEntities(rawTranslated);
    const group = membersByKey.get(item.key) ?? [item];
    for (const m of group) {
      results.push({
        channelId: m.channelId,
        url: m.url,
        key: m.key,
        title: m.title,
        translated,
        fromCache: false,
        ok: true,
      });
    }
    await db
      .insert(translations)
      .values(
        group.map((m) => ({
          itemKey: m.key,
          lang: targetLang,
          translatedText: translated,
          createdAt: now,
        })),
      )
      .onConflictDoUpdate({
        target: [translations.itemKey, translations.lang],
        set: { translatedText: translated, createdAt: now },
      });
  }

  /** 逐条提供方（Google / MyMemory）：并发 8（2026-12-22 提速：4→8），成功的从 remaining 里去掉。 */
  async function tryPerItem(
    fn: (title: string, sourceLang: string, targetLang: string) => Promise<string | null>,
  ) {
    const queue = [...remaining];
    const succeeded = new Set<string>();
    const workers = Array.from({ length: Math.min(8, queue.length) }, async () => {
      while (queue.length > 0) {
        const item = queue.shift()!;
        const translated = await fn(
          item.title,
          item.sourceLang ?? "en",
          targetLang,
        ).catch(() => null);
        // 质量校验不过视为该提供方失败，留给下一家，不缓存不计成功
        if (translated && isPlausibleTranslation(item.title, translated, targetLang)) {
          succeeded.add(item.key);
          await saveSuccess(item, translated);
        } else if (translated) {
          validationRejected = true;
        }
      }
    });
    await Promise.all(workers);
    remaining = remaining.filter((it) => !succeeded.has(it.key));
  }

  /** 批量提供方（LLM / Azure）：整批 1:1 校验，失败整批留给下一家；Azure 按 20 条分块。 */
  async function tryBatch(
    fn: (titles: string[], sourceLang: string, targetLang: string) => Promise<string[] | null>,
    chunkSize = 50,
    parallelChunks = false,
  ) {
    const succeeded = new Set<string>();
    const groups = new Map<string, typeof remaining>();
    for (const item of remaining) {
      const lang = item.sourceLang ?? "en";
      if (!groups.has(lang)) groups.set(lang, []);
      groups.get(lang)!.push(item);
    }
    const chunks: (typeof remaining)[] = [];
    for (const group of groups.values()) {
      for (let i = 0; i < group.length; i += chunkSize) {
        chunks.push(group.slice(i, i + chunkSize));
      }
    }
    async function runChunk(chunk: typeof remaining) {
      const batch = await fn(
        chunk.map((m) => m.title),
        chunk[0].sourceLang ?? "en",
        targetLang,
      ).catch(() => null);
      if (batch && batch.length === chunk.length) {
        for (let j = 0; j < chunk.length; j++) {
          if (!isPlausibleTranslation(chunk[j].title, batch[j], targetLang)) {
            if (typeof batch[j] === "string" && batch[j].trim()) validationRejected = true;
            continue;
          }
          succeeded.add(chunk[j].key);
          await saveSuccess(chunk[j], batch[j]);
        }
      }
    }
    // 阿里云批次并行：内部合并请求 + 全局并发封顶 10，不会叠加冲击；
    // 其余提供方保持串行批次语义不变。
    if (parallelChunks) await Promise.all(chunks.map(runChunk));
    else for (const chunk of chunks) await runChunk(chunk);
    remaining = remaining.filter((it) => !succeeded.has(it.key));
  }

  /**
   * Google 标题合并翻译（2026-12-23 加）：同正文的合并口径——一行一条标题，
   * 同源语言、≤6 行且编码后 GET ≤3800 字节，4 worker 并发，把 N 次单条请求
   * 压成 N/6 次。组内任何失败、行数对不上或译文不过质量校验都不在此重试，
   * 留给紧随其后的 tryPerItem 逐条兜底（服务端 5xx 时停止继续发合并请求，
   * 别把整批耗在故障接口上）。
   */
  async function tryBatchGoogle() {
    if (remaining.length < 2) return;
    const groups: (typeof remaining)[] = [];
    for (const it of remaining) {
      const last = groups.at(-1);
      const lang = it.sourceLang ?? "en";
      const joined = last && [...last, it].map((x) => x.title).join("\n");
      if (
        last && (last[0].sourceLang ?? "en") === lang && last.length < 6 && joined &&
        joined.split("\n").length === last.length + 1 &&
        new URLSearchParams({ q: joined }).toString().length <= 3800
      ) {
        last.push(it);
      } else {
        groups.push([it]);
      }
    }
    const queue = groups.filter((g) => g.length > 1);
    if (queue.length === 0) return;
    const succeeded = new Set<string>();
    let aborted = false;
    async function worker() {
      while (queue.length > 0 && !aborted) {
        const group = queue.shift()!;
        const input = group.map((x) => x.title).join("\n");
        let reason = "";
        const res = await translateViaGoogle(
          input, group[0].sourceLang ?? "en", targetLang, (r) => { reason = r; },
        ).catch(() => null);
        if (!res) {
          if (/^HTTP 5\d\d$/.test(reason)) aborted = true;
          continue;
        }
        const lines = res.split(/\r?\n/);
        if (lines.length !== group.length) continue;
        for (let n = 0; n < group.length; n++) {
          const t = lines[n].trim();
          if (!t) continue;
          if (isPlausibleTranslation(group[n].title, t, targetLang)) {
            succeeded.add(group[n].key);
            await saveSuccess(group[n], t);
          } else {
            validationRejected = true;
          }
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
    if (succeeded.size > 0) remaining = remaining.filter((it) => !succeeded.has(it.key));
  }

  for (const prov of chain) {
    if (remaining.length === 0 || prov === "none") break;
    attempted.push(prov);
    if (prov === "llm") {
      await tryBatch(translateBatchViaLlm, 50);
    } else if (prov === "google") {
      await tryBatchGoogle();
      if (remaining.length > 0) await tryPerItem(translateViaGoogle);
    } else if (prov === "mymemory") {
      await tryPerItem(translateViaMyMemory);
    } else if (prov === "volcengine") {
      await tryBatch(translateBatchViaVolc, 16);
    } else if (prov === "aliyun") {
      await tryBatch(translateBatchViaAliyun, 50, true);
    } else if (prov === "azure") {
      await tryBatch(translateBatchViaAzure, 20);
    }
  }

  let warning: string | undefined;
  if (remaining.length > 0) {
    for (const item of expandGroup(remaining)) {
      results.push({
        channelId: item.channelId,
        url: item.url,
        key: item.key,
        title: item.title,
        translated: item.title,
        fromCache: false,
        ok: false,
      });
    }
    const azureHint = isVolcConfigured() || isAliyunConfigured() || isAzureConfigured()
      ? ""
      : "（未配官方保底：配 TRANSLATION_VOLC_ACCESS_KEY_ID + TRANSLATION_VOLC_SECRET_ACCESS_KEY 可走火山机器翻译，每月前 200 万字符免费）";
    // 校验拦下的失败单独说明，别只写“免费翻译全部失败”误导排查。
    const validationHint = validationRejected
      ? "；其中部分译文未通过质量校验，未缓存"
      : "";
    warning =
      `免费翻译全部失败，部分标题已返回原文（已试：${attempted.join(" > ") || "无"}${azureHint}${validationHint}；` +
      `也可配置 TRANSLATION_API_KEY 走 LLM 翻译）`;
  }

  // 按输入顺序返回
  const order = new Map(items.map((it, i) => [`${it.channelId}|${it.url}`, i]));
  results.sort(
    (a, b) =>
      (order.get(`${a.channelId}|${a.url}`) ?? 0) -
      (order.get(`${b.channelId}|${b.url}`) ?? 0),
  );
  // 计数：missed 是本批真正尝试的条数（去重前，按成员计），失败数也按成员
  // 展开计，去重不影响成功率口径。
  const failedCount = expandGroup(remaining).length;
  recordStats(missed.length, missed.length - failedCount, now);
  return {
    results,
    provider: chain.join(" > ") || "none",
    warning,
    stats: {
      attempted: statsAttempted,
      succeeded: statsSucceeded,
      rate: statsAttempted > 0 ? statsSucceeded / statsAttempted : null,
    },
  };
}

/** 正文翻译缓存键：归一化 URL 的 SHA-256 前 24 位（去追踪参数后稳定）。 */
export function articleKey(url: string): string {
  // 解析器版本进键：旧污染正文的译文缓存随版本升级失效（硬性要求2）
  return createHash("sha256")
    .update(`parser-v${ARTICLE_PARSER_VERSION}:${normalizeUrl(url)}`)
    .digest("hex")
    .slice(0, 24);
}

export function articleContentKey(url: string, paragraphs: string[], sourceLang: string): string {
  return createHash("sha256").update(JSON.stringify([articleKey(url), sourceLang, paragraphs]))
    .digest("hex").slice(0, 24);
}

/**
 * 把正文段落切成适合免费翻译接口的小块（默认 ≤400 字符，MyMemory 匿名
 * 限长 500 字符，留余量）：长段按句号/分号等断句累积，超长单句硬切。
 * 返回 chunks 与每块所属段落下标；重组时同段落的块直接拼接即为原文。
 */
export function splitIntoChunks(
  paragraphs: string[],
  maxLen = 400,
): { chunks: string[]; paraOfChunk: number[] } {
  const chunks: string[] = [];
  const paraOfChunk: number[] = [];
  for (let pi = 0; pi < paragraphs.length; pi++) {
    const para = paragraphs[pi];
    if (!para) continue;
    if (para.length <= maxLen) {
      chunks.push(para);
      paraOfChunk.push(pi);
      continue;
    }
    // 断句标点含波斯语/阿拉伯语的 ؟ ؛ ۔（BBC 波斯语正文靠它们断句，
    // 旧正则不认，整段只能硬切，容易从词中间切断喂给翻译接口）
    const sentences = para.split(/(?<=[。！？；.!?؟؛۔])\s*/).filter(Boolean);
    let cur = "";
    const flush = () => {
      if (cur) {
        chunks.push(cur);
        paraOfChunk.push(pi);
        cur = "";
      }
    };
    for (const s of sentences) {
      if (s.length > maxLen) {
        flush();
        // 超长单句优先在词边界切（空格/阿拉伯逗号），不从词中间硬切；
        // 无空格的中文等语言找不到边界时才硬切。切点保留分隔符，
        // 同段块拼回去仍是原文。
        let rest = s;
        while (rest.length > maxLen) {
          const window = rest.slice(0, maxLen);
          const cut = Math.max(
            window.lastIndexOf(" "),
            window.lastIndexOf("،"),
            window.lastIndexOf(","),
            window.lastIndexOf("、"),
          );
          const at = cut >= maxLen * 0.6 ? cut + 1 : maxLen;
          chunks.push(rest.slice(0, at));
          paraOfChunk.push(pi);
          rest = rest.slice(at);
        }
        if (rest) {
          chunks.push(rest);
          paraOfChunk.push(pi);
        }
        continue;
      }
      if (cur.length + s.length > maxLen) flush();
      cur += s;
    }
    flush();
  }
  return { chunks, paraOfChunk };
}

/** 正文块 UTF-8 字节上限：MyMemory 匿名接口限的是 500 字节（不是 500 字符），
 *  留 20 字节余量。中文 400 字≈1200 字节，旧逻辑按字符切块会把超限块喂给
 *  MyMemory 被整块拒收。 */
const MAX_ARTICLE_CHUNK_BYTES = 480;
const utf8Encoder = new TextEncoder();
function utf8Bytes(s: string): number {
  return utf8Encoder.encode(s).length;
}

/** 不超过 maxBytes 的最长前缀（按码点边界，不劈开多字节字符/代理对）。 */
function prefixWithinBytes(s: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const ch of s) {
    const b = utf8Bytes(ch);
    if (bytes + b > maxBytes) break;
    bytes += b;
    end += ch.length;
  }
  return s.slice(0, end);
}

/**
 * 断句但保留原文空白：切点紧跟句末标点（。！？；.!?؟؛۔），标点后的空白
 * 留在前一句尾部，out.join("") === 原文。旧写法的正则切分会把英文/法文
 * 等句间空格吞掉，块内多句粘成 "…dog.The…"；字节切块不再沿用。
 */
function splitSentencesKeepSpace(s: string): string[] {
  const out: string[] = [];
  let start = 0;
  const re = /[。！？；.!?؟؛۔]+\s*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const end = m.index + m[0].length;
    if (end > start) {
      out.push(s.slice(start, end));
      start = end;
    }
  }
  if (start < s.length) out.push(s.slice(start));
  return out;
}

/**
 * 按 UTF-8 字节上限切块（2026-12-23 加）：与 splitIntoChunks 同一套断句标点
 * 与词边界规则，只是度量从"字符"换成"字节"。用于正文翻译：英文/波斯语等
 * 拉丁/阿拉伯文字 1 字符≈1 字节，结果与旧口径基本一致；中文/日文/韩文
 * 1 字 3–4 字节，旧逻辑 400 字符的块会被免费接口按 500 字节上限拒掉。
 * 返回 chunks 与每块所属段落下标；同段块的译文重组时按目标语言补空格。
 */
export function splitIntoChunksByBytes(
  paragraphs: string[],
  maxBytes = MAX_ARTICLE_CHUNK_BYTES,
): { chunks: string[]; paraOfChunk: number[] } {
  const chunks: string[] = [];
  const paraOfChunk: number[] = [];
  for (let pi = 0; pi < paragraphs.length; pi++) {
    const para = paragraphs[pi];
    if (!para) continue;
    if (utf8Bytes(para) <= maxBytes) {
      chunks.push(para);
      paraOfChunk.push(pi);
      continue;
    }
    const sentences = splitSentencesKeepSpace(para);
    let cur = "";
    const flush = () => {
      if (cur) {
        chunks.push(cur);
        paraOfChunk.push(pi);
        cur = "";
      }
    };
    for (const s of sentences) {
      if (utf8Bytes(s) > maxBytes) {
        flush();
        // 超长单句：先在字节窗口内找空格/逗号/顿号/阿拉伯逗号等词边界，
        // 边界落在窗口 60% 之后才采用，否则在窗口末尾硬切（码点完整）。
        let rest = s;
        while (utf8Bytes(rest) > maxBytes) {
          const window = prefixWithinBytes(rest, maxBytes);
          if (!window) {
            // 理论上不会发生（maxBytes 远大于单字符字节数），防御死循环
            chunks.push(rest);
            paraOfChunk.push(pi);
            rest = "";
            break;
          }
          const cut = Math.max(
            window.lastIndexOf(" "),
            window.lastIndexOf("،"),
            window.lastIndexOf(","),
            window.lastIndexOf("、"),
          );
          const at =
            cut > 0 && utf8Bytes(window.slice(0, cut + 1)) >= maxBytes * 0.6
              ? cut + 1
              : window.length;
          chunks.push(rest.slice(0, at));
          paraOfChunk.push(pi);
          rest = rest.slice(at);
        }
        if (rest) {
          chunks.push(rest);
          paraOfChunk.push(pi);
        }
        continue;
      }
      if (utf8Bytes(cur) + utf8Bytes(s) > maxBytes) flush();
      cur += s;
    }
    flush();
  }
  return { chunks, paraOfChunk };
}

/**
 * 正文翻译切块入口：UTF-8 字节 ≤480 的段整段保留（短段不切，保留上下文，
 * 也避免把名字列表切碎后误触发语种质量校验）；更长的段按字节上限切块
 * （splitIntoChunksByBytes，2026-12-23 起由"400 字符"改为"480 字节"，
 * 与提供方真实的字节上限对齐）。
 */
export function splitArticleTranslationChunks(paragraphs: string[]) {
  const chunks: string[] = [];
  const paraOfChunk: number[] = [];
  for (const [pi, p] of paragraphs.entries()) {
    if (!p) continue;
    const parts =
      utf8Bytes(p) <= MAX_ARTICLE_CHUNK_BYTES ? [p] : splitIntoChunksByBytes([p]).chunks;
    for (const part of parts) {
      chunks.push(part);
      paraOfChunk.push(pi);
    }
  }
  return { chunks, paraOfChunk };
}

/** 正文翻译结果。 */
export type TranslateArticleResult = {
  translated: string[];
  fromCache: boolean;
  ok: boolean;
  provider: string;
  warning?: string;
};

/**
 * 翻译一篇文章的正文（只在阅读弹窗里用户点了“翻译正文”才调）。
 * 流程：校验语言 → 同语言直接回原文 → 查 article_translations 缓存 →
 * 未命中按句切块，按 articleChain() 补译未成功的块→ 任意一块全部提供方都失败，
 * 整篇回原文（ok=false，不缓存）；成功才写缓存。
 * 代码段透传（2026-12-11）：isUntranslatableSegment 判为代码段的段落
 * 不送翻译、不校验，译文里原样保留，缓存复检与整篇复检都跳过它。
 * 不走 translations 标题缓存表：正文译文不参与刷新剪枝。
 */
export async function translateArticle(
  url: string,
  paragraphs: string[],
  targetLang: string,
  sourceLang = "en",
): Promise<TranslateArticleResult> {
  if (!isSupportedLang(targetLang)) {
    throw new UnsupportedLanguageError(targetLang);
  }
  // 翻译输入与失败回退共用同一清洗：原始/实体编码 HTML 先规范化
  // 为纯净段落，标签不进翻译模型，回退展示的也是干净原文。
  paragraphs = normalizeParagraphs(cleanReaderParagraphs(paragraphs.map(x => decodeEntities(x)), url));
  if (!paragraphs.length) return { translated: [], fromCache: false, ok: false, provider: "none", warning: "未提取到可翻译正文" };
  sourceLang = translationSource(paragraphs.slice(0, 3).join(" "), sourceLang);
  if (sameLang(sourceLang, targetLang)) {
    return { translated: paragraphs, fromCache: false, ok: true, provider: "none" };
  }
  // 代码段/推文嵌入段透传 + 段内代码剥离：翻译输入先剥强代码形态
  // 片段与 t.co 短链（原文 paragraphs 不变，展示/失败回原文仍用它）；
  // 剥完为空、整段代码或推文嵌入的段标为透传，后面缓存复检、切块、
  // 整篇复检都跳过它，译文里原样保留。
  const tweetIdx = tweetEmbedIndexes(paragraphs);
  const cleanParas = paragraphs.map((p) =>
    stripInlineCodeJunk(p).replace(/https?:\/\/t\.co\/\S+/gi, "").replace(/\s+/g, " ").trim(),
  );
  const skipped = cleanParas.map(
    (p, i) => !p.trim() || tweetIdx.has(i) || isUntranslatableSegment(p),
  );
  const workIndex = new Map<number, number>();
  const workParas: string[] = [];
  cleanParas.forEach((p, i) => {
    if (skipped[i]) return;
    workIndex.set(i, workParas.length);
    workParas.push(p);
  });
  const key = articleContentKey(url, paragraphs, sourceLang);
  const now = Date.now();
  const rows = await db
    .select()
    .from(articleTranslations)
    .where(
      and(
        eq(articleTranslations.articleKey, key),
        eq(articleTranslations.lang, targetLang),
      ),
    );
  if (rows[0]) {
    let cached: string[] | null = null;
    try {
      const parsed = JSON.parse(rows[0].translatedJson) as unknown;
      if (
        Array.isArray(parsed) &&
        parsed.length === paragraphs.length &&
        parsed.every((x) => typeof x === "string" && stripTemplateMarkers(x) === x)
      ) {
        cached = parsed as string[];
      }
    } catch {
      /* 缓存损坏当作未命中，重新翻译后覆盖 */
    }
    // 质量校验上线前写入的垃圾译文（如 BBC 波斯语那篇）读取时复检：
    // 逐段对照原文 + 整篇对照，任一不过就删掉该条并重新翻译，
    // 合法缓存继续命中，不整表清空。代码段跳过复检（缓存里它是原文，
    // 原样返回校验本就会判“没翻”，不能因此把整篇好缓存删掉）。
    if (
      cached &&
      cached.every(
        (t, i) =>
          !cleanParas[i].trim() ||
          skipped[i] ||
          // 对照剥离后的翻译输入复检：缓存译文里没有广告代码，
          // 拿含代码的原文对照会因长度/汉字占比误判好缓存
          isPlausibleTranslation(cleanParas[i], t, targetLang),
      ) &&
      isPlausibleTranslation(
        workParas.join("\n"),
        cached.filter((_, i) => !skipped[i]).join("\n"),
        targetLang,
      )
    ) {
      return {
        translated: cached.map((t, i) => (skipped[i] ? paragraphs[i] : t)),
        fromCache: true,
        ok: true,
        provider: "cache",
      };
    }
    await db
      .delete(articleTranslations)
      .where(
        and(
          eq(articleTranslations.articleKey, key),
          eq(articleTranslations.lang, targetLang),
        ),
      );
  }

  const { chunks, paraOfChunk } = splitArticleTranslationChunks(workParas);
  if (chunks.length === 0) {
    // 全是代码段/空段：没什么可翻的，直接回原文（ok=true，与空正文同义）
    return { translated: paragraphs, fromCache: false, ok: true, provider: "none" };
  }
  const chain = articleChain();
  const attempted: string[] = [];
  const out: (string | null)[] = new Array(chunks.length).fill(null);
  const remainingIdx = () => out.flatMap((v, i) => (v === null ? [i] : []));
  // 逐块质量校验：垃圾译文视为该提供方失败，留给下一家；
  // 全部提供方都不过则整篇回原文，不缓存、不计成功。
  // validationRejected：至少一块拿到过提供方返回的译文、却被质量校验
  // 拦下——这时失败原因不是额度/服务不可用，warning 要分开写，
  // 否则下次还会查错方向（2026-12-11 央视中→英误杀教训）。
  let validationRejected = false;
  const validChunk = (t: string | null | undefined, source: string): t is string => {
    // 空字符串=提供方该条失败（阿里云部分失败），不是质量校验拦截
    if (typeof t !== "string" || !t.trim()) return false;
    if (isPlausibleTranslation(source, t, targetLang)) return true;
    validationRejected = true;
    return false;
  };

  let googleFailure = "";
  async function tryGoogleArticle() {
    // 合并短段，限制编码后的 GET 长度。分隔丢失时拆回单块，避免译文错位。
    const groups: number[][] = [];
    for (const i of remainingIdx()) {
      const last = groups.at(-1);
      const joined = last && [...last, i].map(j => chunks[j]).join("\n");
      if (last && last.length < 6 && joined && joined.split("\n").length === last.length + 1 &&
          new URLSearchParams({ q: joined }).toString().length <= 3800) last.push(i);
      else groups.push([i]);
    }
    async function worker() {
      while (groups.length && !googleFailure) {
        const group = groups.shift()!;
        const input = group.map(i => chunks[i]).join("\n");
        let reason = "";
        const request = () => translateViaGoogle(input, sourceLang, targetLang, r => { reason = r; });
        let result = await request();
        if (!result && /^HTTP 5\d\d$/.test(reason) && !googleFailure) {
          await new Promise(resolve => setTimeout(resolve, 300));
          if (!googleFailure) result = await request();
        }
        if (!result) {
          googleFailure ||= reason;
          return;
        }
        const lines = group.length === 1 ? [result] : result.split(/\r?\n/);
        if (lines.length !== group.length) {
          groups.unshift(...group.map(i => [i]));
          continue;
        }
        group.forEach((i, n) => {
          const line = lines[n].trim();
          if (validChunk(line, chunks[i])) out[i] = line;
          else if (group.length > 1) groups.push([i]);
        });
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()]); // 2026-12-22 提速：2→4 worker
  }

  /** MyMemory 只翻未命中的块。 */
  async function tryPerItemArticle(
    fn: (text: string, sourceLang: string, targetLang: string) => Promise<string | null>,
  ) {
    const queue = remainingIdx();
    const workers = Array.from({ length: Math.min(8, queue.length) }, async () => {
      while (queue.length > 0) {
        const i = queue.shift()!;
        const t = await fn(chunks[i], sourceLang, targetLang).catch(() => null);
        if (validChunk(t, chunks[i])) out[i] = t;
      }
    });
    await Promise.all(workers);
  }

  /** 批量提供方（LLM / Azure）：按块分批，逐块填有效的，失败的留给下一家。 */
  async function tryBatchArticle(
    fn: (texts: string[], sourceLang: string, targetLang: string) => Promise<string[] | null>,
    chunkSize: number,
    parallelChunks = false,
  ) {
    const idx = remainingIdx();
    const groups: number[][] = [];
    for (let s = 0; s < idx.length; s += chunkSize) {
      groups.push(idx.slice(s, s + chunkSize));
    }
    async function runGroup(group: number[]) {
      const batch = await fn(
        group.map((i) => chunks[i]),
        sourceLang,
        targetLang,
      ).catch(() => null);
      if (!batch || batch.length !== group.length) return;
      group.forEach((ci, j) => {
        if (validChunk(batch[j], chunks[ci])) out[ci] = batch[j];
      });
    }
    if (parallelChunks) await Promise.all(groups.map(runGroup));
    else for (const group of groups) await runGroup(group);
  }

  for (const prov of chain) {
    if (remainingIdx().length === 0 || prov === "none") break;
    attempted.push(prov);
    if (prov === "llm") await tryBatchArticle(translateBatchViaLlm, 50);
    else if (prov === "google") await tryGoogleArticle();
    else if (prov === "mymemory") await tryPerItemArticle(translateViaMyMemory);
    else if (prov === "volcengine") await tryBatchArticle(translateBatchViaVolc, 16);
    else if (prov === "aliyun") await tryBatchArticle(translateBatchViaAliyun, 50, true);
    else if (prov === "azure") await tryBatchArticle(translateBatchViaAzure, 20);
  }
  const chainLabel = attempted.join(" > ") || "none";
  const translatedChunks = out.every((x) => x !== null) ? (out as string[]) : null;
  if (!translatedChunks) {
    recordStats(1, 0, now);
    // 校验拦下的失败单独报“质量校验未通过”，别再写“免费额度不足”：
    // 提供方可能根本没失败，是校验把好译文拦了，文案要区分开。
    return {
      translated: paragraphs,
      fromCache: false,
      ok: false,
      provider: chainLabel,
      warning: validationRejected
        ? `正文翻译质量校验未通过（已试：${attempted.join(" > ") || "无"}），已显示原文，未缓存垃圾译文`
        : `正文翻译失败（已试：${attempted.join(" > ") || "无"}；${googleFailure ? "Google " + googleFailure : "未取得完整译文"}），已显示原文`,
    };
  }
  // 同段多块按目标语言拼接：英文等以空格分词的语言块间补一个空格，否则
  // 块尾句号与下一块首词会粘在一起（"...dog.The..."）；中文无需分隔符。
  const chunkJoiner = targetLang === "en" ? " " : "";
  const translatedWork = workParas.map((_, pi) =>
    normalizeParagraphs([
      decodeEntities(
        translatedChunks
          .filter((_, ci) => paraOfChunk[ci] === pi)
          .map((c) => c.trim())
          .join(chunkJoiner),
      ),
    ]).map(stripTemplateMarkers).join(" "),
  );
  // 代码段原样透传回译文里，不参与整篇复检
  const translated = paragraphs.map((p, pi) =>
    skipped[pi] ? p : translatedWork[workIndex.get(pi)!],
  );
  // 整篇再校验一次：逐块都过但拼起来复读/串话的也不缓存不算成功；
  // 只检可翻译的段，代码段原样保留在两侧不影响比值/复读判断。
  if (
    translatedWork.some(t => !t.trim()) ||
    !isPlausibleTranslation(workParas.join("\n"), translatedWork.join("\n"), targetLang)
  ) {
    recordStats(1, 0, now);
    return {
      translated: paragraphs,
      fromCache: false,
      ok: false,
      provider: chainLabel,
      warning: `正文翻译质量校验未通过（已试：${attempted.join(" > ") || "无"}），已显示原文，未缓存垃圾译文`,
    };
  }
  recordStats(1, 1, now);
  await db
    .insert(articleTranslations)
    .values({
      articleKey: key,
      lang: targetLang,
      translatedJson: JSON.stringify(translated),
      createdAt: now,
    })
    .onConflictDoUpdate({
      target: [articleTranslations.articleKey, articleTranslations.lang],
      set: { translatedJson: JSON.stringify(translated), createdAt: now },
    });
  return { translated, fromCache: false, ok: true, provider: chainLabel };
}

/**
 * 清理过期的正文译文缓存（2026-12-23 加）：article_translations 此前只写
 * 不删（标题缓存在 news.ts 刷新剪枝里清，正文没有任何清理），长跑后表会
 * 无限膨胀。按 createdAt 删掉超过 maxAgeMs 的行；刷新任务（news.ts）每轮
 * 调用一次，删除失败不影响刷新主流程。
 */
export async function pruneArticleTranslations(
  maxAgeMs = 14 * 24 * 60 * 60 * 1000,
  now = Date.now(),
): Promise<number> {
  const old = await db
    .delete(articleTranslations)
    .where(lt(articleTranslations.createdAt, now - maxAgeMs))
    .returning({ articleKey: articleTranslations.articleKey });
  return old.length;
}
