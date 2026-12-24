/**
 * B2 单测：规则预筛、信源分级、校验门（数字/日期/专名/机构名/原文依据）、
 * 增量复用、批量调模型、门槛与 hysteresis、只读接口与诚实降级。
 * 全部用内存 SQLite + mock fetch。
 */
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { NewsItem } from "../schema";
import { prefilterBatch, prefilterOne } from "./prefilter";
import { validateSelectionItem } from "./validate";
import { decideSelected, sourceTier, TIER_THRESHOLDS } from "./sourceTiers";
import {
  buildSelectionResponse,
  collectCandidates,
  contentHashFor,
  itemKeyFor,
  liveKeysOf,
  loadExistingAnalyses,
  nextResumeDelayMs,
  readSelection,
  runSelectionJob,
  selectionModelStatus,
} from "./selection";
import { closedCircuitState } from "./circuit";
import { saveCircuit } from "./llm";
import { PROMPT_VERSION } from "./prompts";

// ---------- helpers ----------
function memDb(): Database {
  const db = new Database(":memory:");
  db.exec(readFileSync(join(import.meta.dir, "../../../drizzle/0022_ai_intel.sql"), "utf-8"));
  return db;
}

const ENV: Record<string, string | undefined> = {
  AI_API_KEY: "test-key-not-real",
  AI_API_BASE: "https://glm.test/api/paas/v4",
  AI_MODEL: "glm-4.7-flash",
  AI_MIN_INTERVAL_MS: "0",
  AI_BUDGET_PER_MINUTE: "1000",
  AI_BUDGET_PER_HOUR: "10000",
  AI_BUDGET_PER_DAY: "100000",
};

const T0 = 1_700_000_000_000;

function item(over: Partial<NewsItem> & { title: string; url: string }): NewsItem {
  return { rank: 1, source: "Reuters", publishedAt: "2026-12-23T08:00:00.000Z", ...over } as NewsItem;
}

