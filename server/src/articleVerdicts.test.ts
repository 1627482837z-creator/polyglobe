import { describe, expect, test } from "bun:test";
import {
  applyVerdictToItem,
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
    expect(applyVerdictToItem(item, expired)).toEqual(item);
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
  });
  test("无判定原样（待验证）", () => {
    expect(applyVerdictToItem(item, null)).toEqual(item);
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
