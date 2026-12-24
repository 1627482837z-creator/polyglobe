/**
 * B3 单测：48h 窗口与 24h 半衰期热度、同源只计一次、并查集、规则召回、
 * 仅接受高置信度 SAME_OCCURRENCE 合并、模型失败降级不覆盖、规则回退、只读响应。
 * 全部用内存 SQLite + mock fetch，不打真实网络、不读 .env。
 */
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { NewsItem } from "../schema";
import {
  acceptedModelMergeIds,
  buildHotResponse,
  collectHotCandidates,
  computeHeat,
  DisjointSet,
  heatIndex,
  HOT_WINDOW_MS,
  MAX_MODEL_PAIRS_PER_RUN,
  recallAmbiguousPairs,
  ruleClusterCandidates,
  runGroupingJob,
  type HotSnapshotChannel,
} from "./grouping";

const HOUR = 3600_000;
const NOW = Date.parse("2026-12-23T12:00:00.000Z");

const ENV: Record<string, string | undefined> = {
  AI_API_KEY: "test-key-not-real",
  AI_API_BASE: "https://glm.test/api/paas/v4",
  AI_MODEL: "glm-4.7-flash",
  AI_MIN_INTERVAL_MS: "0",
  AI_BUDGET_PER_MINUTE: "1000",
  AI_BUDGET_PER_HOUR: "10000",
  AI_BUDGET_PER_DAY: "100000",
};

const ENV_OFF: Record<string, string | undefined> = {};

function memDb(): Database {
  const db = new Database(":memory:");
  db.exec(readFileSync(join(import.meta.dir, "../../../drizzle/0022_ai_intel.sql"), "utf-8"));
  return db;
}

