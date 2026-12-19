// 正文翻译成员校验（2026-12-19）：此前未验证条目只按 itemUrls 精确字符串
// 命中当前快照，快照切换/URL 形态变化（www、尾斜杠）就误报“已下线”，
// 翻译链根本没被调用。修复三层认人，仍不做开放代理：
// 1) storyId（服务端下发的条目指纹）优先匹配当前快照；
// 2) itemUrls 与快照条目 url/originalUrl/canonicalUrl 规范化比较；
// 3) 阅读租约：文章成功打开时服务端记下该条目（30 分钟），阅读期间
//    条目轮换出快照也能凭 storyId 翻译；租约内容只来自服务端快照，
//    不接受客户端自报链接。失败原因用 code 区分，不再一律“已下线”。
import { sameArticleUrl } from "./articleUrl";

export type MemberItem = {
  storyId?: string;
  title: string;
  source: string;
  url: string;
  originalUrl?: string;
  canonicalUrl?: string;
};

export type MembershipResult =
  | { ok: true; item: MemberItem; via: "storyId" | "url" | "reading-lease" }
  | { ok: false; code: string; message: string };

const STORY_ID_RE = /^[a-f0-9]{64}$/;
export const isStoryId = (v: unknown): v is string =>
  typeof v === "string" && STORY_ID_RE.test(v);

const itemUrlsOf = (i: MemberItem) =>
  [i.url, i.originalUrl, i.canonicalUrl].filter((u): u is string => !!u);

/** 在当前快照里认人：storyId 优先，其次规范化 URL。 */
export function findSnapshotMember(
  items: MemberItem[],
  identity: { storyId?: unknown; itemUrls?: unknown },
): MembershipResult {
  if (isStoryId(identity.storyId)) {
    const byStory = items.find((i) => i.storyId === identity.storyId);
    if (byStory) return { ok: true, item: byStory, via: "storyId" };
  }
  const urls = Array.isArray(identity.itemUrls)
    ? identity.itemUrls.filter((u): u is string => typeof u === "string" && !!u)
    : [];
  if (urls.length) {
    const byUrl = items.find((i) =>
      itemUrlsOf(i).some((candidate) => urls.some((u) => sameArticleUrl(candidate, u))),
    );
    if (byUrl) return { ok: true, item: byUrl, via: "url" };
  }
  if (identity.storyId !== undefined && !isStoryId(identity.storyId) && !urls.length) {
    return {
      ok: false,
      code: "invalid-story-id",
      message: "报道标识无效，无法确认要翻译的文章。",
    };
  }
  return {
    ok: false,
    code: "not-in-snapshot",
    message: "此报道已不在当前新闻列表中，无法翻译；可打开原文阅读。",
  };
}

/** 服务端按快照链接取正文：优先规范/原始链接，Google News 中转不当原文。 */
export function pickReadUrl(item: MemberItem): string | null {
  return (
    [item.canonicalUrl, item.originalUrl, item.url].find(
      (u) => u && !u.includes("news.google.com"),
    ) ?? null
  );
}

export const NO_DIRECT_URL = {
  code: "no-direct-url",
  message: "此报道暂无可直接抓取的原文链接，无法翻译；可打开原文阅读。",
} as const;

/** 阅读租约：打开文章成功时登记，30 分钟内凭 storyId 认人。 */
export function createReadingLeases(ttlMs = 30 * 60_000) {
  const leases = new Map<string, { item: MemberItem; expiresAt: number }>();
  return {
    remember(item: MemberItem, now = Date.now()) {
      if (!isStoryId(item.storyId)) return;
      // 只存服务端快照字段的副本，客户端无法借租约塞任意链接。
      leases.set(item.storyId, {
        item: {
          storyId: item.storyId,
          title: item.title,
          source: item.source,
          url: item.url,
          originalUrl: item.originalUrl,
          canonicalUrl: item.canonicalUrl,
        },
        expiresAt: now + ttlMs,
      });
      // 顺手清过期，避免无界增长。
      for (const [k, v] of leases) if (v.expiresAt <= now) leases.delete(k);
    },
    recall(storyId: unknown, now = Date.now()): MembershipResult | null {
      if (!isStoryId(storyId)) return null;
      const lease = leases.get(storyId);
      if (!lease) return null;
      if (lease.expiresAt <= now) {
        leases.delete(storyId);
        return {
          ok: false,
          code: "reading-lease-expired",
          message: "阅读会话已过期且此报道不在当前列表中，请重新打开后再翻译。",
        };
      }
      return { ok: true, item: lease.item, via: "reading-lease" };
    },
  };
}
