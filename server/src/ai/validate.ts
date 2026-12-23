/**
 * AI 精选服务端校验门（B2）：模型输出不能自动获得可信度，逐条机械校验：
 *   结构 / 长度 / 禁用空词 / 原文依据 basis 逐字子串 /
 *   数字与日期（含英文月份→数字月份换算）/ 拉丁专名 / 引号实体 / 中文机构地名候选。
 * 任一不过 → 该条剔除（不自动补全、不改写）。误杀接受并统计剔除数。
 * 思路同 explainGenerate.ts 的 numbersIn / entityReasons / validateExplanation，按全球新闻跨语言口径调整。
 */
import { readFileSync } from "node:fs";
import { GLOBAL_NEWS_CATEGORIES, type GlobalCategory } from "./prompts";

export type SelectionMaterial = { title: string; summary?: string | null };

export type ValidSelection = {
  keep: boolean;
  score: number;
  category: GlobalCategory;
  countries: string[];
  titleZh: string;
  summaryZh: string;
  reasonZh: string;
  basis: string;
};

export type ValidationOutcome =
  | { ok: true; value: ValidSelection }
  | { ok: false; reasons: string[] };

const REASON_BANNED = [/值得关注/, /重磅/, /爆炸性/, /不容错过/, /炸裂/, /刷屏/, /必看/];

const MONTHS: Record<string, number> = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4,
  may: 5, june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8,
  september: 9, sep: 9, sept: 9, october: 10, oct: 10, november: 11, nov: 11,
  december: 12, dec: 12,
};

const NUMBER_RE = /\d[\d,]*(?:\.\d+)?/g;