function item(over: Partial<NewsItem> & { title: string; url: string }): NewsItem {
  return {
    rank: 1,
    source: "Reuters",
    publishedAt: new Date(NOW - HOUR).toISOString(),
    summary: "Summary text.",
    ...over,
  } as NewsItem;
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

function seedAnalysis(
  db: Database,
  key: string,
  over: { titleZh?: string; summaryZh?: string; countries?: string[]; score?: number; selected?: number } = {},
) {
  db.query(
    `INSERT INTO ai_analyses
       (item_key, url, channel_id, source, score, selected, title_zh, summary_zh, countries_json, analyzed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    key,
    "https://example.test/a",
    "jp",
    "Reuters",
    over.score ?? 82,
    over.selected ?? 1,
    over.titleZh ?? "日本本州近海发生6.8级地震",
    over.summaryZh ?? "日本本州近海发生6.8级地震，气象厅发布海啸预警。",
    JSON.stringify(over.countries ?? ["JPN"]),
    NOW - 30 * 60_000,
  );
}

function jpPair(): HotSnapshotChannel[] {
  return [
    {
      id: "jp",
      name: "日本",
      items: [
        item({
          title: "Japan earthquake magnitude 6.8 strikes off Honshu coast",
          url: "https://example.test/reuters-japan-quake",
          source: "Reuters",
          publishedAt: new Date(NOW - 2 * HOUR).toISOString(),
        }),
        item({
          title: "日本本州近海发生6.8级地震 发布海啸预警",
          url: "https://example.test/nhk-japan-quake",
          source: "NHK",
          publishedAt: new Date(NOW - 1 * HOUR).toISOString(),
        }),
      ],
    },
  ];
}

// ---------- 热度 ----------

describe("热度公式：48h 窗口 / 24h 半衰期 / 独立来源去重 / ×10", () => {
  test("同源大小写与空白归一化后只取最新证据时间计一次；固定样例 15.0", () => {
    const keys = ["a", "b", "c"].map((k) => `https://example.test/${k}`);
    const base = {
      sourceDomain: null as string | null,
      channelId: "global",
    };
    const res = computeHeat(
      [
        { ...base, source: "Reuters", publishedMs: NOW },
        { ...base, source: " reuters ", publishedMs: NOW - 12 * HOUR },
        { ...base, source: "AP", publishedMs: NOW - 24 * HOUR },
      ],
      NOW,
    );
    expect(keys.length).toBe(3);
    expect(res.participants).toBe(2);
    expect(res.sources.map((s) => s.key)).toEqual(["s:reuters", "s:ap"]);
    expect(res.sources[0]!.latestMs).toBe(NOW);
    expect(res.rawHeat).toBeCloseTo(1.5, 10);
    expect(res.heat).toBe(15);
  });

  test("24h 半衰期样例：6h 前 Reuters + 24h 前 AP → 13.4", () => {
    const res = computeHeat(
      [
        { source: "Reuters", publishedMs: NOW - 6 * HOUR, sourceDomain: null, channelId: "global" },
        { source: "AP", publishedMs: NOW - 24 * HOUR, sourceDomain: null, channelId: "global" },
      ],
      NOW,
    );
    expect(res.participants).toBe(2);
    expect(res.heat).toBe(13.4);
    expect(heatIndex(1.3408964)).toBe(13.4);
  });

  test("48h 边界：恰好 48h 与未来时间不计入，47.999h 计入", () => {
    const atBoundary = computeHeat(
      [{ source: "Reuters", publishedMs: NOW - HOT_WINDOW_MS, sourceDomain: null, channelId: "global" }],
      NOW,
    );
    expect(atBoundary.participants).toBe(0);
    expect(atBoundary.heat).toBe(0);

    const future = computeHeat(
      [{ source: "Reuters", publishedMs: NOW + 1, sourceDomain: null, channelId: "global" }],
      NOW,
    );
    expect(future.participants).toBe(0);

    const inside = computeHeat(
      [{ source: "Reuters", publishedMs: NOW - HOT_WINDOW_MS + 1, sourceDomain: null, channelId: "global" }],
      NOW,
    );
    expect(inside.participants).toBe(1);
    expect(inside.heat).toBeGreaterThan(2.4);
    expect(inside.heat).toBeLessThan(2.6);
  });

  test("候选收集剔除恰好 48h、缺失/非法发布时间与重复 key", () => {
    const channels: HotSnapshotChannel[] = [
      {
        id: "global",
        items: [
          item({ title: "A valid recent story headline", url: "https://example.test/a", publishedAt: new Date(NOW - HOUR).toISOString() }),
          item({ title: "B boundary story headline", url: "https://example.test/b", publishedAt: new Date(NOW - HOT_WINDOW_MS).toISOString() }),
          item({ title: "C missing date headline", url: "https://example.test/c", publishedAt: "" }),
          item({ title: "D duplicate valid headline", url: "https://example.test/a", source: "AP", publishedAt: new Date(NOW - 2 * HOUR).toISOString() }),
        ],
      },
    ];
    const cands = collectHotCandidates(channels, NOW);
    expect(cands.length).toBe(1);
    expect(cands[0]!.title).toContain("A valid recent");
  });
});

// ---------- 并查集与规则召回 ----------

