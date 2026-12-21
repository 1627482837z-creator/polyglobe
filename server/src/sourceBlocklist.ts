/**
 * 来源拉黑（2026-12-19 Ethan 指令：先把路透社拉黑）。
 * 命中的条目不进入抓取池、公开列表、头条与验证队列；
 * 不改判定/质量门，只是来源层排除，口径诚实标注于此。
 */
const BLOCKED_HOSTS = [
  "reuters.com", "reutersagency.com",
  // 2026-12-19 全频道抓取审计（314 条逐条点开）：以下域名样本全失败，
  // 403 反爬/付费墙/JS 挑战/JS 渲染无正文，不绕过，按 Ethan 指令拉黑。
  // 混合成功源（Guardian/Dawn/Sky/Jornada/RNZ 等）不拉黑。
  "apnews.com",
  "iol.co.za",
  "alarabiya.net",
  "standardmedia.co.ke",
  "guardian.ng",
  "misionesonline.net",
  "nv.ua",
  "reporterre.net",
  "saharareporters.com",
  "thehill.com",
  "vechirniy.kyiv.ua",
  "bangkokbiznews.com",
  "businesswire.com",
  "castanet.net",
  "economist.com",
  "nefes.com.tr",
  "newstatesman.com",
  "nicematin.com",
  "poder360.com.br",
  "rfi.fr",
  "scmp.com",
  "thairath.co.th",
  "thecable.ng",
  "vanguardngr.com",
  "zeit.de",
  "ndtv.com",
  "lemonde.fr",
  "telegraph.co.uk",
  "thetimes.com",
  "sfchronicle.com",
  "wyborcza.pl",
  "ura.news",
  "novostivolgograda.ru",
  "chosun.com",
  "laodong.vn",
  "stuff.co.nz",
  // 本地可提取但 Railway 出口页面变体无正文（2026-12-19 线上复测仍 no-content）
  "kompas.com", "reliefweb.int",
  // USA Today：付费墙 402 且 RSS 无摘要，只剩标题（2026-12-19 Ethan 批准
  // 审计方案，Guardian US 替代）
  "usatoday.com",
  // Politico：整站对 Railway 出口 403 反爬，2026-12-21 线上两篇实测
  // /api/article 均 403、强制重试仍 403，占 global/us 名额点不开
  // （Ethan 批准拉黑，Roll Call 替代其国会垂类供给）
  "politico.com",
];
const BLOCKED_SOURCE_NAMES = new Set(["reuters", "路透社", "路透", "politico"]);

function hostOf(value: string | undefined | null): string {
  if (!value) return "";
  try {
    return new URL(value).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return value.toLowerCase().replace(/^www\./, "").split("/")[0];
  }
}

export function isBlockedHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^www\./, "");
  return BLOCKED_HOSTS.some((b) => h === b || h.endsWith(`.${b}`));
}

export function isBlockedSource(item: {
  source?: string | null;
  url?: string | null;
  canonicalUrl?: string | null;
  originalUrl?: string | null;
  claimedPublisherUrl?: string | null;
  sourceDomain?: string | null;
}): boolean {
  const name = (item.source ?? "").trim().toLowerCase();
  if (BLOCKED_SOURCE_NAMES.has(name)) return true;
  return [item.url, item.canonicalUrl, item.originalUrl, item.claimedPublisherUrl, item.sourceDomain]
    .some((u) => isBlockedHost(hostOf(u)));
}

export function filterBlockedSources<T extends Parameters<typeof isBlockedSource>[0]>(items: T[]): T[] {
  return items.filter((i) => !isBlockedSource(i));
}