function okResponse(content: unknown): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: typeof content === "string" ? content : JSON.stringify(content) }, finish_reason: "stop" }],
      usage: { prompt_tokens: 300, completion_tokens: 120, total_tokens: 420 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function mockFetch(responses: (() => Response)[]) {
  const calls: { body: Record<string, unknown> }[] = [];
  let i = 0;
  const fn = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls.push({ body: JSON.parse(String(init?.body ?? "{}")) });
    const make = responses[Math.min(i, responses.length - 1)];
    i++;
    return make();
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const M_FED = {
  title: "Fed raises interest rates by 0.5% to 4.5%",
  summary: "The US Federal Reserve raised its benchmark rate by half a point on Tuesday.",
};
const V_FED = {
  id: "c1",
  keep: true,
  score: 78,
  category: "经济市场",
  countries: ["USA"],
  titleZh: "美联储宣布加息0.5个百分点",
  summaryZh: "美联储宣布将基准利率上调0.5个百分点，至4.5%。这是其紧缩周期中的最新一次加息，市场关注后续路径。",
  reasonZh: "利率升至4.5%，影响全球市场",
  basis: "Fed raises interest rates by 0.5% to 4.5%",
};

// ---------- 信源分级 ----------
describe("信源分级与门槛（T1 55 / T2 65 / T3 76）", () => {
  test("名称与域名匹配；未收录默认 T2", () => {
    expect(sourceTier("Reuters")).toBe(1);
    expect(sourceTier("BBC News")).toBe(1);
    expect(sourceTier("新华社")).toBe(1);
    expect(sourceTier("Some Local Paper")).toBe(2);
    expect(sourceTier("百家号")).toBe(3);
    expect(sourceTier("搜狐号")).toBe(3);
    expect(sourceTier("Unknown", "www.reuters.com")).toBe(1);
    expect(sourceTier("Unknown", "edition.bbc.co.uk")).toBe(1);
    expect(sourceTier("Unknown", "msn.com")).toBe(3);
    expect(sourceTier("")).toBe(2);
  });

  test("门槛数值与 hysteresis（已入选降 6 分才撤出）", () => {
    expect(TIER_THRESHOLDS).toEqual({ 1: 55, 2: 65, 3: 76 });
    expect(decideSelected({ score: 64, tier: 2, keep: true, prevSelected: false })).toBe(false);
    expect(decideSelected({ score: 65, tier: 2, keep: true, prevSelected: false })).toBe(true);
    expect(decideSelected({ score: 59, tier: 2, keep: true, prevSelected: true })).toBe(true);
    expect(decideSelected({ score: 58, tier: 2, keep: true, prevSelected: true })).toBe(false);
    expect(decideSelected({ score: 75, tier: 3, keep: true, prevSelected: false })).toBe(false);
    expect(decideSelected({ score: 99, tier: 3, keep: true, prevSelected: false })).toBe(true);
    expect(decideSelected({ score: 76, tier: 3, keep: true, prevSelected: false })).toBe(true);
    expect(decideSelected({ score: 99, tier: 1, keep: false, prevSelected: true })).toBe(false);
  });
});

// ---------- 规则预筛 ----------
describe("规则预筛 PASS / BLOCK / UNKNOWN", () => {
  test("广告/引流/过短/无内容 → BLOCK；完整 → PASS；信息少 → UNKNOWN", () => {
    expect(prefilterOne({ key: "a", title: "广告：点击查看详情" }).label).toBe("BLOCK");
    expect(prefilterOne({ key: "a", title: "Hi" }).label).toBe("BLOCK");
    expect(prefilterOne({ key: "a", title: "！！！……" }).label).toBe("BLOCK");
    expect(prefilterOne({ key: "a", title: "Sponsored: buy now" }).label).toBe("BLOCK");
    expect(prefilterOne({ key: "a", title: "Fed raises interest rates by 0.5% to 4.5% in surprise move" }).label).toBe("PASS");
    expect(prefilterOne({ key: "a", title: "Storm hits", summary: "" }).label).toBe("UNKNOWN");
    expect(prefilterOne({ key: "a", title: "Storm hits coast", summary: "The storm made landfall early on Tuesday, officials said." }).label).toBe("PASS");
  });

  test("全快照归一标题重复：保留首条，其余 BLOCK", () => {
    const v = prefilterBatch([
      { key: "k1", title: "Fed raises interest rates by 0.5% to 4.5% in surprise move" },
      { key: "k2", title: "Fed raises interest rates by 0.5% to 4.5% in surprise move!" },
      { key: "k3", title: "Typhoon hits Philippines coast, 12 dead" },
    ]);
    expect(v.get("k1")!.label).toBe("PASS");
    expect(v.get("k2")!.label).toBe("BLOCK");
    expect(v.get("k2")!.reason).toContain("同题重复");
    expect(v.get("k3")!.label).toBe("PASS");
  });
});

// ---------- 校验门 ----------
describe("校验门：数字/日期/专名/机构名/原文依据", () => {
  test("合法输出通过（英文原文 + 中文摘要）", () => {
    const r = validateSelectionItem(V_FED, M_FED);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.score).toBe(78);
      expect(r.value.category).toBe("经济市场");
      expect(r.value.countries).toEqual(["USA"]);
      expect(r.value.basis).toBe(V_FED.basis);
    }
  });

  test("basis 非原文逐字子串 → 剔除", () => {
    const r = validateSelectionItem({ ...V_FED, basis: "Fed raises rates by 0.5%" }, M_FED);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reasons.join(";")).toContain("basis 非原文逐字子串");
  });

  test("数字无原文依据 → 剔除；英文月份→数字月份换算（December 23 → 12月23日）通过", () => {
    const bad = validateSelectionItem(
      { ...V_FED, summaryZh: "美联储宣布将基准利率上调0.5个百分点，至4.5%。市场预计年内还将加息30个基点。" },
      M_FED,
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reasons.join(";")).toContain("数字无原文依据：30");

    const dec = validateSelectionItem(
      {
        keep: true,
        score: 70,
        category: "突发",
        countries: ["PHL"],
        titleZh: "风暴12月23日登陆",
        summaryZh: "风暴于12月23日登陆，造成3人死亡，当地救援仍在进行中。",
        reasonZh: "风暴致3人死亡",
        basis: "made landfall on December 23",
      },
      { title: "Storm hits coast", summary: "The storm made landfall on December 23, killing 3 people." },
    );
    expect(dec.ok).toBe(true);
  });

  test("拉丁专名 / 引号实体 / 中文机构名新增 → 剔除；国家前缀机构译名放行", () => {
    const pn = validateSelectionItem(
      { ...V_FED, titleZh: "OpenAI 宣布加息0.5个百分点" },
      M_FED,
    );
    expect(pn.ok).toBe(false);
    if (!pn.ok) expect(pn.reasons.join(";")).toContain("专名未在原文出现：OpenAI");

    const q = validateSelectionItem(
      { ...V_FED, summaryZh: "美联储主席「张三」宣布将基准利率上调0.5个百分点，至4.5%。" },
      M_FED,
    );
    expect(q.ok).toBe(false);
    if (!q.ok) expect(q.reasons.join(";")).toContain("引号实体未在原文出现：张三");

    const org = validateSelectionItem(
      {
        keep: true,
        score: 70,
        category: "经济市场",
        countries: ["USA"],
        titleZh: "幸福银行宣布加息0.5个百分点",
        summaryZh: "幸福银行宣布将基准利率上调0.5个百分点，市场关注后续路径。",
        reasonZh: "利率变动影响市场",
        basis: "raised its benchmark rate by half a point",
      },
      M_FED,
    );
    expect(org.ok).toBe(false);
    if (!org.ok) expect(org.reasons.join(";")).toContain("中文机构/地名未在原文出现：幸福银行");

    const treasury = validateSelectionItem(
      {
        keep: true,
        score: 72,
        category: "经济市场",
        countries: ["USA"],
        titleZh: "美国财政部宣布新措施",
        summaryZh: "美国财政部宣布新的经济措施，市场正在评估其影响。",
        reasonZh: "财政部新措施影响市场",
        basis: "The U.S. Treasury Department announced new measures",
      },
      { title: "Treasury announces new measures", summary: "The U.S. Treasury Department announced new measures on Tuesday." },
    );
    expect(treasury.ok).toBe(true);
  });

  test("空泛禁用词 / markdown / 长度不合规 → 剔除；keep=false 只校验 score", () => {
    const banned = validateSelectionItem({ ...V_FED, reasonZh: "重磅消息值得关注" }, M_FED);
    expect(banned.ok).toBe(false);
    if (!banned.ok) expect(banned.reasons.join(";")).toContain("空泛禁用词");

    const md = validateSelectionItem({ ...V_FED, summaryZh: "- 美联储宣布将基准利率上调0.5个百分点，至4.5%。" }, M_FED);
    expect(md.ok).toBe(false);

    const tooShort = validateSelectionItem({ ...V_FED, titleZh: "加息" }, M_FED);
    expect(tooShort.ok).toBe(false);

    const skipped = validateSelectionItem(
      { id: "c3", keep: false, score: 30, category: "随意", countries: [], titleZh: "", summaryZh: "", reasonZh: "", basis: "" },
      M_FED,
    );
    expect(skipped.ok).toBe(true);
    if (skipped.ok) {
      expect(skipped.value.keep).toBe(false);
      expect(skipped.value.titleZh).toBe("");
      expect(skipped.value.category).toBe("其他");
    }
  });
});

