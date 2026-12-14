import { describe, expect, test } from "bun:test";
import {
  applyVerdictToItem,
  deriveReaderState,
  deriveLinkInfo,
  classifyArticleFailure,
  VERDICT_TTL_MS,
  verdictIsFresh,
  type ArticleVerdict,
} from "./articleVerdicts";
import type { NewsItem } from "./schema";

// 2026-12-13 修复 B：失败回写 + 负缓存 + 分级 TTL + 错误分类。
// DB 读写（recordVerdict/getFreshVerdict/overlayVerdicts）由本地隔离库
// 集成验证覆盖；这里测纯函数：分类、TTL、叠加降级、过期恢复。

const item: NewsItem = {
  rank: 2,
  title: "AP story",
  url: "https://news.google.com/rss/articles/CBMiX",
  source: "AP News",
  publishedAt: "2026-12-13T02:18:00Z",
  canonicalUrl: "https://apnews.com/article/abc",
  urlStatus: "resolved",
  readable: true,
  articleReadable: true,
};

function verdict(partial: Partial<ArticleVerdict>): ArticleVerdict {
  const now = Date.now();
  return {
    urlKey: "https://apnews.com/article/abc",
    canonicalUrl: "https://apnews.com/article/abc",
    verdict: "failed",
    category: "blocked",
    httpStatus: 403,
    reason: "原文站拒绝访问（HTTP 403）",
    checkedAt: now,
    expiresAt: now + VERDICT_TTL_MS.blocked,
    ...partial,
  };
}

describe("错误分类（403/404/超时/5xx 不一概处理）", () => {
  test("HTTP 状态优先分类", () => {
    expect(classifyArticleFailure("http-error", 403)).toBe("blocked");
    expect(classifyArticleFailure("http-error", 401)).toBe("blocked");
    expect(classifyArticleFailure("blocked", 429)).toBe("rate-limited");
    expect(classifyArticleFailure("http-error", 404)).toBe("not-found");
    expect(classifyArticleFailure("http-error", 410)).toBe("not-found");
    expect(classifyArticleFailure("http-error", 500)).toBe("server-error");
    expect(classifyArticleFailure("http-error", 503)).toBe("server-error");
    expect(classifyArticleFailure("http-error", 504)).toBe("timeout");
  });
  test("无 HTTP 状态时用 failureCode", () => {
    expect(classifyArticleFailure("timeout", undefined)).toBe("timeout");
    expect(classifyArticleFailure("network", undefined)).toBe("network");
    expect(classifyArticleFailure("paywall", undefined)).toBe("paywall");
    expect(classifyArticleFailure("no-content", undefined)).toBe("no-content");
    expect(classifyArticleFailure(undefined, undefined)).toBe("http-error");
  });
});

describe("分级 TTL", () => {
  test("策略类长、瞬时类短", () => {
    expect(VERDICT_TTL_MS.blocked).toBe(24 * 3600_000);
    expect(VERDICT_TTL_MS["not-found"]).toBe(24 * 3600_000);
    expect(VERDICT_TTL_MS.timeout).toBe(30 * 60_000);
    expect(VERDICT_TTL_MS.network).toBe(30 * 60_000);
    expect(VERDICT_TTL_MS["server-error"]).toBe(3600_000);
    expect(VERDICT_TTL_MS["rate-limited"]).toBe(3600_000);
    expect(VERDICT_TTL_MS.blocked).toBeGreaterThan(VERDICT_TTL_MS.timeout);
  });
  test("过期判定恢复待验证", () => {
    const expired = verdict({ expiresAt: Date.now() - 1 });
    expect(verdictIsFresh(expired)).toBe(false);
    const out = applyVerdictToItem(item, expired);
    expect(out.readerState).toBe("unverified");
    expect(out.articleVerdict).toBeUndefined();
  });
});