describe("并查集与规则召回", () => {
  test("并查集传递合并；重复合并返回 false", () => {
    const dsu = new DisjointSet(["a", "b", "c", "d"]);
    expect(dsu.union("a", "b")).toBe(true);
    expect(dsu.union("b", "c")).toBe(true);
    expect(dsu.union("a", "c")).toBe(false);
    expect(dsu.find("c")).toBe(dsu.find("a"));
    expect(dsu.find("d")).not.toBe(dsu.find("a"));
    expect([...dsu.groups().values()].map((g) => g.sort())).toContainEqual(["a", "b", "c"]);
  });

  test("规则召回合并同标题不同来源；同来源、跨脚本、超窗不合并", () => {
    const snap: HotSnapshotChannel[] = [
      {
        id: "global",
        items: [
          item({ title: "Severe earthquake strikes northern Japan coast with tsunami warning", url: "https://example.test/r1", source: "Reuters" }),
          item({ title: "Severe earthquake strikes northern Japan coast with tsunami warning", url: "https://example.test/a1", source: "AP" }),
          item({ title: "Severe earthquake strikes northern Japan coast with tsunami warning", url: "https://example.test/r2", source: "Reuters" }),
          item({ title: "日本北部沿海发生强烈地震 气象厅发布海啸预警", url: "https://example.test/n1", source: "NHK" }),
          item({ title: "Severe earthquake strikes northern Japan coast with tsunami warning", url: "https://example.test/old", source: "BBC", publishedAt: new Date(NOW - 49 * HOUR).toISOString() }),
        ],
      },
    ];
    const cands = collectHotCandidates(snap, NOW);
    expect(cands.length).toBe(4);
    const rule = ruleClusterCandidates(cands);
    const sizes = rule.groups.map((g) => g.length).sort((a, b) => b - a);
    // r1(Reuters) 与 r2(Reuters) 之间不直接连边，但都因与 a1(AP) 同标题而传递并入同一次事件
    expect(sizes).toEqual([3, 1]);
    const merged = rule.groups.find((g) => g.length === 3)!;
    expect(merged.map((c) => c.source).sort()).toEqual(["AP", "Reuters", "Reuters"]);
    expect(merged.map((c) => c.url)).toContain("https://example.test/r1");
    expect(merged.map((c) => c.url)).toContain("https://example.test/r2");
    expect(merged.map((c) => c.url)).not.toContain("https://example.test/old");
    expect(merged.map((c) => c.url)).not.toContain("https://example.test/n1");
    expect(rule.edges).toBe(2);
  });

  test("同来源且无第三来源桥接时不合并", () => {
    const snap: HotSnapshotChannel[] = [
      {
        id: "global",
        items: [
          item({ title: "Severe earthquake strikes northern Japan coast with tsunami warning", url: "https://example.test/r1", source: "Reuters" }),
          item({ title: "Severe earthquake strikes northern Japan coast with tsunami warning", url: "https://example.test/r2", source: "reuters" }),
        ],
      },
    ];
    const cands = collectHotCandidates(snap, NOW);
    const rule = ruleClusterCandidates(cands);
    expect(rule.groups.map((g) => g.length)).toEqual([1, 1]);
    expect(rule.edges).toBe(0);
  });

  test("快照既有 eventId 直接合并；跨脚本仅靠模型召回", () => {
    const snap: HotSnapshotChannel[] = [
      {
        id: "jp",
        items: [
          item({ title: "Cabinet approves new budget proposal for coastal rail", url: "https://example.test/a", source: "Reuters", eventId: "E1" }),
          item({ title: "日本内阁通过沿海铁路预算案 地方知事表示欢迎", url: "https://example.test/b", source: "NHK", eventId: "E1" }),
        ],
      },
    ];
    const cands = collectHotCandidates(snap, NOW);
    const rule = ruleClusterCandidates(cands);
    expect(rule.groups.length).toBe(1);
    expect(rule.groups[0]!.length).toBe(2);
    expect(rule.edges).toBe(1);
  });

  test("模型候选对召回：最多 12 对，按信号排序，同源排除", () => {
    const items: NewsItem[] = [];
    const titles = [
      "Coastal railway funding plan approved by cabinet ministers",
      "Central bank raises interest rate amid inflation pressure",
      "New typhoon warning issued for southern island chain",
      "Trade delegation signs semiconductor export agreement",
      "Parliament debates revised election law amendment",
      "Museum opens ancient bronze exhibition in capital",
    ];
    for (let i = 0; i < titles.length; i++) {
      items.push(
        item({
          title: titles[i]!,
          url: `https://example.test/p${i}`,
          source: `Source${i}`,
        }),
      );
    }
    const channels: HotSnapshotChannel[] = [{ id: "jp", items }];
    const cands = collectHotCandidates(channels, NOW);
    const rule = ruleClusterCandidates(cands);
    const pairs = recallAmbiguousPairs(cands, rule.dsu, new Map());
    expect(pairs.length).toBe(MAX_MODEL_PAIRS_PER_RUN);
    expect(pairs.length).toBe(12);
    expect(pairs.map((p) => p.id)).toEqual(Array.from({ length: 12 }, (_, i) => `p${i + 1}`));
    const cap3 = recallAmbiguousPairs(cands, rule.dsu, new Map(), 3);
    expect(cap3.length).toBe(3);
  });
});