// ---------- collectCandidates ----------
describe("候选收集：预筛 + 信源等级 + 增量复用", () => {
  const channels = [
    {
      id: "global",
      items: [
        item({ title: "Fed raises interest rates by 0.5% to 4.5%", url: "https://example.com/a1", source: "Reuters" }),
        item({ title: "Brief storm", url: "https://example.com/a2", source: "Local Paper" }),
        item({ title: "Fed raises interest rates by 0.5% to 4.5%", url: "https://example.com/a3", source: "AP" }),
        item({ title: "广告：点击查看详情", url: "https://example.com/a4", source: "Spam" }),
      ],
    },
  ];

  test("BLOCK 不进 toRun；PASS 排在 UNKNOWN 前；Reuters→T1、Local Paper→T2", () => {
    const c = collectCandidates(channels, new Map());
    expect(c.total).toBe(4);
    expect(c.blocked).toBe(2); // 同题重复 + 广告
    expect(c.reused).toBe(0);
    expect(c.toRun.map((x) => x.url)).toEqual(["https://example.com/a1", "https://example.com/a2"]);
    expect(c.toRun[0]!.prefilter).toBe("PASS");
    expect(c.toRun[0]!.tier).toBe(1);
    expect(c.toRun[1]!.prefilter).toBe("UNKNOWN");
    expect(c.toRun[1]!.tier).toBe(2);
  });

  test("contentHash + promptVersion 相同 → 复用不重算；内容变了 → 重新进入 toRun", () => {
    const first = collectCandidates(channels, new Map());
    const a1 = first.toRun.find((x) => x.url === "https://example.com/a1")!;
    const map = new Map([
      [a1.itemKey, { contentHash: a1.contentHash, promptVersion: PROMPT_VERSION, selected: true }],
    ]);
    const second = collectCandidates(channels, map);
    expect(second.reused).toBe(1);
    expect(second.toRun.map((x) => x.url)).toEqual(["https://example.com/a2"]);

    const changedChannels = [
      { id: "global", items: [item({ title: "Fed raises interest rates by 0.5% to 4.5%", url: "https://example.com/a1", source: "Reuters", summary: "Updated summary text." })] },
    ];
    const third = collectCandidates(changedChannels, map);
    expect(third.reused).toBe(0);
    expect(third.toRun).toHaveLength(1);
    expect(third.toRun[0]!.contentHash).not.toBe(a1.contentHash);
  });

  test("itemKey 稳定：同频道同 URL 相同；链接优先 canonicalUrl > originalUrl > url", () => {
    expect(itemKeyFor("global", "https://example.com/a1/")).toBe(itemKeyFor("global", "https://www.example.com/a1"));
    expect(itemKeyFor("global", "https://example.com/a1")).not.toBe(itemKeyFor("cn", "https://example.com/a1"));
    const c = collectCandidates(
      [{ id: "cn", items: [item({ title: "Fed raises interest rates by 0.5% to 4.5%", url: "https://news.google.com/x", canonicalUrl: "https://example.com/real", source: "Reuters" })] }],
      new Map(),
    );
    expect(c.toRun[0]!.url).toBe("https://example.com/real");
  });
});

