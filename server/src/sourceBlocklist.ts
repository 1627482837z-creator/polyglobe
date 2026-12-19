/**
 * 来源拉黑（2026-12-19 Ethan 指令：先把路透社拉黑）。
 * 命中的条目不进入抓取池、公开列表、头条与验证队列；
 * 不改判定/质量门，只是来源层排除，口径诚实标注于此。
 */
const BLOCKED_HOSTS = ["reuters.com", "reutersagency.com"];
const BLOCKED_SOURCE_NAMES = new Set(["reuters", "路透社", "路透"]);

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