function normSpace(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function charLen(s: string): number {
  return [...s].length;
}

/** 材料里出现的数字集合：原文数字 + 英文月份名对应的数字月份（跨语言日期换算）。 */
export function materialNumbers(material: string): Set<string> {
  const out = new Set<string>();
  for (const m of material.matchAll(NUMBER_RE)) out.add(m[0].replace(/,/g, ""));
  const lower = material.toLowerCase();
  for (const [name, num] of Object.entries(MONTHS)) {
    if (new RegExp(`\\b${name}\\b`).test(lower)) out.add(String(num));
  }
  return out;
}

function outputNumbers(text: string): string[] {
  return [...text.matchAll(NUMBER_RE)].map((m) => m[0].replace(/,/g, ""));
}

// ---- 中文机构/地名候选的通行译名白名单（避免跨语言误杀正常译名；数字仍需原文可查） ----
const COMMON_ORGS = [
  "联合国", "欧盟", "北约", "世贸组织", "世界贸易组织", "国际货币基金组织", "世界银行",
  "世界卫生组织", "联合国安理会", "七国集团", "东盟", "非盟", "红十字会", "国际奥委会",
  "欧洲央行", "美联储", "白宫", "国会", "参议院", "众议院", "外交部", "国防部", "内政部",
  "财政部", "商务部", "教育部", "卫生部", "欧洲委员会", "国际原子能机构", "国际刑事法院",
];
// 常见国家/地区的通用简称（geo 数据里 CHN 是"中华人民共和国"等全称，这里补通用简称）
const COMMON_COUNTRY_ALIASES = [
  "中国", "美国", "英国", "日本", "韩国", "朝鲜", "俄罗斯", "法国", "德国", "印度",
  "印尼", "印度尼西亚", "菲律宾", "越南", "泰国", "新加坡", "马来西亚", "澳大利亚",
  "加拿大", "巴西", "墨西哥", "意大利", "西班牙", "荷兰", "波兰", "土耳其", "伊朗",
  "以色列", "乌克兰", "埃及", "南非", "尼日利亚", "阿根廷", "智利", "新西兰",
  "巴基斯坦", "缅甸", "柬埔寨", "老挝", "蒙古", "哈萨克斯坦", "沙特", "韩国",
  "中国台湾", "中国香港", "中国澳门",
];

let allowCache: { names: Set<string>; countries: string[] } | null = null;

function allowlists(): { names: Set<string>; countries: string[] } {
  if (allowCache) return allowCache;
  const names = new Set<string>([...COMMON_ORGS, ...COMMON_COUNTRY_ALIASES]);
  const countries: string[] = [...COMMON_COUNTRY_ALIASES];
  try {
    const raw = JSON.parse(
      readFileSync(new URL("../../geo/countries.json", import.meta.url), "utf8"),
    ) as { countries?: { name?: string; nameEn?: string }[] };
    for (const c of raw.countries ?? []) {
      if (c.name) {
        names.add(c.name);
        countries.push(c.name);
      }
      if (c.nameEn) names.add(c.nameEn);
    }
  } catch {
    /* 地理数据缺失时只用内置白名单，不影响校验 */
  }
  allowCache = { names, countries };
  return allowCache;
}

function entityAllowed(cand: string, material: string): boolean {
  if (material.includes(cand)) return true;
  const { names, countries } = allowlists();
  if (names.has(cand)) return true;
  // 以国家名开头的机构（如"美国财政部"）：接受通行译名，数字仍受原文数字校验约束
  for (const cn of countries) {
    if (cand.startsWith(cn) && cand.length > cn.length + 1) return true;
  }
  return false;
}

/**
 * 中文机构名候选识别（保守）：只认多字机构后缀（公司/集团/银行/大学/委员会/交易所…），
 * 避免 explain.ts 单字后缀（市/部/区/国）在跨语言摘要里的误报（"市场""北部""地区"）。
 * 不在材料里、也不在白名单/国家前缀机构里的候选 = 疑似编造机构 → 剔除。
 */
const CN_ORG_SUFFIXES = [
  "公司", "集团", "大学", "学院", "医院", "银行", "法院", "政府", "协会", "中心",
  "委员会", "交易所", "通讯社", "电视台", "基金会", "研究院", "研究所", "管理局",
  "监管局", "央行", "议会", "参议院", "众议院", "总统府", "首相府",
];

export function chineseOrgCandidates(text: string, material: string): string[] {
  const out: string[] = [];
  for (const run of text.match(/[\u4e00-\u9fff]{2,16}/g) ?? []) {
    for (let len = Math.min(run.length, 10); len >= 4; len--) {
      for (let i = 0; i + len <= run.length; i++) {
        const cand = run.slice(i, i + len);
        if (CN_ORG_SUFFIXES.some((s) => cand.endsWith(s)) && !material.includes(cand) && !out.includes(cand)) {
          out.push(cand);
        }
      }
    }
  }
  return out.filter((c) => !out.some((o) => o !== c && o.includes(c)));
}

/**
 * 校验单条模型输出。raw 是模型输出数组中与原候选 id 对应的一项（任意形状，防御性解析）。
 */
export function validateSelectionItem(raw: unknown, material: SelectionMaterial): ValidationOutcome {
  if (!raw || typeof raw !== "object") return { ok: false, reasons: ["输出项不是对象"] };
  const obj = raw as Record<string, unknown>;
  const reasons: string[] = [];

  const keep = obj.keep === true;
  const scoreRaw = obj.score;
  const score = typeof scoreRaw === "number" && Number.isFinite(scoreRaw) ? Math.round(scoreRaw) : NaN;
  if (!Number.isFinite(score) || score < 0 || score > 100) reasons.push("score 缺失或越界");

  const category: GlobalCategory = (GLOBAL_NEWS_CATEGORIES as readonly string[]).includes(String(obj.category))
    ? (obj.category as GlobalCategory)
    : "其他";

  const countries = Array.isArray(obj.countries)
    ? [...new Set(obj.countries.filter((c): c is string => typeof c === "string" && /^[A-Z]{3}$/.test(c)))].slice(0, 3)
    : [];

  // keep=false：不入选、内容不展示，只需 score 合法即可留档（避免对不展示的文本做内容校验）
  if (!keep) {
    if (reasons.length > 0) return { ok: false, reasons };
    return {
      ok: true,
      value: { keep: false, score, category, countries, titleZh: "", summaryZh: "", reasonZh: "", basis: "" },
    };
  }

  const titleZh = typeof obj.titleZh === "string" ? obj.titleZh.trim() : "";
  const summaryZh = typeof obj.summaryZh === "string" ? obj.summaryZh.trim() : "";
  const reasonZh = typeof obj.reasonZh === "string" ? obj.reasonZh.trim() : "";
  const basis = typeof obj.basis === "string" ? obj.basis.trim() : "";

  if (charLen(titleZh) < 4 || charLen(titleZh) > 40) reasons.push("titleZh 缺失或长度不合规");
  if (/[\n\r]|^[-*•#]|\*\*|`/.test(titleZh)) reasons.push("titleZh 含 markdown/换行");

  if (charLen(summaryZh) < 20 || charLen(summaryZh) > 280) reasons.push("summaryZh 缺失或长度不合规");
  if (/[\n\r]|^[-*•#]|\*\*|`/.test(summaryZh)) reasons.push("summaryZh 含 markdown/换行/列表");

  if (charLen(reasonZh) < 4 || charLen(reasonZh) > 40) reasons.push("reasonZh 缺失或长度不合规");
  if (REASON_BANNED.some((re) => re.test(reasonZh))) reasons.push("reasonZh 含空泛禁用词");

  // 原文依据：必须逐字出自材料（标题或摘要）
  const materialText = normSpace(`${material.title}\n${material.summary ?? ""}`);
  if (charLen(basis) < 4 || charLen(basis) > 120) {
    reasons.push("basis 缺失或长度不合规");
  } else if (!materialText.includes(normSpace(basis))) {
    reasons.push("basis 非原文逐字子串");
  }

  if (reasons.length === 0) {
    const outText = `${titleZh}\n${summaryZh}\n${reasonZh}`;
    // 数字 / 日期
    const allowedNums = materialNumbers(materialText);
    for (const n of outputNumbers(outText)) {
      if (!allowedNums.has(n)) {
        reasons.push(`数字无原文依据：${n}`);
        break;
      }
    }
    // 拉丁专名（OpenAI / NASA / 人名等）
    const lowerMat = materialText.toLowerCase();
    for (const m of outText.matchAll(/[A-Z][A-Za-z0-9]{1,}/g)) {
      if (!lowerMat.includes(m[0].toLowerCase())) {
        reasons.push(`专名未在原文出现：${m[0]}`);
        break;
      }
    }
    // 引号实体
    for (const m of outText.matchAll(/[「“"]([^」”"]{2,30})[」”"]/g)) {
      if (!materialText.includes(m[1])) {
        reasons.push(`引号实体未在原文出现：${m[1]}`);
        break;
      }
    }
    // 中文机构名候选（未在原文且不在通行译名白名单）
    if (reasons.length === 0) {
      for (const cand of chineseOrgCandidates(outText, materialText)) {
        if (!entityAllowed(cand, materialText)) {
          reasons.push(`中文机构/地名未在原文出现：${cand}`);
          break;
        }
      }
    }
  }

  if (reasons.length > 0) return { ok: false, reasons };
  return {
    ok: true,
    value: { keep, score, category, countries, titleZh, summaryZh, reasonZh, basis },
  };
}