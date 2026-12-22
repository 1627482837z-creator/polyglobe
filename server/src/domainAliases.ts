/**
 * 媒体-域名别名登记（阶段1.5 链接可靠性与域名正名）。
 *
 * 背景（阶段1.1审计）：域名一致性核对中 30 条「别名缺口」全部是同机构
 * feed 域名≠文章域名，不是来源造假，是别名表没建：
 * - BBC 波斯语 feeds.bbci.co.uk → bbc.com（12 条）
 * - franceinfo francetvinfo.fr → franceinfo.fr（12 条）
 * - ABC News abcnews.go.com → abcnews.com（6 条）
 *
 * 本表只用于「source 与真实域名是否同一机构」的对照正名与展示标注，
 * 不改变任何正文判定标准（观察期冻结）：别名命中不放宽标题匹配、
 * 不提高可读判定、不绕过 401/403/robots/付费墙。未登记的新域名如实
 * 报 mismatch/unknown 并逐条列明，不靠放宽匹配消除。
 */

/** 同机构域名组：canonical 为对外正名域名，其余为已实证的别名域名。 */
export const DOMAIN_ALIAS_GROUPS: ReadonlyArray<{
  outlet: string;
  canonical: string;
  aliases: readonly string[];
  evidence: string;
}> = [
  {
    outlet: "BBC",
    canonical: "bbc.com",
    aliases: ["bbci.co.uk"],
    evidence: "阶段1.1审计：BBC波斯语 feed feeds.bbci.co.uk，文章在 bbc.com（12条）",
  },
  {
    outlet: "franceinfo",
    canonical: "franceinfo.fr",
    aliases: ["francetvinfo.fr"],
    evidence: "阶段1.1审计：franceinfo feed francetvinfo.fr，文章在 franceinfo.fr（12条）",
  },
  {
    outlet: "ABC News",
    canonical: "abcnews.com",
    aliases: ["abcnews.go.com"],
    evidence: "阶段1.1审计：ABC News feed abcnews.go.com，文章在 abcnews.com（6条）",
  },
];

/** 主机名归一：小写、去 www. 前缀；非法输入返回 null。 */
export function normalizeHost(host: string | null | undefined): string | null {
  if (!host) return null;
  const h = host.trim().toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  return h && h.includes(".") ? h : null;
}

/** 从 URL 取归一主机名；非法 URL 返回 null。 */
export function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return normalizeHost(new URL(url).hostname);
  } catch {
    return null;
  }
}

// Publisher restrictions or a proven digest landing page: provide only its
// canonical link, not a pretend full article. Actual Yahoo article paths are
// unaffected; the pickup page itself links explicitly to the full story.
export function isPublisherOnly(url: string) {
  const host = hostOf(url);
  if (host === "ikon.mn" || !!host?.endsWith(".ikon.mn")) return true;
  if (host !== "news.yahoo.co.jp") return false;
  try { return /^\/pickup\/\d+\/?$/.test(new URL(url).pathname); }
  catch { return false; }
}

function hostMatchesDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/** 已登记别名域名 → 正名域名；未登记原样返回归一主机名。 */
export function canonicalOutletDomain(
  host: string | null | undefined,
): string | null {
  const h = normalizeHost(host);
  if (!h) return null;
  for (const g of DOMAIN_ALIAS_GROUPS) {
    if (g.aliases.some((a) => hostMatchesDomain(h, a))) return g.canonical;
  }
  return h;
}

export type DomainConsistency =
  | "consistent"
  | "alias"
  | "mismatch"
  | "unknown";

/**
 * source 声称域名与真实文章域名对照（纯函数）：
 * - consistent：同域名或子域名关系
 * - alias：不同域名但同属已登记同机构别名组
 * - mismatch：对不上且未登记（如实标注，不改判定）
 * - unknown：任一侧缺失，不可核（不等于不一致）
 */
export function domainConsistency(
  claimed: string | null | undefined,
  actual: string | null | undefined,
): DomainConsistency {
  const a = normalizeHost(claimed);
  const b = normalizeHost(actual);
  if (!a || !b) return "unknown";
  if (hostMatchesDomain(a, b) || hostMatchesDomain(b, a)) return "consistent";
  for (const g of DOMAIN_ALIAS_GROUPS) {
    const domains = [g.canonical, ...g.aliases];
    if (
      domains.some((d) => hostMatchesDomain(a, d)) &&
      domains.some((d) => hostMatchesDomain(b, d))
    ) {
      return "alias";
    }
  }
  return "mismatch";
}