// ---------- 模型解析与任务 ----------

describe("模型结果解析：仅接受高置信度 SAME_OCCURRENCE", () => {
  const ids = new Set(["p1", "p2", "p3", "p4"]);

  test("SAME_OCCURRENCE ≥0.75 接受；SAME_STORY/ROUNDUP/UNRELATED/低置信度/未知 id 不并", () => {
    const accepted = acceptedModelMergeIds(
      [
        { id: "p1", relation: "SAME_OCCURRENCE", confidence: 0.9 },
        { id: "p2", relation: "SAME_STORY", confidence: 0.99 },
        { id: "p3", relation: "SAME_OCCURRENCE", confidence: 0.6 },
        { id: "p4", relation: "ROUNDUP", confidence: 0.99 },
        { id: "p1", relation: "SAME_OCCURRENCE", confidence: 0.99 },
        { id: "p9", relation: "SAME_OCCURRENCE", confidence: 0.99 },
        { relation: "SAME_OCCURRENCE", confidence: 0.99 },
        null,
      ],
      ids,
    );
    expect(accepted).toEqual(["p1"]);
    expect(
      acceptedModelMergeIds(
        [
          { id: "p1", relation: "same_occurrence", confidence: 0.75 },
          { id: "p2", relation: "UNRELATED", confidence: 0.99 },
        ],
        ids,
      ),
    ).toEqual(["p1"]);
  });
});