describe("失败回写叠加", () => {
  test("403 失败降级：不再标已解析，带类别与状态", () => {
    const out = applyVerdictToItem(item, verdict({}));
    expect(out.readable).toBe(false);
    expect(out.articleReadable).toBe(false);
    expect(out.articleVerdict).toBe("verified-failed");
    expect(out.articleFailureCategory).toBe("blocked");
    expect(out.articleFailureLabel).toBe("原文站拒绝访问");
    expect(out.articleHttpStatus).toBe(403);
    // 阶段1.3问题1：失败分支 readerStatus 不再漏写，与五态一致
    expect(out.readerState).toBe("verified-failed");
    expect(out.readerStatus).toBe("verified-failed");
  });
  test("404/超时/5xx 文案各不相同", () => {
    const nf = applyVerdictToItem(item, verdict({ category: "not-found", httpStatus: 404 }));
    const to = applyVerdictToItem(item, verdict({ category: "timeout", httpStatus: undefined as never }));
    const se = applyVerdictToItem(item, verdict({ category: "server-error", httpStatus: 502 }));
    expect(nf.articleFailureLabel).toBe("原文不存在");
    expect(to.articleFailureLabel).toBe("抓取超时");
    expect(se.articleFailureLabel).toBe("原文站服务器错误");
  });
  test("成功判定覆盖失败语义：已验证可读", () => {
    const out = applyVerdictToItem(
      { ...item, readable: false },
      verdict({ verdict: "ok", category: null, httpStatus: null }),
    );
    expect(out.readable).toBe(true);
    expect(out.articleVerdict).toBe("verified-readable");
    expect(out.readerState).toBe("verified-full");
    expect(out.readerStatus).toBe("verified-full");
  });
  test("无判定派生 unverified（有真实地址）", () => {
    const out = applyVerdictToItem(item, null);
    expect(out.readerState).toBe("unverified");
    expect(out.readerStatus).toBe("unverified");
    expect(out.articleVerdict).toBeUndefined();
  });
  test("无真实地址派生 unresolvable", () => {
    const gn: NewsItem = {
      rank: 1, title: "GN", url: "https://news.google.com/rss/articles/CBMiY",
      source: "X", publishedAt: null, urlStatus: "google-news-unresolvable",
      readable: false, articleReadable: false,
    };
    const out = applyVerdictToItem(gn, null);
    expect(out.readerState).toBe("unresolvable");
    expect(out.readable).toBe(false);
  });
  test("合格摘要派生 summary-only 且永不计全文", () => {
    const out = applyVerdictToItem(item, verdict({ summaryQualified: true }));
    expect(out.readerState).toBe("summary-only");
    expect(out.readable).toBe(false);
    expect(out.articleVerdict).toBe("verified-failed");
  });
});

import { domainCircuitDecision } from "./articleVerdicts";
describe("阶段3 域名熔断", () => {
const now = Date.now();
const v = (host: string, minsAgo: number, category: any = "blocked") => ({
canonicalUrl: `https://${host}/a`, verdict: "failed" as const, category, checkedAt: now - minsAgo * 60000,
});
test("同域名3次失败熔断10分钟", () => {
const d = domainCircuitDecision([v("apnews.com",1),v("www.apnews.com",2),v("apnews.com",3)], "apnews.com", now);
expect(d.open).toBe(true); expect(d.failures).toBe(3);
});
test("2次不熔断、他域名不计、内容类不计", () => {
expect(domainCircuitDecision([v("apnews.com",1),v("apnews.com",2)], "apnews.com", now).open).toBe(false);
expect(domainCircuitDecision([v("a.com",1),v("b.com",1),v("c.com",1)], "a.com", now).open).toBe(false);
expect(domainCircuitDecision([v("apnews.com",1,"no-content"),v("apnews.com",1,"no-content"),v("apnews.com",1,"no-content")], "apnews.com", now).open).toBe(false);
});
test("熔断过期自动恢复", () => {
expect(domainCircuitDecision([v("apnews.com",11),v("apnews.com",12),v("apnews.com",13)], "apnews.com", now).open).toBe(false);
});
});

