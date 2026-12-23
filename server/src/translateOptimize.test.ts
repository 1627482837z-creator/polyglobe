/**
 * 翻译逻辑优化回归（2026-12-23）：
 * 1. 标题翻译同批去重：同 (sourceLang, title) 只送提供方一次，成员各自回填/写缓存；
 * 2. 标题缓存 inArray 批量查回（不再 N+1）；
 * 3. Google 标题多行合并（≤6 行/次），丢行时拆回逐条兜底；
 * 4. 英文目标正文同段多块拼接补空格（块尾句号与下块首词不粘连）；
 * 5. article_translations 过期清理（pruneArticleTranslations）。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db, runMigrations } from "./db";
import { articleTranslations, translations } from "./schema";
import {
  articleContentKey,
  itemKey,
  pruneArticleTranslations,
  resetGoogleGatewayForTests,
  splitArticleTranslationChunks,
  translateArticle,
  translateTitles,
} from "./translate";

runMigrations();

const realFetch = globalThis.fetch;
const KEYS = [
  "TRANSLATION_API_KEY",
  "TRANSLATION_AZURE_KEY",
  "TRANSLATION_AZURE_REGION",
  "TRANSLATION_PROVIDER",
  "TRANSLATION_ALIYUN_ACCESS_KEY_ID",
  "TRANSLATION_ALIYUN_ACCESS_KEY_SECRET",
  "TRANSLATION_VOLC_ACCESS_KEY_ID",
  "TRANSLATION_VOLC_SECRET_ACCESS_KEY",
];
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  resetGoogleGatewayForTests();
  saved = {};
  for (const k of KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  process.env.TRANSLATION_PROVIDER = "google";
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const uniq = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

describe("标题翻译优化（2026-12-23）", () => {
  test("同批去重：相同标题只送翻译一次，两条都回填译文且各写一行缓存", async () => {
    const u = uniq();
    const title = `Hello world headline dedupe ${u}`;
    let googleCalls = 0;
    globalThis.fetch = (async (input: unknown) => {
      googleCalls++;
      const q = new URL(String(input)).searchParams.get("q") ?? "";
      const lines = q.split("\n").map(() => "你好世界去重标题");
      return Response.json([[[lines.join("\n"), "orig"]]]);
    }) as unknown as typeof fetch;
    const items = [
      { channelId: "kr", url: `https://example.com/dup-a-${u}`, title, sourceLang: "en" },
      { channelId: "global", url: `https://example.com/dup-b-${u}`, title, sourceLang: "en" },
    ];
    const r = await translateTitles(items, "zh-Hans");
    expect(googleCalls).toBe(1);
    expect(r.results).toHaveLength(2);
    expect(r.results.every((x) => x.ok && x.translated === "你好世界去重标题")).toBe(true);
    // 缓存仍按成员逐条写（各自的 itemKey）
    const keys = items.map((it) => itemKey(it.channelId, it.url, it.title, it.sourceLang));
    const rows = await db.select().from(translations).where(eq(translations.lang, "zh-Hans"));
    expect(rows.filter((row) => keys.includes(row.itemKey))).toHaveLength(2);
  });

  test("Google 标题合并：3 条不同标题合并成 1 次请求，按行回填不错位", async () => {
    const u = uniq();
    const titles = [
      `Alpha headline one ${u}`,
      `Beta headline two ${u}`,
      `Gamma headline three ${u}`,
    ];
    const zh = ["阿尔法头条一", "贝塔头条二", "伽马头条三"];
    const sent: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const q = new URL(String(input)).searchParams.get("q") ?? "";
      sent.push(q);
      const lines = q.split("\n").map((_, i) => zh[i] ?? "其他译文");
      return Response.json([[[lines.join("\n"), "orig"]]]);
    }) as unknown as typeof fetch;
    const items = titles.map((title, i) => ({
      channelId: "us",
      url: `https://example.com/gbatch-${u}-${i}`,
      title,
      sourceLang: "en",
    }));
    const r = await translateTitles(items, "zh-Hans");
    expect(sent).toHaveLength(1);
    expect(sent[0].split("\n")).toEqual(titles);
    const byUrl = new Map(r.results.map((x) => [x.url, x]));
    items.forEach((it, i) => {
      expect(byUrl.get(it.url)?.ok).toBe(true);
      expect(byUrl.get(it.url)?.translated).toBe(zh[i]);
    });
  });

  test("Google 合并响应丢行：整组拆回逐条兜底，不错位", async () => {
    const u = uniq();
    const titles = [
      `Delta headline four ${u}`,
      `Epsilon headline five ${u}`,
      `Zeta headline six ${u}`,
    ];
    const zh = ["德尔塔头条四", "艾普西龙头条五", "泽塔头条六"];
    const sent: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const q = new URL(String(input)).searchParams.get("q") ?? "";
      sent.push(q);
      const lines = q.split("\n");
      if (lines.length > 1) return Response.json([[[zh[0], "orig"]]]); // 合并请求丢行
      const i = titles.indexOf(lines[0]);
      return Response.json([[[zh[i] ?? "其他译文", "orig"]]]);
    }) as unknown as typeof fetch;
    const items = titles.map((title, i) => ({
      channelId: "us",
      url: `https://example.com/gfallback-${u}-${i}`,
      title,
      sourceLang: "en",
    }));
    const r = await translateTitles(items, "zh-Hans");
    const byUrl = new Map(r.results.map((x) => [x.url, x]));
    items.forEach((it, i) => {
      expect(byUrl.get(it.url)?.ok).toBe(true);
      expect(byUrl.get(it.url)?.translated).toBe(zh[i]);
    });
    expect(sent.length).toBe(4); // 1 次合并（丢行）+ 3 次逐条兜底
  });
});

describe("正文翻译优化（2026-12-23）", () => {
  const FR1 =
    "Le gouvernement a annonce mardi de nouvelles mesures pour reduire la circulation automobile dans le centre de la capitale, selon un communique publie a la fin de la reunion du conseil des ministres.";
  const FR2 =
    "Le plan entrera en vigueur le mois prochain et prevoit des voies reservees aux bus ainsi qu'aux velos dans plusieurs quartiers de la ville, ont precise les responsables.";
  const FR3 =
    "Les elus de l'opposition ont toutefois critique le calendrier, estimant que les alternatives proposees restent insuffisantes pour convaincre les automobilistes.";
  const EN1 =
    "The government announced on Tuesday new measures to reduce car traffic in the city centre, according to a statement released at the end of the cabinet meeting.";
  const EN2 =
    "Opposition councillors nevertheless criticised the timetable, saying the alternatives proposed remain insufficient to convince motorists.";

  test("英文目标：同段多块拼接补空格，块尾句号与下块首词不粘连", async () => {
    const para = [FR1, FR2, FR3].join(" ");
    const parts = splitArticleTranslationChunks([para]);
    expect(parts.chunks).toHaveLength(2);
    // 块拼回去等于原文（句间空格不丢）
    expect(parts.chunks.join("")).toBe(para);
    const EN = [EN1, EN2];
    const sent: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const q = new URL(String(input)).searchParams.get("q") ?? "";
      sent.push(q);
      const lines = q.split("\n").map((line) => {
        const i = parts.chunks.findIndex((c) => c.trim() === line.trim());
        return EN[i] ?? "Fallback English line.";
      });
      return Response.json([[[lines.join("\n"), "orig"]]]);
    }) as unknown as typeof fetch;
    const r = await translateArticle(`https://example.com/en-join-${uniq()}`, [para], "en", "fr");
    expect(r.ok).toBe(true);
    expect(r.provider).toContain("google");
    expect(r.translated[0]).toContain("cabinet meeting. Opposition councillors");
    expect(r.translated[0]).not.toContain("meeting.Opposition");
  });

  test("pruneArticleTranslations 只删过期行，保留新行", async () => {
    const now = Date.now();
    const url = `https://example.com/prune-${uniq()}`;
    const oldKey = articleContentKey(url, ["old"], "en");
    const newKey = articleContentKey(url, ["new"], "en");
    await db.insert(articleTranslations).values([
      { articleKey: oldKey, lang: "zh-Hans", translatedJson: JSON.stringify(["旧"]), createdAt: now - 15 * 24 * 3600 * 1000 },
      { articleKey: newKey, lang: "zh-Hans", translatedJson: JSON.stringify(["新"]), createdAt: now - 60 * 1000 },
    ]);
    const pruned = await pruneArticleTranslations(14 * 24 * 3600 * 1000, now);
    expect(pruned).toBeGreaterThanOrEqual(1);
    const left = await db
      .select()
      .from(articleTranslations)
      .where(eq(articleTranslations.lang, "zh-Hans"));
    const keys = left.map((r) => r.articleKey);
    expect(keys).not.toContain(oldKey);
    expect(keys).toContain(newKey);
  });
});