// ---------- runSelectionJob ----------
describe("runSelectionJob：批量调模型 → 校验 → 入库 → 门槛", () => {
  const snapshot = {
    channels: [
      {
        id: "global",
        items: [
          item({ title: M_FED.title, summary: M_FED.summary, url: "https://example.com/a1", source: "Reuters" }),
          item({
            title: "Typhoon hits Philippines coast, 12 dead",
            summary: "Typhoon Kaye made landfall in the northern Philippines, leaving at least 12 people dead.",
            url: "https://example.com/a2",
            source: "BBC",
          }),
          item({ title: "Celebrity launches new perfume brand", summary: "A celebrity launched a new perfume brand on Monday.", url: "https://example.com/a3", source: "Daily Star" }),
          item({ title: "Apple announces new iPhone model", summary: "Apple announced a new iPhone model at an event.", url: "https://example.com/a4", source: "Reuters" }),
          item({ title: "Local team wins regional cup final", summary: "The local team won the regional cup final on Sunday.", url: "https://example.com/a5", source: "Local Paper" }),
          item({ title: "City opens new public library", summary: "The city opened a new public library on Tuesday.", url: "https://example.com/a6", source: "Local Paper" }),
        ],
      },
    ],
  };

  const modelOutput = {
    items: [
      { ...V_FED, id: "c1" },
      {
        id: "c2",
        keep: true,
        score: 80,
        category: "突发",
        countries: ["PHL"],
        titleZh: "台风袭击菲律宾北部致12人死亡",
        summaryZh: "台风在菲律宾北部登陆，造成至少12人死亡，当地官员警告仍有洪水风险。",
        reasonZh: "菲律宾遭台风袭击，至少12人死亡",
        basis: "leaving at least 12 people dead",
      },
      { id: "c3", keep: false, score: 30, category: "文体", countries: [], titleZh: "", summaryZh: "", reasonZh: "", basis: "" },
      {
        id: "c4",
        keep: true,
        score: 82,
        category: "科技科学",
        countries: ["USA"],
        titleZh: "苹果公司发布新手机",
        summaryZh: "苹果公司发布新款手机，预计销量将增长30%。",
        reasonZh: "新品发布引发关注",
        basis: "Apple announced a new iPhone model",
      },
      {
        id: "c5",
        keep: true,
        score: 70,
        category: "文体",
        countries: [],
        titleZh: "本地球队夺得地区杯赛冠军",
        summaryZh: "本地球队于周日赢得地区杯赛决赛，球迷在赛后庆祝胜利。",
        reasonZh: "本地球队夺冠",
        basis: "this quote is not in the material",
      },
      {
        id: "c6",
        keep: true,
        score: 50,
        category: "社会民生",
        countries: [],
        titleZh: "该市新公共图书馆开放",
        summaryZh: "该市新公共图书馆于周二开放，为市民提供阅读与借阅服务。当地居民对此表示欢迎。",
        reasonZh: "公共图书馆开放提供阅读服务",
        basis: "The city opened a new public library on Tuesday.",
      },
    ],
  };

  test("一批 6 条：2 条入选、2 条校验剔除、1 条 keep=false、1 条未达门槛；只写 ai_analyses", async () => {
    const db = memDb();
    const { fn, calls } = mockFetch([() => okResponse(modelOutput)]);
    const r = await runSelectionJob({ sqlite: db, env: ENV, fetchFn: fn, now: () => T0, snapshot });
    expect(r.status).toBe("ok");
    expect(r.batches).toBe(1);
    expect(r.processed).toBe(6);
    expect(r.accepted).toBe(4);
    expect(r.rejected).toBe(2);
    expect(r.selected).toBe(2);
    expect(calls).toHaveLength(1);
    // 请求规范：thinking disabled + json_object
    expect(calls[0]!.body.thinking).toEqual({ type: "disabled" });
    expect(calls[0]!.body.response_format).toEqual({ type: "json_object" });

    const rows = db.query("SELECT url, selected, score, source_tier, category, title_zh, evidence_json FROM ai_analyses ORDER BY score DESC").all() as {
      url: string; selected: number; score: number; source_tier: number; category: string; title_zh: string; evidence_json: string;
    }[];
    expect(rows).toHaveLength(6); // 4 条 accepted + 2 条 rejected（记 hash 防重复送模型，分数 0、无 AI 文本）
    expect(rows.filter((x) => x.selected === 1).map((x) => x.url)).toEqual(["https://example.com/a2", "https://example.com/a1"]);
    expect(rows.filter((x) => x.score > 0)).toHaveLength(4);
    expect(rows[0]!.source_tier).toBe(1);
    expect(JSON.parse(rows[0]!.evidence_json)).toEqual({ basis: "leaving at least 12 people dead" });

    // 读接口：只读，按分数降序，带原文链接与 AI 标识
    const resp = buildSelectionResponse(db, { env: ENV, now: T0 });
    expect(resp.available).toBe(true);
    if (resp.available) {
      expect(resp.degraded).toBe(false);
      expect(resp.items.map((x) => x.url)).toEqual(["https://example.com/a2", "https://example.com/a1"]);
      expect(resp.items[0]!.aiGenerated).toBe(true);
      expect(resp.items[0]!.evidence).toBe("leaving at least 12 people dead");
      expect(resp.items[0]!.source).toBe("BBC");
      expect(resp.items[0]!.sourceTier).toBe(1);
    }

    // ai_calls 回执：1 条 ok，tokens 入库
    const call = db.query("SELECT state, tokens_in, tokens_out, purpose FROM ai_calls").get() as {
      state: string; tokens_in: number; tokens_out: number; purpose: string;
    };
    expect(call).toEqual({ state: "ok", tokens_in: 300, tokens_out: 120, purpose: "selection" });

    // 再跑一轮：全部复用，不再调模型
    const second = await runSelectionJob({ sqlite: db, env: ENV, fetchFn: fn, now: () => T0 + 60_000, snapshot });
    expect(second.status).toBe("skipped");
    expect(second.reason).toBe("no_candidates");
    expect(second.reused).toBe(6);
    expect(second.blocked).toBe(0);
    expect(calls).toHaveLength(1);
  });

  test("只读接口：liveKeys 过滤、channel 过滤、limit 生效", async () => {
    const db = memDb();
    const { fn } = mockFetch([() => okResponse(modelOutput)]);
    await runSelectionJob({ sqlite: db, env: ENV, fetchFn: fn, now: () => T0, snapshot });
    const live = liveKeysOf(snapshot.channels);
    const onlyA1 = new Set([itemKeyFor("global", "https://example.com/a1")]);
    const resp = buildSelectionResponse(db, { env: ENV, now: T0, liveKeys: onlyA1 });
    expect(resp.available).toBe(true);
    if (resp.available) expect(resp.items.map((x) => x.url)).toEqual(["https://example.com/a1"]);

    expect(readSelection(db, { channel: "cn", now: T0 })).toHaveLength(0);
    expect(readSelection(db, { limit: 1, now: T0 })).toHaveLength(1);
    expect(live.size).toBe(6);
    // 无 key → off
    const off = buildSelectionResponse(db, { env: { ...ENV, AI_API_KEY: "" }, now: T0 });
    expect(off.available).toBe(false);
    if (!off.available) expect(off.reason).toBe("off");
  });
});

