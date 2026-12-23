/**
 * 信源分级（B2）：T1 官方/通讯社/公共广播一手源，T2 有编辑流程的主流媒体（未收录默认），
 * T3 自媒体平台/聚合站（默认不入选，需达更高门槛）。思路借鉴 AIHOT selection.ts 的
 * 信源分级 + 门槛 + 降 6 分才撤出（MIT），按全球新闻口径重设。
 *
 * 匹配顺序：先看 sourceDomain 域名，再看 source 名称（小写子串）。表随代码评审增补，
 * 不改动任何抓取/翻译语义。
 */

export type SourceTier = 1 | 2 | 3;

export const TIER_THRESHOLDS: Record<SourceTier, number> = { 1: 55, 2: 65, 3: 76 };
/** 已入选条目降 6 分才撤出（避免榜单抖动） */
export const SELECTION_HYSTERESIS = 6;

const T1_DOMAINS = [
  "reuters.com", "apnews.com", "afp.com", "xinhuanet.com", "news.cn", "gov.cn",
  "bbc.co.uk", "bbc.com", "nhk.or.jp", "tass.ru", "tass.com", "kyodonews.net",
  "yna.co.kr", "straitstimes.com", "zaobao.com", "cctv.com", "cctv.cn",
  "people.com.cn", "people.cn", "dw.com", "rfi.fr", "voanews.com", "un.org",
  "ptinews.com",
];

const T1_NAMES = [
  "reuters", "路透", "associated press", "美联社", "ap news", "afp", "法新社",
  "新华社", "新华网", "xinhua", "bbc", "nhk", "tass", "塔斯社", "kyodo", "共同社",
  "yonhap", "韩联社", "联合早报", "straits times", "zaobao", "央视", "cctv",
  "人民日报", "people's daily", "中国政府网", "国务院", "gov.cn", "dw", "德国之声",
  "rfi", "法广", "voa", "美国之音", "pti", "press trust of india", "联合国",
];

const T3_DOMAINS = [
  "msn.com", "newsbreak.com", "flipboard.com", "toutiao.com", "baijiahao.baidu.com",
  "sohu.com", "163.com", "zhihu.com", "weibo.com", "bilibili.com",
];

const T3_NAMES = [
  "搜狐号", "百家号", "网易号", "头条号", "企鹅号", "微信公众号", "微博", "知乎",
  "抖音", "小红书", "今日头条", "msn", "newsbreak", "flipboard",
];

function norm(s: string): string {
  return s.trim().toLowerCase();
}

function hostMatches(host: string, domains: string[]): boolean {
  return domains.some((d) => host === d || host.endsWith(`.${d}`));
}

function nameMatches(name: string, names: string[]): boolean {
  return names.some((n) => name.includes(n));
}

/** 信源分级：未收录默认 T2。 */
export function sourceTier(source: string, domain?: string | null): SourceTier {
  const host = norm(domain ?? "").replace(/^www\./, "");
  if (host) {
    if (hostMatches(host, T3_DOMAINS)) return 3;
    if (hostMatches(host, T1_DOMAINS)) return 1;
  }
  const name = norm(source ?? "");
  if (name) {
    if (nameMatches(name, T3_NAMES)) return 3;
    if (nameMatches(name, T1_NAMES)) return 1;
  }
  return 2;
}

export function thresholdForTier(tier: SourceTier): number {
  return TIER_THRESHOLDS[tier];
}

/** 入选判定（含 hysteresis）：keep=false 一律不入选；已入选条目门槛降 6 分。 */
export function decideSelected(input: {
  score: number;
  tier: SourceTier;
  keep: boolean;
  prevSelected: boolean;
}): boolean {
  if (!input.keep) return false;
  const threshold = thresholdForTier(input.tier) - (input.prevSelected ? SELECTION_HYSTERESIS : 0);
  return input.score >= threshold;
}