describe("runGroupingJob：模型并卡、SAME_STORY 不并、失败降级不覆盖", () => {
  test("高置信度 SAME_OCCURRENCE 并卡并写入 ai_events；/api/ai/hot 读取真实事件与热度", async () => {
    const db = memDb();
    const channels = jpPair();
    const keyA = collectHotCandidates(channels, NOW)[0]!.itemKey;
    seedAnalysis(db, keyA);
    const { fn, calls } = mockFetch([() => okResponse({ pairs: [{ id: "p1", relation: "SAME_OCCURRENCE", confidence: 0.9 }] })]);
    const r = await runGroupingJob({ sqlite: db, env: ENV, fetchFn: fn, now: () => NOW, snapshot: { channels } });
    expect(calls.length).toBe(1);
    expect(r.status).toBe("ok");
    expect(r.pairs).toBe(1);
    expect(r.merged).toBe(1);
    expect(r.events).toBe(1);
    expect(r.modelUsed).toBe(true);

    const rows = db.query("SELECT * FROM ai_events").all() as {
      event_key: string;
      title_zh: string;
      summary_zh: string;
      heat: number;
      participants: number;
      item_keys_json: string;
      countries_json: string;
    }[];
    expect(rows.length).toBe(1);
    expect(rows[0]!.event_key.startsWith("evt-ai-")).toBe(true);
    expect(rows[0]!.title_zh).toBe("日本本州近海发生6.8级地震");
    expect(rows[0]!.participants).toBe(2);
    expect(rows[0]!.heat).toBe(19.2);
    expect(JSON.parse(rows[0]!.countries_json)).toContain("JPN");
    expect(JSON.parse(rows[0]!.item_keys_json).length).toBe(2);

    const resp = buildHotResponse(db, { env: ENV, now: NOW, channels });
    expect(resp.available).toBe(true);
    if (!resp.available) return;
    expect(resp.mode).toBe("ai");
    expect(resp.degraded).toBe(false);
    expect(resp.windowHours).toBe(48);
    expect(resp.promptVersion).toBe("gh1");
    expect(resp.items.length).toBe(1);
    const ev = resp.items[0]!;
    expect(ev.rank).toBe(1);
    expect(ev.titleZh).toBe("日本本州近海发生6.8级地震");
    expect(ev.titleIsAi).toBe(true);
    expect(ev.summaryZh).toContain("海啸预警");
    expect(ev.participants).toBe(2);
    expect(ev.heat).toBe(19.2);
    expect(ev.countries).toEqual(["JPN"]);
    expect(ev.sources.map((s) => s.source)).toEqual(["NHK", "Reuters"]);
    expect(ev.sources.every((s) => s.url.startsWith("https://example.test/"))).toBe(true);
    expect(resp.generatedAt).not.toBeNull();
    expect(resp.status.state).toBe("ok");
  });

  test("SAME_STORY 不并卡：模型使用但返回 SAME_STORY 时 ai_events 为空", async () => {
    const db = memDb();
    const channels = jpPair();
    const { fn, calls } = mockFetch([() => okResponse({ pairs: [{ id: "p1", relation: "SAME_STORY", confidence: 0.99 }] })]);
    const r = await runGroupingJob({ sqlite: db, env: ENV, fetchFn: fn, now: () => NOW, snapshot: { channels } });
    expect(calls.length).toBe(1);
    expect(r.status).toBe("ok");
    expect(r.modelUsed).toBe(true);
    expect(r.merged).toBe(0);
    expect(r.events).toBe(0);
    expect((db.query("SELECT COUNT(*) AS n FROM ai_events").get() as { n: number }).n).toBe(0);
  });

  test("模型失败：降级且保留已有 ai_events，不写入负面结果", async () => {
    const db = memDb();
    const channels = jpPair();
    const cands = collectHotCandidates(channels, NOW);
    const keys = cands.map((c) => c.itemKey);
    db.query(
      `INSERT INTO ai_events
         (event_key, title_zh, summary_zh, heat, participants, item_keys_json, countries_json, window_end, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("evt-ai-prev", "上一次成功事件", "旧摘要", 17.5, 2, JSON.stringify(keys), JSON.stringify(["JPN"]), NOW - HOUR, NOW - HOUR);

    const { fn } = mockFetch([
      () => new Response(JSON.stringify({ error: { message: "upstream down" } }), { status: 503, headers: { "content-type": "application/json" } }),
    ]);
    const r = await runGroupingJob({ sqlite: db, env: ENV, fetchFn: fn, now: () => NOW, snapshot: { channels } });
    expect(r.status).toBe("degraded");
    expect(r.reason).toBe("outage");
    expect(r.events).toBe(0);
    const rows = db.query("SELECT event_key FROM ai_events").all() as { event_key: string }[];
    expect(rows.map((x) => x.event_key)).toEqual(["evt-ai-prev"]);

    const resp = buildHotResponse(db, { env: ENV, now: NOW, channels });
    expect(resp.available).toBe(true);
    if (!resp.available) return;
    // 旧事件仍在；热度按当前快照重算（与活动事件公式一致），不是写入时的 17.5
    expect(resp.mode).toBe("ai");
    expect(resp.items[0]!.titleZh).toBe("上一次成功事件");
    expect(resp.items[0]!.participants).toBe(2);
    expect(resp.items[0]!.heat).toBe(19.2);
    // 单次 503 尚未触发熔断（状态仍 ok），但旧 AI 事件完好保留，不被失败轮次覆盖
    expect(resp.degraded).toBe(false);
    expect(resp.status.state).toBe("ok");
  });

  test("规则高置信簇无需调模型：直接写 rule 事件，modelUsed=false", async () => {
    const db = memDb();
    const channels: HotSnapshotChannel[] = [
      {
        id: "global",
        items: [
          item({ title: "Severe earthquake strikes northern Japan coast with tsunami warning", url: "https://example.test/r1", source: "Reuters" }),
          item({ title: "Severe earthquake strikes northern Japan coast with tsunami warning", url: "https://example.test/a1", source: "AP" }),
        ],
      },
    ];
    const { fn, calls } = mockFetch([() => okResponse({ pairs: [] })]);
    const r = await runGroupingJob({ sqlite: db, env: ENV, fetchFn: fn, now: () => NOW, snapshot: { channels } });
    expect(calls.length).toBe(0);
    expect(r.status).toBe("ok");
    expect(r.pairs).toBe(0);
    expect(r.merged).toBe(0);
    expect(r.events).toBe(1);
    expect(r.modelUsed).toBe(false);
    const row = db.query("SELECT event_key, title_zh FROM ai_events").get() as { event_key: string; title_zh: string };
    expect(row.event_key.startsWith("evt-rule-")).toBe(true);
    expect(row.title_zh).toBe("");
  });
});

// ---------- 只读响应与降级回退 ----------

describe("buildHotResponse：只读、规则回退、不可用说明、过期事件过滤", () => {
  const ruleChannels: HotSnapshotChannel[] = [
    {
      id: "global",
      items: [
        item({ title: "Severe earthquake strikes northern Japan coast with tsunami warning", url: "https://example.test/r1", source: "Reuters" }),
        item({ title: "Severe earthquake strikes northern Japan coast with tsunami warning", url: "https://example.test/a1", source: "AP" }),
      ],
    },
  ];

  test("无已落库事件且模型关闭：按同一规则聚合即时回退，标题回退原标题并标 titleIsAi=false", () => {
    const db = memDb();
    const resp = buildHotResponse(db, { env: ENV_OFF, now: NOW, channels: ruleChannels });
    expect(resp.available).toBe(true);
    if (!resp.available) return;
    expect(resp.mode).toBe("rule");
    expect(resp.degraded).toBe(true);
    expect(resp.generatedAt).toBeNull();
    expect(resp.items.length).toBe(1);
    const ev = resp.items[0]!;
    expect(ev.mode).toBe("rule");
    expect(ev.titleIsAi).toBe(false);
    expect(ev.titleZh).toBe("Severe earthquake strikes northern Japan coast with tsunami warning");
    expect(ev.participants).toBe(2);
    expect(ev.heat).toBeGreaterThan(0);
    expect(ev.sources.map((s) => s.source).sort()).toEqual(["AP", "Reuters"]);
    expect(ev.countries).toEqual([]);
  });

  test("无事件且无可用簇：模型关闭给 off；模型可用但未生成给 pending", () => {
    const db = memDb();
    const single: HotSnapshotChannel[] = [
      { id: "global", items: [item({ title: "A single unrelated story about local weather", url: "https://example.test/one" })] },
    ];
    const off = buildHotResponse(db, { env: ENV_OFF, now: NOW, channels: single });
    expect(off.available).toBe(false);
    if (off.available) return;
    expect(off.reason).toBe("off");
    expect(off.windowHours).toBe(48);
    expect(off.items).toEqual([]);

    const pending = buildHotResponse(db, { env: ENV, now: NOW, channels: single });
    expect(pending.available).toBe(false);
    if (pending.available) return;
    expect(pending.reason).toBe("pending");
  });

  test("已落库事件在当前快照缺少来源后自动过滤，不返回过期事件", async () => {
    const db = memDb();
    const { fn } = mockFetch([() => okResponse({ pairs: [{ id: "p1", relation: "SAME_OCCURRENCE", confidence: 0.95 }] })]);
    await runGroupingJob({ sqlite: db, env: ENV, fetchFn: fn, now: () => NOW, snapshot: { channels: jpPair() } });
    const stale = buildHotResponse(db, { env: ENV, now: NOW, channels: [{ id: "jp", items: [] }] });
    expect(stale.available).toBe(false);
    if (stale.available) return;
    expect(stale.reason).toBe("pending");
  });
});
test("hot grouping uses validated fallback after primary 429 without weakening merge criteria",async()=>{
 const db=memDb();try{
  const channels=jpPair();
  const env={...ENV,GROQ_API_KEY:"fixture-groq"};
  const {fn,calls}=mockFetch([()=>new Response("{}",{status:429}),()=>okResponse({pairs:[{id:"p1",relation:"SAME_OCCURRENCE",confidence:0.9}]})]);
  const r=await runGroupingJob({sqlite:db,env,fetchFn:fn,now:()=>NOW,snapshot:{channels}});
  expect(calls).toHaveLength(2);expect(r.merged).toBe(1);
  const resp=buildHotResponse(db,{env,now:NOW,channels});
  expect(resp.available).toBe(true);expect(resp.model).toBe("qwen/qwen3.8-27b");
  if(resp.available){expect(resp.items[0]?.participants).toBe(2);expect(resp.status.route).toBe("groq");}
 }finally{db.close();}
});
