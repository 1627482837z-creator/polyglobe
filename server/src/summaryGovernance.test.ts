import { describe, expect, test } from "bun:test";
import {
  isTitleEchoSummary,
  qualifySummary,
} from "./summaryGovernance";
import { cleanFeedSummary } from "./rss";
import { deriveReaderState, type ArticleVerdict } from "./articleVerdicts";

describe("标题回声拦截（第三批）", () => {
  test("英文标题+媒体名是回声", () => {
    expect(
      isTitleEchoSummary(
        "‘The first major clip election’: Democrats race to build out digital operations for 2028 Politico",
        "‘The first major clip election’: Democrats race to build out digital operations for 2028",
        "Politico",
      ),
    ).toBe(true);
  });
  test("中文标题+媒体名+Google News样板尾巴是回声", () => {
    expect(
      isTitleEchoSummary(
        "低温蓝色预警：7省区部分地区日平均气温较历史同期偏低7℃以上 央视网 在Google 新闻上查看更多头条新闻和观点",
        "低温蓝色预警：7省区部分地区日平均气温较历史同期偏低7℃以上",
        "央视网",
      ),
    ).toBe(true);
  });
  test("各语言Google News样板尾巴与相关报道列表是回声", () => {
    expect(isTitleEchoSummary(
      "El expresidente de la Generalitat Pasqual Maragall, en estado grave RTVE.es Ver más titulares y perspectivas en Google News",
      "El expresidente de la Generalitat Pasqual Maragall, en estado grave", "RTVE.es")).toBe(true);
    expect(isTitleEchoSummary(
      "Cape Town restaurants probed for imposing 10% service fees despite recent ruling News24 NCC cracks down on restaurants adding automatic 10% service fees to customers’ bills IOL Cape Town restaurants face investigation over 10% service fees Cape Town ETC",
      "Cape Town restaurants probed for imposing 10% service fees despite recent ruling", "News24")).toBe(true);
    expect(isTitleEchoSummary(
      "밤사이 전국 대부분 비…강원 산지 최대 40cm 대설 KBS 뉴스 Google 뉴스에서 헤드라인 및 의견 더보기",
      "밤사이 전국 대부분 비…강원 산지 최대 40cm 대설", "KBS 뉴스")).toBe(true);
  });
  test("标题后跟真实增量内容不误杀", () => {
    expect(
      isTitleEchoSummary(
        "City council approves new transit plan. The measure passed 8-3 after a late-night debate, funding bus lanes and two new stations over five years.",
        "City council approves new transit plan",
        "Example News",
      ),
    ).toBe(false);
  });
  test("cleanFeedSummary 拒绝回声、保留真实摘要", () => {
    expect(
      cleanFeedSummary(
        "Markets rally as inflation cools for a third month Reuters",
        "Markets rally as inflation cools for a third month",
        "Reuters",
      ),
    ).toBeUndefined();
    expect(
      cleanFeedSummary(
        "Stocks rose on Tuesday after new data showed inflation cooling for a third straight month, easing pressure on the central bank.",
        "Markets rally as inflation cools",
        "Reuters",
      ),
    ).toContain("Stocks rose");
  });
});

describe("qualifySummary 标题/来源核对", () => {
  const real =
    "Officials said the pipeline restarted on Monday after repairs, restoring exports through the terminal following a week-long outage.";
  test("标题来源一致且非回声 -> 合格", () => {
    expect(
      qualifySummary({
        paragraphs: [real],
        storedTitle: "Pipeline restarts after repairs",
        storedSource: "Reuters",
        expectedTitle: "Pipeline restarts after repairs",
        expectedSource: "Reuters",
      }).qualified,
    ).toBe(true);
  });
  test("他文摘要（标题不一致）拒绝", () => {
    const q = qualifySummary({
      paragraphs: [real],
      storedTitle: "Pipeline restarts after repairs",
      storedSource: "Reuters",
      expectedTitle: "Local team wins championship in overtime thriller",
      expectedSource: "Reuters",
    });
    expect(q).toEqual({ qualified: false, reason: "title-mismatch" });
  });
  test("来源不一致拒绝", () => {
    const q = qualifySummary({
      paragraphs: [real],
      storedTitle: "Pipeline restarts after repairs",
      storedSource: "Reuters",
      expectedTitle: "Pipeline restarts after repairs",
      expectedSource: "Politico",
    });
    expect(q).toEqual({ qualified: false, reason: "source-mismatch" });
  });
  test("回声摘要拒绝", () => {
    const q = qualifySummary({
      paragraphs: ["Pipeline restarts after repairs Reuters"],
      storedTitle: "Pipeline restarts after repairs",
      storedSource: "Reuters",
      expectedTitle: "Pipeline restarts after repairs",
      expectedSource: "Reuters",
    });
    expect(q.qualified).toBe(false);
  });
});

describe("summary-only 派生（永不计全文）", () => {
  const base: ArticleVerdict = {
    urlKey: "https://example.com/a",
    canonicalUrl: null,
    verdict: "failed",
    category: "blocked",
    httpStatus: 401,
    reason: "blocked",
    checkedAt: Date.now(),
    expiresAt: Date.now() + 3600_000,
  };
  test("失败+合格摘要 -> summary-only；失败无摘要 -> verified-failed", () => {
    expect(
      deriveReaderState({ readable: true }, { ...base, summaryQualified: 1 }),
    ).toBe("summary-only");
    expect(deriveReaderState({ readable: true }, { ...base, summaryQualified: null }))
      .toBe("verified-failed");
  });
});

describe("直播宣传语摘要过滤（2026-12-18 压测）", () => {
  test("ABC LIVE 宣传语不合格，真摘要不受影响", async () => {
    const { isLivePromoSummary } = await import("./summaryGovernance");
    expect(isLivePromoSummary("24/7 coverage of breaking news and live events")).toBe(true);
    expect(isLivePromoSummary("Bodies of 6 more miners recovered, toll goes up to 42 as rescue continues")).toBe(false);
    const q = qualifySummary({
      paragraphs: ["24/7 coverage of breaking news and live events"],
      storedTitle: "LIVE: ABC News Live", storedSource: "ABC News",
      expectedTitle: "LIVE: ABC News Live", expectedSource: "ABC News",
    });
    expect(q).toEqual({ qualified: false, reason: "live-promo" });
  });
});