describe("deriveReaderState 五态互斥（阶段1.3第一批）", () => {
  const gn: NewsItem = {
    rank: 1, title: "GN", url: "https://news.google.com/rss/articles/CBMiZ",
    source: "X", publishedAt: null, urlStatus: "google-news-unresolvable", readable: false,
  };
  test("判定×地址×摘要全组合恰落一态", () => {
    const cases: [NewsItem, ArticleVerdict | null, string][] = [
      [item, verdict({ verdict: "ok", category: null, httpStatus: null }), "verified-full"],
      [item, verdict({ summaryQualified: true }), "summary-only"],
      [item, verdict({}), "verified-failed"],
      [item, null, "unverified"],
      [item, verdict({ expiresAt: Date.now() - 1 }), "unverified"],
      [gn, null, "unresolvable"],
      [gn, verdict({ expiresAt: Date.now() - 1 }), "unresolvable"],
      [{ ...gn, originalUrl: "https://example.com/a" }, null, "unverified"],
    ];
    for (const [it, v, want] of cases) expect(deriveReaderState(it, v)).toBe(want);
    // 计数和=总数
    const counts = new Map<string, number>();
    for (const [it, v] of cases) {
      const st = deriveReaderState(it, v);
      counts.set(st, (counts.get(st) ?? 0) + 1);
    }
    expect([...counts.values()].reduce((a, b) => a + b, 0)).toBe(cases.length);
  });
});

describe("判定留痕（阶段1.3第二批）：只记录不改判定", () => {
  test("带留痕字段的判定五态不变，旧 parserVersion 不触发版本失效", () => {
    const traced = verdict({
      parserVersion: 1, extractionStrategy: "readability", paragraphs: 12,
      chars: 3456, titleScore: 0.9123, finalDomain: "apnews.com",
    });
    expect(deriveReaderState(item, traced)).toBe("verified-failed");
    expect(verdictIsFresh(traced)).toBe(true);
    const okTraced = verdict({
      verdict: "ok", category: null, httpStatus: null,
      parserVersion: 2, extractionStrategy: "dom-article", paragraphs: 3,
      chars: 216, titleScore: 1, finalDomain: "news.cctv.com",
    });
    expect(deriveReaderState(item, okTraced)).toBe("verified-full");
    // 留痕缺失（旧记录 null）同样不影响判定
    const legacy = verdict({ parserVersion: null, extractionStrategy: null });
    expect(deriveReaderState(item, legacy)).toBe("verified-failed");
  });
});

describe("链接正名（阶段1.5）：只标注证据等级，不改判定", () => {
  const direct: NewsItem = {
    rank: 1, title: "BBC Persian story", url: "https://www.bbc.com/persian/articles/x",
    source: "BBC فارسی（波斯语）", publishedAt: null,
    originalUrl: "https://www.bbc.com/persian/articles/x",
    canonicalUrl: "https://www.bbc.com/persian/articles/x",
    sourceDomain: "feeds.bbci.co.uk", urlStatus: "direct",
  };
  test("直连未验证 direct-unverified，别名组判 alias", () => {
    const info = deriveLinkInfo(direct, null);
    expect(info.linkKind).toBe("direct-unverified");
    expect(info.linkDomain).toBe("bbc.com");
    expect(info.domainConsistency).toBe("alias");
  });
  test("判定 ok 且 finalDomain 实证才 verified，跨别名域名仍 alias", () => {
    const ok = verdict({ verdict: "ok", category: null, httpStatus: null, finalDomain: "bbc.com" });
    expect(deriveLinkInfo(direct, ok).linkKind).toBe("verified");
    const failed = verdict({ finalDomain: "bbc.com" });
    expect(deriveLinkInfo(direct, failed).linkKind).toBe("direct-unverified");
  });
  test("resolved/title-matched/unresolvable 分级", () => {
    expect(deriveLinkInfo({ ...direct, urlStatus: "resolved" }, null).linkKind).toBe("resolved");
    expect(deriveLinkInfo({ ...direct, urlStatus: "title-matched" }, null).linkKind).toBe("title-matched");
    const none = deriveLinkInfo({ urlStatus: "google-news-unresolvable" }, null);
    expect(none.linkKind).toBe("unresolvable");
    expect(none.domainConsistency).toBe("unknown");
  });
  test("applyVerdictToItem 同批派生链接字段，五态不变", () => {
    const out = applyVerdictToItem(direct, null);
    expect(out.linkKind).toBe("direct-unverified");
    expect(out.readerState).toBe("unverified");
  });
});
