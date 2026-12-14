import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { judgeEligibility } from "./explain";
import { computeObjectiveSignals } from "./explainSignals";
import {
  clearExplainCache, generateExplanation, persistExplanation,
} from "./explainGenerate";
import type { NewsItem } from "./schema";

function item(partial: Partial<NewsItem>): NewsItem {
  return {
    rank: 1, title: "沿海城市地震造成约20人受伤", url: "https://example.com/a",
    source: "媒体A", publishedAt: "2026-12-14T00:00:00Z", publishedAtKind: "exact",
    readerState: "verified-full", canonicalUrl: "https://a.com/1", ...partial,
  } as NewsItem;
}
function eligible() {
  return judgeEligibility([
    item({}),
    item({ source: "媒体B", title: "地震袭击沿海城市救援展开", canonicalUrl: "https://b.com/1" }),
  ]);
}
const env = { EXPLAIN_ENABLED: "1", TRANSLATION_API_KEY: "mock-key" };
const goodBody = {
  choices: [{ message: { content: JSON.stringify({
    sentences: [{
      kind: "background", text: "沿海城市地震造成约20人受伤。",
      basisIds: ["m1"],
      evidence: [{ basisId: "m1", sourceExcerpt: "沿海城市地震造成约20人受伤" }],
    }],
    confidence: "medium",
  }) } }],
  usage: { total_tokens: 10 },
};

describe("2.2 客观信号层", () => {
  test("逐项信号带口径与分母，不合成综合分", () => {
    const items = [item({}), item({ source: "媒体B", title: "地震袭击沿海城市救援展开", canonicalUrl: "https://b.com/1" })];
    const sig = computeObjectiveSignals(items, judgeEligibility(items), ["cn", "global"],
      { keyword: "地震", score: 3, recentCount: 6, baselineCount: 2, channelCount: 4, viewCount: 9, reason: "升温" },
      new Date("2026-12-14T02:00:00Z"));
    expect(sig.map((s) => s.key)).toEqual(
      ["independentSources", "verifiedFull", "channelSpread", "freshness", "conflicts", "hotBurst"]);
    expect(sig[1].value).toBe("2/2 条");
    expect(sig.every((s) => s.methodology.length > 0)).toBe(true);
  });
  test("无exact时间不冒充新鲜度", () => {
    const items = [item({ publishedAtKind: "unknown", publishedAt: null })];
    const sig = computeObjectiveSignals(items, judgeEligibility(items));
    expect(sig.find((s) => s.key === "freshness")?.value).toBe("时间未提供");
  });
});

describe("2.2 上线前检查：超时/重复请求/落库失败", () => {
  test("并发同键只发起一次调用", async () => {
    clearExplainCache();
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 20));
      return { ok: true, json: async () => goodBody };
    }) as unknown as typeof fetch;
    const [a, b] = await Promise.all([
      generateExplanation("ev1", eligible(), { env, fetchFn }),
      generateExplanation("ev1", eligible(), { env, fetchFn }),
    ]);
    expect(calls).toBe(1);
    expect(a.explanation).not.toBeNull();
    expect(b.explanation).toEqual(a.explanation);
  });
  test("超时失败进负缓存，重复请求不重打", async () => {
    clearExplainCache();
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      throw new DOMException("timeout", "TimeoutError");
    }) as unknown as typeof fetch;
    const first = await generateExplanation("ev2", eligible(), { env, fetchFn });
    const second = await generateExplanation("ev2", eligible(), { env, fetchFn });
    expect(first.status).toBe("http-error");
    expect(second.status).toBe("negative-cache");
    expect(calls).toBe(1);
  });
  test("进程重启后查库命中不重复生成", async () => {
    clearExplainCache();
    const db = new Database(":memory:");
    db.run(`CREATE TABLE event_explanations (event_key TEXT, material_hash TEXT, state TEXT,
      explanation_json TEXT, rejected_json TEXT, log_json TEXT, created_at TEXT,
      PRIMARY KEY(event_key, material_hash))`);
    let calls = 0;
    const fetchFn = (async () => { calls++; return { ok: true, json: async () => goodBody }; }) as unknown as typeof fetch;
    const e = eligible();
    const first = await generateExplanation("ev3", e, { env, fetchFn, sqlite: db });
    expect(persistExplanation(db, "ev3", e, first).persisted).toBe(true);
    clearExplainCache(); // 模拟重启：内存缓存丢失
    const second = await generateExplanation("ev3", e, { env, fetchFn, sqlite: db });
    expect(second.status).toBe("cache-hit");
    expect(second.explanation?.sentences[0].evidence[0].publisher).toBe("媒体A");
    expect(calls).toBe(1);
  });
  test("落库失败不阻塞，依据完整且日志记录持久化失败", async () => {
    clearExplainCache();
    const fetchFn = (async () => ({ ok: true, json: async () => goodBody })) as unknown as typeof fetch;
    const e = eligible();
    const result = await generateExplanation("ev4", e, { env, fetchFn });
    const broken = new Database(":memory:"); // 无表，写入必失败
    const r = persistExplanation(broken, "ev4", e, result);
    expect(r.persisted).toBe(false);
    expect(result.explanation?.sentences[0].evidence.length).toBe(1);
    expect(result.log.rejectionReasons.join()).toContain("持久化失败");
  });
});
