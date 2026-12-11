/**
 * 正文翻译最小集测试（2026-12-10 翻译收窄新增）：
 * splitIntoChunks 分块规则 + articleKey 缓存键稳定性。
 * 提供方真实调用（MyMemory/LLM）不进单元测试：额度有限且依赖外网，
 * 由 curl + 浏览器实测覆盖。
 *
 * 例外（2026-12-11 正文走标题链）：translateArticle 的链路 fallback
 * 用桩 fetch 测，不走真实外网——桩只认 translate.googleapis.com
 * 和 api.mymemory.translated.net 两个域名，其余一律抛错；跑测试须
 * 显式设隔离库 DATABASE_PATH，绝不碰 data/app.db。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runMigrations } from "./db";
import {
  UnsupportedLanguageError,
  articleKey,
  isSupportedLang,
  resolveChain,
  splitIntoChunks,
  translateArticle,
} from "./translate";

runMigrations();

describe("splitIntoChunks", () => {
  test("短段落不切块", () => {
    const { chunks, paraOfChunk } = splitIntoChunks(["你好世界", "第二段"]);
    expect(chunks).toEqual(["你好世界", "第二段"]);
    expect(paraOfChunk).toEqual([0, 1]);
  });

  test("长段按句断开，每块 ≤400 字", () => {
    const para = "第一句。" + "第二句很长很长很长很长很长。".repeat(30) + "第三句。";
    const { chunks, paraOfChunk } = splitIntoChunks([para]);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.length <= 400)).toBe(true);
    expect(paraOfChunk.every((p) => p === 0)).toBe(true);
    // 同段的块拼回去就是原文（无分隔符丢失）
    expect(chunks.join("")).toBe(para);
  });

  test("超长单句硬切，每块 ≤400 字", () => {
    const para = "啊".repeat(1000);
    const { chunks } = splitIntoChunks([para]);
    expect(chunks.length).toBe(3);
    expect(chunks.every((c) => c.length <= 400)).toBe(true);
    expect(chunks.join("")).toBe(para);
  });

  test("空段落不产生块，重组后段落数不变", () => {
    const paras = ["第一段", "", "第三段"];
    const { chunks, paraOfChunk } = splitIntoChunks(paras);
    const rejoined = paras.map((_, pi) =>
      chunks.filter((_, ci) => paraOfChunk[ci] === pi).join(""),
    );
    expect(rejoined).toEqual(paras);
  });
});

describe("articleKey", () => {
  test("同一文章换追踪参数键不变", () => {
    const a = articleKey("https://example.com/news/1?utm_source=x");
    const b = articleKey("https://example.com/news/1");
    expect(a).toBe(b);
  });

  test("不同文章键不同", () => {
    expect(articleKey("https://example.com/news/1")).not.toBe(
      articleKey("https://example.com/news/2"),
    );
  });
});

describe("语言收窄：只支持中文和英语（2026-12-11）", () => {
  test("zh-Hans 和 en 是支持的目标语言", () => {
    expect(isSupportedLang("zh-Hans")).toBe(true);
    expect(isSupportedLang("en")).toBe(true);
  });

  test("原 17 种里的其余 15 种都不再支持", () => {
    for (const lang of [
      "ja", "ko", "es", "fr", "de", "it", "pt", "ru",
      "ar", "tr", "th", "vi", "id", "pl", "uk",
    ]) {
      expect(isSupportedLang(lang)).toBe(false);
    }
  });

  test("hi/fa/ur/mn 本就未支持，仍拒绝", () => {
    for (const lang of ["hi", "fa", "ur", "mn"]) {
      expect(isSupportedLang(lang)).toBe(false);
    }
  });

  test("下线语言的报错文案明确说已下线、只支持中英", () => {
    expect(() => {
      throw new UnsupportedLanguageError("ja");
    }).toThrow(/已下线.*仅支持中文.*英语/);
    expect(() => {
      throw new UnsupportedLanguageError("fr");
    }).toThrow(/已下线/);
  });

  test("未知语言的报错文案列出仅有的两种", () => {
    expect(() => {
      throw new UnsupportedLanguageError("xx");
    }).toThrow(/仅支持 zh-Hans、en/);
  });

  test("zh / zh-CN 仍提示用 zh-Hans", () => {
    expect(() => {
      throw new UnsupportedLanguageError("zh");
    }).toThrow(/zh-Hans/);
    expect(() => {
      throw new UnsupportedLanguageError("zh-CN");
    }).toThrow(/zh-Hans/);
  });
});

describe("正文翻译走标题链（2026-12-11）", () => {
  const realFetch = globalThis.fetch;
  let savedKeys: Record<string, string | undefined> = {};
  let n = 0;
  const uniqUrl = () => `https://example.com/article-chain/${++n}`;

  function stubFetch(opts: {
    google?: "ok" | "fail";
    mymemory?: "ok" | "fail";
  }) {
    let googleCalls = 0;
    let mymemoryCalls = 0;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.includes("translate.googleapis.com")) {
        googleCalls++;
        if (opts.google === "fail") {
          return new Response("Sorry, automated queries", { status: 403 });
        }
        return new Response(JSON.stringify([[["TRANSLATED", "orig"]]]), {
          status: 200,
        });
      }
      if (url.includes("api.mymemory.translated.net")) {
        mymemoryCalls++;
        if (opts.mymemory === "fail") {
          return new Response(
            JSON.stringify({
              responseData: { translatedText: "" },
              responseStatus: 200,
              quotaFinished: true,
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            responseData: { translatedText: "MM-TRANSLATED" },
            responseStatus: 200,
          }),
          { status: 200 },
        );
      }
      throw new Error(`桩 fetch 未覆盖的地址：${url}`);
    }) as typeof fetch;
    return {
      get googleCalls() {
        return googleCalls;
      },
      get mymemoryCalls() {
        return mymemoryCalls;
      },
    };
  }

  beforeEach(() => {
    // 链路固定为 auto 且无 key：LLM/Azure 都不进链，只剩 google > mymemory
    savedKeys = {
      TRANSLATION_API_KEY: process.env.TRANSLATION_API_KEY,
      TRANSLATION_AZURE_KEY: process.env.TRANSLATION_AZURE_KEY,
      TRANSLATION_AZURE_REGION: process.env.TRANSLATION_AZURE_REGION,
      TRANSLATION_PROVIDER: process.env.TRANSLATION_PROVIDER,
    };
    delete process.env.TRANSLATION_API_KEY;
    delete process.env.TRANSLATION_AZURE_KEY;
    delete process.env.TRANSLATION_AZURE_REGION;
    process.env.TRANSLATION_PROVIDER = "auto";
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(savedKeys)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test("无 key 时链路是 google > mymemory", () => {
    expect(resolveChain()).toEqual(["google", "mymemory"]);
  });

  test("有 LLM key 时链路首位是 llm", () => {
    process.env.TRANSLATION_API_KEY = "test-key";
    expect(resolveChain()[0]).toBe("llm");
  });

  test("Google 成功即停，不调 MyMemory", async () => {
    const calls = stubFetch({ google: "ok", mymemory: "ok" });
    const r = await translateArticle(uniqUrl(), ["Hello world"], "zh-Hans", "en");
    expect(r.ok).toBe(true);
    expect(r.translated).toEqual(["TRANSLATED"]);
    expect(r.provider).toContain("google");
    expect(calls.googleCalls).toBe(1);
    expect(calls.mymemoryCalls).toBe(0);
  });

  test("Google 失败 fallback 到 MyMemory", async () => {
    const calls = stubFetch({ google: "fail", mymemory: "ok" });
    const r = await translateArticle(uniqUrl(), ["Hello world"], "zh-Hans", "en");
    expect(r.ok).toBe(true);
    expect(r.translated).toEqual(["MM-TRANSLATED"]);
    expect(calls.googleCalls).toBe(1);
    expect(calls.mymemoryCalls).toBe(1);
  });

  test("全部失败 ok=false、回原文、不缓存", async () => {
    stubFetch({ google: "fail", mymemory: "fail" });
    const url = uniqUrl();
    const paras = ["Hello world"];
    const r = await translateArticle(url, paras, "zh-Hans", "en");
    expect(r.ok).toBe(false);
    expect(r.translated).toEqual(paras);
    expect(r.warning).toMatch(/google > mymemory/);
    // 没写缓存：换成成功的桩再调同一篇，应当成功
    stubFetch({ google: "ok", mymemory: "ok" });
    const r2 = await translateArticle(url, paras, "zh-Hans", "en");
    expect(r2.ok).toBe(true);
    expect(r2.translated).toEqual(["TRANSLATED"]);
  });

  test("同语言直返原文，不调接口", async () => {
    globalThis.fetch = (() => {
      throw new Error("同语言不应调接口");
    }) as typeof fetch;
    const r = await translateArticle(uniqUrl(), ["你好世界"], "zh-Hans", "zh-Hans");
    expect(r.ok).toBe(true);
    expect(r.provider).toBe("none");
    expect(r.translated).toEqual(["你好世界"]);
  });

  test("成功写缓存：第二次调不再请求接口", async () => {
    stubFetch({ google: "ok", mymemory: "ok" });
    const url = uniqUrl();
    const r1 = await translateArticle(url, ["Hello world"], "zh-Hans", "en");
    expect(r1.ok).toBe(true);
    globalThis.fetch = (() => {
      throw new Error("缓存命中不应调接口");
    }) as typeof fetch;
    const r2 = await translateArticle(url, ["Hello world"], "zh-Hans", "en");
    expect(r2.ok).toBe(true);
    expect(r2.fromCache).toBe(true);
    expect(r2.translated).toEqual(["TRANSLATED"]);
  });

  test("不支持的目标语言仍抛 400 口径的错误", async () => {
    await expect(
      translateArticle(uniqUrl(), ["Hello world"], "ja", "en"),
    ).rejects.toThrow(UnsupportedLanguageError);
  });
});