// ---------- 门槛 hysteresis ----------
describe("入选门槛 hysteresis（已入选降 6 分才撤出）", () => {
  function makeOut(score: number) {
    return {
      items: [
        {
          id: "c1",
          keep: true,
          score,
          category: "社会民生",
          countries: [],
          titleZh: "市议会批准新预算方案",
          summaryZh: "市议会批准一项120的预算方案，用于未来一年的道路与学校开支。",
          reasonZh: "预算方案影响本地民生开支",
          basis: "city council approved a 120 million dollar budget plan",
        },
      ],
    };
  }
  const mkSnapshot = (summary: string) => ({
    channels: [
      {
        id: "global",
        items: [item({ title: "City council approves 120 million dollar budget plan", summary, url: "https://example.com/b1", source: "Local Paper" })],
      },
    ],
  });

  test("70 入选 → 内容更新后 60 仍保留（≥65-6）→ 再更新 55 撤出（<59）", async () => {
    const db = memDb();
    let clock = T0;
    const { fn, calls } = mockFetch([
      () => okResponse(makeOut(70)),
      () => okResponse(makeOut(60)),
      () => okResponse(makeOut(55)),
    ]);
    const r1 = await runSelectionJob({ sqlite: db, env: ENV, fetchFn: fn, now: () => clock, snapshot: mkSnapshot("The city council approved a 120 million dollar budget plan on Tuesday.") });
    expect(r1.selected).toBe(1);
    expect(readSelection(db, { now: clock })).toHaveLength(1);

    clock += 60_000;
    const r2 = await runSelectionJob({ sqlite: db, env: ENV, fetchFn: fn, now: () => clock, snapshot: mkSnapshot("The city council approved a 120 million dollar budget plan on Tuesday, officials said.") });
    expect(r2.selected).toBe(1);
    expect(readSelection(db, { now: clock })).toHaveLength(1);

    clock += 60_000;
    const r3 = await runSelectionJob({ sqlite: db, env: ENV, fetchFn: fn, now: () => clock, snapshot: mkSnapshot("The city council approved a 120 million dollar budget plan on Tuesday, final vote.") });
    expect(r3.selected).toBe(0);
    expect(readSelection(db, { now: clock })).toHaveLength(0);
    expect(calls).toHaveLength(3);
  });
});

