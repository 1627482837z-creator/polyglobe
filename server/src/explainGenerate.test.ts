import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { judgeEligibility } from "./explain";
import {
  clearExplainCache, generateExplanation, saveExplanation, validateExplanation,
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
const goodRaw = {
  sentences: [{
    kind: "background", text: "沿海城市地震造成约20人受伤。",
    basisIds: ["m1"],
    evidence: [{ basisId: "m1", sourceExcerpt: "沿海城市地震造成约20人受伤" }],
  }],
  confidence: "medium",
};

describe("2.1b 逐句校验门", () => {
  test("正：摘录逐字子串+数字限定词绑定 → 通过，publisher/url 以材料回填", () => {
    const r = validateExplanation(goodRaw, eligible(), "mock");
    expect(r.explanation?.sentences.length).toBe(1);
    expect(r.explanation?.sentences[0].evidence[0].publisher).toBe("媒体A");
  });
  test("反：摘录改写非子串 → 剔除整条不展示", () => {
    const raw = structuredClone(goodRaw);
    raw.sentences[0].evidence[0].sourceExcerpt = "地震导致20人受伤";
    const r = validateExplanation(raw, eligible(), "mock");
    expect(r.explanation).toBeNull();
    expect(r.rejected[0].reasons.join()).toContain("逐字子串");
  });
  test("反：去掉限定词约 → 剔除", () => {
    const raw = structuredClone(goodRaw);
    raw.sentences[0].text = "沿海城市地震造成20人受伤。";
    expect(validateExplanation(raw, eligible(), "mock").explanation).toBeNull();
  });
  test("反：派生数字合计50无摘录 → 剔除", () => {
    const raw = structuredClone(goodRaw);
    raw.sentences[0].text = "两地合计50人受伤。";
    expect(validateExplanation(raw, eligible(), "mock").explanation).toBeNull();
  });
  test("反：新增中文机构名/英文专名 → 剔除", () => {
    const raw = structuredClone(goodRaw);
    raw.sentences[0].text = "某某集团与Reuters称沿海城市地震造成约20人受伤。";
    expect(validateExplanation(raw, eligible(), "mock").explanation).toBeNull();
  });
  test("反：basisIds为空/指向不存在 → 剔除", () => {
    const raw = structuredClone(goodRaw);
    raw.sentences[0].basisIds = ["m99"];
    expect(validateExplanation(raw, eligible(), "mock").explanation).toBeNull();
  });
  test("whyItMatters无影响摘录 → 固定文案不推导", () => {
    const raw = { sentences: [...goodRaw.sentences, {
      kind: "whyItMatters", text: "这将重创当地经济。", basisIds: ["m1"],
      evidence: [{ basisId: "m1", sourceExcerpt: "沿海城市地震" }],
    }] };
    const r = validateExplanation(raw, eligible(), "mock");
    const why = r.explanation?.sentences.find((s) => s.kind === "whyItMatters");
    expect(why?.text).toBe("影响范围尚不明确");
    expect(why?.fixed).toBe(true);
  });
  test("冲突数字确定结论 → 剔除；并列标注出入多basis → 通过", () => {
    const conflicted = judgeEligibility([
      item({ title: "事故造成20人受伤" }),
      item({ source: "媒体B", title: "事故造成30人受伤", canonicalUrl: "https://b.com/2" }),
    ]);
    expect(conflicted.conflicts.length).toBeGreaterThan(0);
    const bad = { sentences: [{ kind: "background", text: "事故造成20人受伤。", basisIds: ["m1"],
      evidence: [{ basisId: "m1", sourceExcerpt: "事故造成20人受伤" }] }] };
    expect(validateExplanation(bad, conflicted, "mock").explanation).toBeNull();
    const ok = { sentences: [{ kind: "background", text: "不同媒体报道存在出入，受伤人数为20人与30人。",
      basisIds: ["m1", "m2"],
      evidence: [
        { basisId: "m1", sourceExcerpt: "事故造成20人受伤" },
        { basisId: "m2", sourceExcerpt: "事故造成30人受伤" },
      ] }] };
    expect(validateExplanation(ok, conflicted, "mock").explanation).not.toBeNull();
  });
});

describe("2.1b 生成入口（mock隔离，无key零生成）", () => {
  test("insufficient 资格门零调用", async () => {
    let called = 0;
    const r = await generateExplanation("ev-x", judgeEligibility([item({ readerState: "unverified" })]), {
      env: { EXPLAIN_ENABLED: "1", TRANSLATION_API_KEY: "test-only" },
      fetchFn: (async () => { called++; throw new Error("不应调用"); }) as typeof fetch,
    });
    expect(r.status).toBe("insufficient");
    expect(called).toBe(0);
  });
  test("开关关/无key → 零生成零调用", async () => {
    let called = 0;
    const fetchFn = (async () => { called++; throw new Error("不应调用"); }) as typeof fetch;
    expect((await generateExplanation("ev-x", eligible(), { env: {}, fetchFn })).status).toBe("disabled");
    expect((await generateExplanation("ev-x", eligible(), { env: { EXPLAIN_ENABLED: "1" }, fetchFn })).status).toBe("no-key");
    expect(called).toBe(0);
  });
  test("mock生成+校验+缓存命中+落库留痕", async () => {
    clearExplainCache();
    let called = 0;
    const fetchFn = (async () => {
      called++;
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(goodRaw) } }],
        usage: { total_tokens: 123 },
      }), { status: 200 });
    }) as typeof fetch;
    const env = { EXPLAIN_ENABLED: "1", TRANSLATION_API_KEY: "test-only", TRANSLATION_MODEL: "mock-model" };
    const r1 = await generateExplanation("ev-1", eligible(), { env, fetchFn });
    expect(r1.status).toBe("ok");
    expect(r1.log.usageTokens).toBe(123);
    expect(r1.log.sentencesKept).toBe(1);
    const r2 = await generateExplanation("ev-1", eligible(), { env, fetchFn });
    expect(r2.status).toBe("cache-hit");
    expect(called).toBe(1);
    const sqlite = new Database(":memory:");
    sqlite.exec(`CREATE TABLE event_explanations (event_key TEXT, material_hash TEXT, state TEXT,
      explanation_json TEXT, rejected_json TEXT, log_json TEXT, created_at TEXT,
      PRIMARY KEY (event_key, material_hash))`);
    saveExplanation(sqlite, "ev-1", eligible(), r1);
    const row = sqlite.query("SELECT state FROM event_explanations").get() as { state: string };
    expect(row.state).toBe("eligible");
  });
  test("mock HTTP失败 → 负缓存降级信息不足", async () => {
    clearExplainCache();
    let called = 0;
    const fetchFn = (async () => { called++; return new Response("err", { status: 500 }); }) as typeof fetch;
    const env = { EXPLAIN_ENABLED: "1", TRANSLATION_API_KEY: "test-only" };
    const r1 = await generateExplanation("ev-2", eligible(), { env, fetchFn });
    expect(r1.status).toBe("http-error");
    expect(r1.explanation).toBeNull();
    const r2 = await generateExplanation("ev-2", eligible(), { env, fetchFn });
    expect(r2.status).toBe("negative-cache");
    expect(called).toBe(1);
  });
});