// ---------- 诚实降级 ----------
describe("GLM 不可用时诚实降级（429 / 熔断）", () => {
  const snapshot = {
    channels: [
      {
        id: "global",
        items: [item({ title: "Robust earthquake hits northern region", summary: "A 6.8 magnitude earthquake struck the region early on Wednesday.", url: "https://example.com/q1", source: "Reuters" })],
      },
    ],
  };

  test("连续 429：前 3 轮 degraded busy，第 4 轮不再发请求；无结果时接口返回 available:false", async () => {
    const db = memDb();
    let clock = T0;
    const { fn, calls } = mockFetch([() => new Response(JSON.stringify({ code: "1302", message: "rate limit" }), { status: 429 })]);
    for (let i = 0; i < 3; i++) {
      const r = await runSelectionJob({ sqlite: db, env: ENV, fetchFn: fn, now: () => clock, snapshot });
      expect(r.status).toBe("degraded");
      expect(r.reason).toBe("busy");
      expect(r.accepted).toBe(0);
    }
    expect(calls).toHaveLength(3);
    const s1 = selectionModelStatus(db, ENV, clock);
    expect(s1.state).toBe("busy");
    expect(s1.retryAfterSec).toBe(60);
    const resp1 = buildSelectionResponse(db, { env: ENV, now: clock });
    expect(resp1.available).toBe(false);
    if (!resp1.available) {
      expect(resp1.reason).toBe("busy");
      expect(resp1.retryAfterSec).toBe(60);
      expect(resp1.items).toEqual([]);
    }

    // 冷却期内第 4 轮：直接返回 busy，不发请求
    const r4 = await runSelectionJob({ sqlite: db, env: ENV, fetchFn: fn, now: () => clock, snapshot });
    expect(r4.status).toBe("degraded");
    expect(r4.reason).toBe("busy");
    expect(calls).toHaveLength(3);

    // 冷却结束 → 模型恢复 → 自动恢复出结果
    clock += 60_001;
    const { fn: fn2 } = mockFetch([
      () => okResponse({ items: [{ id: "c1", keep: true, score: 84, category: "突发", countries: ["JPN"], titleZh: "日本北部发生6.8级地震", summaryZh: "日本北部发生6.8级地震，当地部门已发布警报并展开排查。", reasonZh: "强震突发影响当地安全", basis: "A 6.8 magnitude earthquake struck the region early on Wednesday." }] }),
    ]);
    const r5 = await runSelectionJob({ sqlite: db, env: ENV, fetchFn: fn2, now: () => clock, snapshot });
    expect(r5.status).toBe("ok");
    expect(r5.selected).toBe(1);
    const resp2 = buildSelectionResponse(db, { env: ENV, now: clock });
    expect(resp2.available).toBe(true);
    if (resp2.available) expect(resp2.degraded).toBe(false);
  });

  test("已有成功结果但模型当前熔断：仍返回缓存结果并标 degraded + status.state=outage", async () => {
    const db = memDb();
    const { fn } = mockFetch([
      () => okResponse({ items: [{ id: "c1", keep: true, score: 84, category: "突发", countries: ["JPN"], titleZh: "日本北部发生6.8级地震", summaryZh: "日本北部发生6.8级地震，当地部门已发布警报并展开排查。", reasonZh: "强震突发影响当地安全", basis: "A 6.8 magnitude earthquake struck the region early on Wednesday." }] }),
    ]);
    await runSelectionJob({ sqlite: db, env: ENV, fetchFn: fn, now: () => T0, snapshot });
    const open = closedCircuitState();
    open.circuit.openUntil = T0 + 300_000;
    saveCircuit(db, open, T0);
    const resp = buildSelectionResponse(db, { env: ENV, now: T0 + 1_000 });
    expect(resp.available).toBe(true);
    if (resp.available) {
      expect(resp.degraded).toBe(true);
      expect(resp.status.state).toBe("outage");
      expect(resp.status.retryAfterSec).toBe(299);
    }
  });

  test("无 key → 任务 skipped off，接口 available:false reason=off", async () => {
    const db = memDb();
    const { fn, calls } = mockFetch([() => okResponse({ items: [] })]);
    const r = await runSelectionJob({ sqlite: db, env: { ...ENV, AI_API_KEY: "" }, fetchFn: fn, now: () => T0, snapshot });
    expect(r.status).toBe("skipped");
    expect(r.reason).toBe("off");
    expect(calls).toHaveLength(0);
    const resp = buildSelectionResponse(db, { env: { ...ENV, AI_API_KEY: "" }, now: T0 });
    expect(resp.available).toBe(false);
    if (!resp.available) expect(resp.reason).toBe("off");
  });

  test("自动续跑判定：仅 budget/busy/outage 按 retryAfterSec 续跑，其余不续跑", () => {
    const base = { batches: 0, processed: 0, accepted: 0, rejected: 0, missing: 0, selected: 0, reused: 0, blocked: 0 };
    expect(nextResumeDelayMs({ status: "degraded", reason: "budget", retryAfterSec: 37, ...base })).toBe(38_000);
    expect(nextResumeDelayMs({ status: "degraded", reason: "busy", retryAfterSec: 60, ...base })).toBe(61_000);
    expect(nextResumeDelayMs({ status: "degraded", reason: "outage", retryAfterSec: 299, ...base })).toBe(300_000);
    // 超过上限按 15 分钟封顶；偏小按 5 秒兜底；缺省 retryAfterSec 按 60 秒
    expect(nextResumeDelayMs({ status: "degraded", reason: "outage", retryAfterSec: 5000, ...base })).toBe(900_000);
    expect(nextResumeDelayMs({ status: "degraded", reason: "budget", retryAfterSec: 1, ...base })).toBe(5_000);
    expect(nextResumeDelayMs({ status: "degraded", reason: "budget", ...base })).toBe(61_000);
    // 不可自动恢复 / 需人工修配置 / 正常结束 → 不续跑
    expect(nextResumeDelayMs({ status: "degraded", reason: "unknown", retryAfterSec: 60, ...base })).toBeNull();
    expect(nextResumeDelayMs({ status: "degraded", reason: "budget", retryAfterSec: 0, ...base })).toBe(61_000);
    expect(nextResumeDelayMs({ status: "degraded", reason: "refused", retryAfterSec: 1800, ...base })).toBeNull();
    expect(nextResumeDelayMs({ status: "degraded", reason: "auth", retryAfterSec: 1800, ...base })).toBeNull();
    expect(nextResumeDelayMs({ status: "degraded", reason: "unusable", ...base })).toBeNull();
    expect(nextResumeDelayMs({ status: "ok", ...base })).toBeNull();
    expect(nextResumeDelayMs({ status: "skipped", reason: "no_candidates", ...base })).toBeNull();
  });
});

// ---------- B2 验收修正：漏配 / 降级不写负面缓存；401/403 独立暂停 ----------
describe("B2 验收修正：负面缓存边界与鉴权失败", () => {
  const twoItems = {
    channels: [
      {
        id: "global",
        items: [
          item({ title: M_FED.title, summary: M_FED.summary, url: "https://example.com/m1", source: "Reuters" }),
          item({
            title: "Typhoon hits Philippines coast, 12 dead",
            summary: "Typhoon Kaye made landfall in the northern Philippines, leaving at least 12 people dead.",
            url: "https://example.com/m2",
            source: "BBC",
          }),
        ],
      },
    ],
  };
  const typhoonOut = {
    id: "c2",
    keep: true,
    score: 80,
    category: "突发",
    countries: ["PHL"],
    titleZh: "台风袭击菲律宾北部致12人死亡",
    summaryZh: "台风在菲律宾北部登陆，造成至少12人死亡，当地官员警告仍有洪水风险。",
    reasonZh: "菲律宾遭台风袭击，至少12人死亡",
    basis: "leaving at least 12 people dead",
  };
  const bothOutput = { items: [{ ...V_FED, id: "c1" }, typhoonOut] };

  test("模型漏配（只回 c1、漏 c2）不写负面缓存：下一轮 c2 重新进入候选并成功", async () => {
    const db = memDb();
    const { fn, calls } = mockFetch([
      () => okResponse({ items: [{ ...V_FED, id: "c1" }] }), // 漏配 c2
      () => okResponse({ items: [{ ...typhoonOut, id: "c1" }] }), // 第二轮只有 c2 一个候选，id 重新从 c1 编号
    ]);
    const r1 = await runSelectionJob({ sqlite: db, env: ENV, fetchFn: fn, now: () => T0, snapshot: twoItems });
    expect(r1.status).toBe("ok");
    expect(r1.processed).toBe(2);
    expect(r1.accepted).toBe(1);
    expect(r1.rejected).toBe(0);
    expect(r1.missing).toBe(1);
    expect(r1.selected).toBe(1);
    expect(calls).toHaveLength(1);
    // 只写了 c1 一行；c2 没有任何"已处理"记录
    const rows1 = db.query("SELECT url, content_hash FROM ai_analyses").all() as { url: string; content_hash: string }[];
    expect(rows1).toHaveLength(1);
    expect(rows1[0]!.url).toBe("https://example.com/m1");
    expect(rows1.some((x) => x.url === "https://example.com/m2")).toBe(false);
    expect(rows1[0]!.content_hash).not.toBe("");

    // 第二轮：c1 复用不重算，只有漏配的 c2 进入 toRun
    const r2 = await runSelectionJob({ sqlite: db, env: ENV, fetchFn: fn, now: () => T0 + 60_000, snapshot: twoItems });
    expect(r2.status).toBe("ok");
    expect(r2.reused).toBe(1);
    expect(r2.processed).toBe(1);
    expect(r2.accepted).toBe(1);
    expect(r2.missing).toBe(0);
    expect(calls).toHaveLength(2);
    const urls = (db.query("SELECT url FROM ai_analyses ORDER BY url").all() as { url: string }[]).map((x) => x.url);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("example.com/m1");
  });

  test("AI_ENABLED=false / 无 Key：跳过且不写任何已处理记录", async () => {
    for (const env of [
      { ...ENV, AI_API_KEY: "" },
      { ...ENV, AI_ENABLED: "false" },
    ]) {
      const db = memDb();
      const { fn, calls } = mockFetch([() => okResponse(bothOutput)]);
      const r = await runSelectionJob({ sqlite: db, env, fetchFn: fn, now: () => T0, snapshot: twoItems });
      expect(r.status).toBe("skipped");
      expect(r.reason).toBe("off");
      expect(calls).toHaveLength(0);
      const n = (db.query("SELECT COUNT(*) AS n FROM ai_analyses").get() as { n: number }).n;
      expect(n).toBe(0);
    }
  });

  test("429 不写负面缓存：降级后下一轮重新处理并成功", async () => {
    const db = memDb();
    let clock = T0;
    const { fn, calls } = mockFetch([
      () => new Response(JSON.stringify({ code: "1305", message: "busy" }), { status: 429 }),
      () => okResponse(bothOutput),
    ]);
    const r1 = await runSelectionJob({ sqlite: db, env: ENV, fetchFn: fn, now: () => clock, snapshot: twoItems });
    expect(r1.status).toBe("degraded");
    expect(r1.reason).toBe("busy");
    expect(r1.processed).toBe(0);
    expect(r1.rejected).toBe(0);
    expect(r1.missing).toBe(0);
    expect((db.query("SELECT COUNT(*) AS n FROM ai_analyses").get() as { n: number }).n).toBe(0);

    clock += 60_000; // 过 1 分钟避开预算窗口并让 busy 冷却（首次 429 未到熔断阈值，无需等冷却）
    const r2 = await runSelectionJob({ sqlite: db, env: ENV, fetchFn: fn, now: () => clock, snapshot: twoItems });
    expect(r2.status).toBe("ok");
    expect(r2.accepted).toBe(2);
    expect(r2.selected).toBe(2);
    expect(calls).toHaveLength(2);
  });

  test("超时按 outage 停批且不写负面缓存；预算不足不写负面缓存", async () => {
    // 超时
    const db = memDb();
    let clock = T0;
    const timeoutFn = (async () => {
      throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
    }) as unknown as typeof fetch;
    const okFn = mockFetch([() => okResponse(bothOutput)]).fn;
    const r1 = await runSelectionJob({ sqlite: db, env: ENV, fetchFn: timeoutFn, now: () => clock, snapshot: twoItems });
    expect(r1.status).toBe("degraded");
    expect(r1.reason).toBe("outage");
    expect(r1.rejected).toBe(0);
    expect((db.query("SELECT COUNT(*) AS n FROM ai_analyses").get() as { n: number }).n).toBe(0);
    const timeoutRow = db.query("SELECT state, error_kind FROM ai_calls").get();
    expect(timeoutRow).toEqual({ state: "unknown", error_kind: "timeout" });
    clock += 1_000;
    const r2 = await runSelectionJob({ sqlite: db, env: ENV, fetchFn: okFn, now: () => clock, snapshot: twoItems });
    expect(r2.status).toBe("ok");
    expect(r2.accepted).toBe(2);

    // 预算不足
    const db2 = memDb();
    const okFn2 = mockFetch([() => okResponse(bothOutput)]);
    const budgetEnv = { ...ENV, AI_BUDGET_PER_MINUTE: "0" };
    const r3 = await runSelectionJob({ sqlite: db2, env: budgetEnv, fetchFn: okFn2.fn, now: () => T0, snapshot: twoItems });
    expect(r3.status).toBe("degraded");
    expect(r3.reason).toBe("budget");
    expect(okFn2.calls).toHaveLength(0);
    expect((db2.query("SELECT COUNT(*) AS n FROM ai_analyses").get() as { n: number }).n).toBe(0);
    const r4 = await runSelectionJob({ sqlite: db2, env: ENV, fetchFn: okFn2.fn, now: () => T0, snapshot: twoItems });
    expect(r4.status).toBe("ok");
    expect(r4.accepted).toBe(2);
  });

  test("401 → auth：停止批次、不写负面缓存、暂停期内不再调模型；换 Key 后自动恢复；接口返回 reason=auth", async () => {
    const db = memDb();
    let clock = T0;
    const { fn, calls } = mockFetch([
      () => new Response(JSON.stringify({ error: { code: "invalid_api_key", message: "bad key" } }), { status: 401 }),
      () => okResponse(bothOutput),
    ]);
    const r1 = await runSelectionJob({ sqlite: db, env: ENV, fetchFn: fn, now: () => clock, snapshot: twoItems });
    expect(r1.status).toBe("degraded");
    expect(r1.reason).toBe("auth");
    expect(r1.batches).toBe(0);
    expect(r1.processed).toBe(0);
    expect(r1.accepted).toBe(0);
    expect(r1.rejected).toBe(0);
    expect(r1.missing).toBe(0);
    expect(r1.retryAfterSec).toBe(1800);
    expect(calls).toHaveLength(1);
    expect((db.query("SELECT COUNT(*) AS n FROM ai_analyses").get() as { n: number }).n).toBe(0);
    expect(nextResumeDelayMs(r1)).toBeNull();
    const authRow = db.query("SELECT state, http_status, error_kind FROM ai_calls").get();
    expect(authRow).toEqual({ state: "failed", http_status: 401, error_kind: "auth_error" });

    // 暂停期内再跑：直接 auth，不发请求（不会无限重试）
    clock += 10_000;
    const r2 = await runSelectionJob({ sqlite: db, env: ENV, fetchFn: fn, now: () => clock, snapshot: twoItems });
    expect(r2.status).toBe("degraded");
    expect(r2.reason).toBe("auth");
    expect(r2.retryAfterSec).toBe(1790);
    expect(calls).toHaveLength(1);
    expect((db.query("SELECT COUNT(*) AS n FROM ai_analyses").get() as { n: number }).n).toBe(0);

    // 只读接口如实返回 auth 不可用
    const st = selectionModelStatus(db, ENV, clock);
    expect(st.state).toBe("auth");
    expect(st.retryAfterSec).toBe(1790);
    const resp = buildSelectionResponse(db, { env: ENV, now: clock });
    expect(resp.available).toBe(false);
    if (!resp.available) {
      expect(resp.reason).toBe("auth");
      expect(resp.retryAfterSec).toBe(1790);
      expect(resp.items).toEqual([]);
    }

    // 配置修复（换 Key）：自动恢复，两次请求都被处理
    const fixedEnv = { ...ENV, AI_API_KEY: "fixed-key-after-401" };
    const r3 = await runSelectionJob({ sqlite: db, env: fixedEnv, fetchFn: fn, now: () => clock, snapshot: twoItems });
    expect(r3.status).toBe("ok");
    expect(r3.accepted).toBe(2);
    expect(r3.selected).toBe(2);
    expect(calls).toHaveLength(2);
    expect(selectionModelStatus(db, fixedEnv, clock).state).toBe("ok");
    const respAfter = buildSelectionResponse(db, { env: fixedEnv, now: clock });
    expect(respAfter.available).toBe(true);
  });

  test("403 → refused：停止批次、不写负面缓存；接口 reason=refused", async () => {
    const db = memDb();
    const { fn, calls } = mockFetch([() => new Response(JSON.stringify({ error: { message: "forbidden" } }), { status: 403 })]);
    const r = await runSelectionJob({ sqlite: db, env: ENV, fetchFn: fn, now: () => T0, snapshot: twoItems });
    expect(r.status).toBe("degraded");
    expect(r.reason).toBe("refused");
    expect(r.batches).toBe(0);
    expect(r.retryAfterSec).toBe(1800);
    expect(calls).toHaveLength(1);
    expect((db.query("SELECT COUNT(*) AS n FROM ai_analyses").get() as { n: number }).n).toBe(0);
    const r2 = await runSelectionJob({ sqlite: db, env: ENV, fetchFn: fn, now: () => T0 + 5_000, snapshot: twoItems });
    expect(r2.reason).toBe("refused");
    expect(calls).toHaveLength(1);
    expect(selectionModelStatus(db, ENV, T0 + 5_000).state).toBe("refused");
    const resp = buildSelectionResponse(db, { env: ENV, now: T0 + 5_000 });
    expect(resp.available).toBe(false);
    if (!resp.available) expect(resp.reason).toBe("refused");
  });
});
test("news selection 429 fallback validates and persists actual model, never marks invalid output as selected", async()=>{
 const db=memDb();
 try {
  const snapshot={channels:[{id:"global",items:[item({...M_FED,url:"https://example.com/fed-fallback",source:"Reuters"})]}]};
  const env={...ENV,GROQ_API_KEY:"fixture-groq"};
  const {fn,calls}=mockFetch([()=>new Response("{}",{status:429}),()=>okResponse({items:[V_FED]})]);
  const result=await runSelectionJob({sqlite:db,env,fetchFn:fn,now:()=>T0,snapshot});
  expect(calls).toHaveLength(2);expect(result.accepted).toBe(1);expect(result.selected).toBe(1);
  const out=buildSelectionResponse(db,{env,now:T0});
  expect(out.available).toBe(true);
  if(out.available){expect(out.items[0]?.model).toBe("qwen/qwen3.8-27b");expect(out.model).toBe("qwen/qwen3.8-27b");expect(out.status.route).toBe("groq");}
 }finally{db.close();}
});
