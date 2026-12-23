/**
 * 正文翻译最小集测试（2026-12-10 翻译收窄新增）：
 * splitIntoChunks 分块规则 + articleKey 缓存键稳定性。
 * 提供方真实调用（MyMemory/LLM）不进单元测试：额度有限且依赖外网，
 * 由 curl + 浏览器实测覆盖。
 *
 * 例外（2026-12-11 正文走标题链）：translateArticle 的链路 fallback
 * 用桩 fetch 测，不走真实外网——桩只认 translate.googleapis.com
 * 和 api.mymemory.translated.net 两个域名，其余一律抛错；隔离库由
 * test-preload 自动指向临时目录（bunfig.toml / test 脚本），
 * 绝不碰 data/app.db，无须手动设 DATABASE_PATH。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { db, runMigrations } from "./db";
import { articleTranslations } from "./schema";
import {
  UnsupportedLanguageError,
  articleKey,
  articleContentKey,
  translationSource,
  itemKey,
  isPlausibleTranslation,
  isSupportedLang,
  isUntranslatableSegment,
  isTweetEmbedSegment,
  tweetEmbedIndexes,
  resetGoogleGatewayForTests,
  resolveChain,
  splitIntoChunks,
  splitIntoChunksByBytes,
  splitArticleTranslationChunks,
  stripInlineCodeJunk,
  translateArticle,
  translateTitles,
  validateArticleTranslateInput,
  MAX_ARTICLE_TRANSLATE_CHARS,
  isVolcConfigured,
  volcLang,
  volcMonthKey,
  reserveVolcChars,
  signVolcRequest,
  VOLC_MONTHLY_CHAR_CAP,
  isAliyunConfigured,
  aliyunLang,
  reserveAliyunChars,
  signAliyunRequest,
  ALIYUN_MONTHLY_CHAR_CAP,
  setTranslateTransportForTests,
} from "./translate";
import { sqliteDb } from "./db";

runMigrations();

test("mixed feeds distinguish scripts without changing explicit Japanese or Arabic", () => {
  expect(translationSource("全球新闻中文标题", "en", "global")).toBe("zh-Hans");
  expect(translationSource("اخبار امروز ایران", "en", "ir")).toBe("fa");
  expect(translationSource("日本経済新聞", "ja")).toBe("ja");
  expect(translationSource("أخبار العالم", "ar")).toBe("ar");
  expect(translationSource("AI 新品", "en")).toBe("en");
});

test("same URL cannot reuse translations for another revision or language", () => {
  const url = "https://example.org/a";
  expect(itemKey("global",url,"first")).not.toBe(itemKey("global",url,"next"));
  expect(itemKey("global",url,"first","fr")).not.toBe(itemKey("global",url,"first","en"));
  expect(articleContentKey(url,["A"],"en")).not.toBe(articleContentKey(url,["B"],"en"));
  expect(articleContentKey(url,["A"],"en")).not.toBe(articleContentKey(url,["A"],"de"));
});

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
    googleText?: string;
    mymemoryText?: string;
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
        return new Response(JSON.stringify([[[opts.googleText ?? "你好世界", "orig"]]]), {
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
            responseData: { translatedText: opts.mymemoryText ?? "你好，世界" },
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
    // 网关状态隔离：403 桩会熔断全局网关，不重置会污染后续用例
    resetGoogleGatewayForTests();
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

  test("混合语言批次按来源拆分、保持顺序，同 URL 改标题后重新翻译", async () => {
    process.env.TRANSLATION_API_KEY = "test-key";
    const calls: string[] = [];
    globalThis.fetch = (async (_, init) => {
      const prompt = JSON.parse(String(init?.body)).messages[1].content as string;
      calls.push(prompt);
      const output = prompt.includes("Bonjour") ? "法语问候" : "英语问候";
      return Response.json({ choices: [{ message: { content: JSON.stringify([output]) } }] });
    }) as typeof fetch;
    const items = [
      {channelId:"global", url:uniqUrl(), sourceLang:"fr", title:"Bonjour"},
      {channelId:"global", url:uniqUrl(), sourceLang:"en", title:"中文新闻标题"},
      {channelId:"global", url:uniqUrl(), sourceLang:"en", title:"Hello"},
    ];
    const first = await translateTitles(items, "zh-Hans");
    expect(first.results.map(r=>r.translated)).toEqual(["法语问候","中文新闻标题","英语问候"]);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("Source language: fr");
    expect(calls[1]).toContain("Source language: en");
    await translateTitles(items, "zh-Hans");
    expect(calls).toHaveLength(2);
    await translateTitles([{...items[2],title:"Hello again"}], "zh-Hans");
    expect(calls).toHaveLength(3);
  });

  const french = ["Bonjour Paris", "Le marché ouvre"];
  const chinese = ["巴黎你好", "市场开门了"];
  test("正文即使有 LLM 也先用 Google，合并法文短段并缓存", async () => {
    process.env.TRANSLATION_API_KEY = "test-key";
    const requests: URL[] = [];
    globalThis.fetch = (async input => {
      requests.push(new URL(String(input)));
      return Response.json([[[chinese.join("\n"), french.join("\n")]]]);
    }) as typeof fetch;
    const url = uniqUrl();
    const result = await translateArticle(url, french, "zh-Hans", "fr");
    expect(result.translated).toEqual(chinese);
    expect(result.provider).toBe("google");
    expect((await translateArticle(url, french, "zh-Hans", "fr")).fromCache).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0].hostname).toBe("translate.googleapis.com");
    expect(requests[0].searchParams.get("q")).toBe(french.join("\n"));
    expect(requests[0].searchParams.get("sl")).toBe("fr");
    expect(requests[0].searchParams.get("tl")).toBe("zh-CN");
  });

  test("Google 丢失换行后按原顺序单独补译", async () => {
    const sent: string[] = [];
    globalThis.fetch = (async input => {
      const q = new URL(String(input)).searchParams.get("q")!;
      sent.push(q);
      return Response.json([[[chinese[french.indexOf(q)] ?? "合并错误", q]]]);
    }) as typeof fetch;
    expect((await translateArticle(uniqUrl(), french, "zh-Hans", "fr")).translated).toEqual(chinese);
    expect(sent).toEqual([french.join("\n"), ...french]);
  });

  test("Google 只重译不合格段，限流后仅将该段交给备用服务", async () => {
    const sent: string[] = [];
    globalThis.fetch = (async input => {
      const u = new URL(String(input));
      sent.push(u.searchParams.get("q")!);
      if (sent.length === 1) return Response.json([[[chinese[0] + "\n" + "blah ".repeat(60), "orig"]]]);
      if (u.hostname === "translate.googleapis.com") return new Response("", { status: 429 });
      return Response.json({ responseStatus: 200, responseData: { translatedText: chinese[1] } });
    }) as typeof fetch;
    expect((await translateArticle(uniqUrl(), french, "zh-Hans", "fr")).translated).toEqual(chinese);
    expect(sent).toEqual([french.join("\n"), french[1], french[1]]);
  });

  test("Google 临时 503 只重试一次，显式禁用不发请求", async () => {
    let calls = 0;
    globalThis.fetch = (async () => ++calls === 1 ? new Response("", { status: 503 })
      : Response.json([[[chinese[0], french[0]]]])) as typeof fetch;
    expect((await translateArticle(uniqUrl(), [french[0]], "zh-Hans", "fr")).ok).toBe(true);
    process.env.TRANSLATION_PROVIDER = "none";
    expect((await translateArticle(uniqUrl(), french, "zh-Hans", "fr")).ok).toBe(false);
    expect(calls).toBe(2);
  });

  test("Google 成功即停，不调 MyMemory", async () => {
    const calls = stubFetch({ google: "ok", mymemory: "ok" });
    const r = await translateArticle(uniqUrl(), ["Hello world"], "zh-Hans", "en");
    expect(r.ok).toBe(true);
    expect(r.translated).toEqual(["你好世界"]);
    expect(r.provider).toContain("google");
    expect(calls.googleCalls).toBe(1);
    expect(calls.mymemoryCalls).toBe(0);
  });

  test("Google 失败 fallback 到 MyMemory", async () => {
    const calls = stubFetch({ google: "fail", mymemory: "ok" });
    const r = await translateArticle(uniqUrl(), ["Hello world"], "zh-Hans", "en");
    expect(r.ok).toBe(true);
    expect(r.translated).toEqual(["你好，世界"]);
    expect(calls.googleCalls).toBe(1);
    expect(calls.mymemoryCalls).toBe(1);
  });

  test("Google 429 后冷却：标题与正文都不再派发 Google，走 MyMemory", async () => {
    let googleCalls = 0;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.includes("translate.googleapis.com")) {
        googleCalls++;
        return new Response("Too Many Requests", { status: 429 });
      }
      if (url.includes("api.mymemory.translated.net")) {
        return new Response(
          JSON.stringify({
            responseData: { translatedText: "你好，世界" },
            responseStatus: 200,
          }),
          { status: 200 },
        );
      }
      throw new Error(`桩 fetch 未覆盖的地址：${url}`);
    }) as typeof fetch;
    const r1 = await translateArticle(uniqUrl(), ["Hello world"], "zh-Hans", "en");
    expect(r1.ok).toBe(true);
    expect(googleCalls).toBe(1);
    // 冷却期内标题翻译共享同一网关：不再打 Google
    const r2 = await translateTitles(
      [{ channelId: "us", url: uniqUrl(), title: "Hello world", sourceLang: "en" }],
      "zh-Hans",
    );
    expect(r2.results[0].ok).toBe(true);
    expect(googleCalls).toBe(1);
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
    // （403 已熔断网关，重置模拟冷却结束后的探测）
    resetGoogleGatewayForTests();
    stubFetch({ google: "ok", mymemory: "ok" });
    const r2 = await translateArticle(url, paras, "zh-Hans", "en");
    expect(r2.ok).toBe(true);
    expect(r2.translated).toEqual(["你好世界"]);
  });

  test("同语言直返原文，不调接口", async () => {
    globalThis.fetch = (() => {
      throw new Error("同语言不应调接口");
    }) as unknown as typeof fetch;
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
    }) as unknown as typeof fetch;
    const r2 = await translateArticle(url, ["Hello world"], "zh-Hans", "en");
    expect(r2.ok).toBe(true);
    expect(r2.fromCache).toBe(true);
    expect(r2.translated).toEqual(["你好世界"]);
  });

  test("不支持的目标语言仍抛 400 口径的错误", async () => {
    await expect(
      translateArticle(uniqUrl(), ["Hello world"], "ja", "en"),
    ).rejects.toThrow(UnsupportedLanguageError);
  });
});

describe("正文翻译上限与提取口径对齐（2026-12-13 CBS 长文）", () => {
  test("60 段 21569 字量级长文不再被门口拒绝", () => {
    // CBS Laura Costa 案实测：60 段共 21569 字，旧 20000 硬限直接 400
    const paras = Array.from({ length: 60 }, (_, i) =>
      `Paragraph ${i} ` + "the investigation continued through the night. ".repeat(7),
    );
    const total = paras.join("").length;
    expect(total).toBeGreaterThan(20000);
    expect(validateArticleTranslateInput(paras)).toBeNull();
  });

  test("超新上限诚实报错，文案带真实上限", () => {
    const paras = ["x".repeat(MAX_ARTICLE_TRANSLATE_CHARS + 1)];
    expect(validateArticleTranslateInput(paras)).toMatch(/正文过长/);
    expect(validateArticleTranslateInput(paras)).toContain(
      String(MAX_ARTICLE_TRANSLATE_CHARS),
    );
  });

  test("超 20000 字整篇可译：Google 成功不调 MyMemory", async () => {
    const saved = {
      k: process.env.TRANSLATION_API_KEY,
      ak: process.env.TRANSLATION_AZURE_KEY,
      ar: process.env.TRANSLATION_AZURE_REGION,
      p: process.env.TRANSLATION_PROVIDER,
    };
    delete process.env.TRANSLATION_API_KEY;
    delete process.env.TRANSLATION_AZURE_KEY;
    delete process.env.TRANSLATION_AZURE_REGION;
    process.env.TRANSLATION_PROVIDER = "auto";
    const realFetch = globalThis.fetch;
    let googleCalls = 0;
    let mymemoryCalls = 0;
    // 桩译文：按块长生成比例合理、字面多样的中文，避免质量门误判复读
    const pool =
      "调查人员表示案件仍在审理之中家属等待官方通报记者在现场看到警戒线外聚集了不少居民" +
      "邻居回忆她性格开朗工作认真警方呼吁知情者提供线索后续进展将及时公布社会各界持续关注";
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.includes("api.mymemory.translated.net")) {
        mymemoryCalls++;
        throw new Error("Google 成功时不应调 MyMemory");
      }
      if (!url.includes("translate.googleapis.com"))
        throw new Error(`桩 fetch 未覆盖：${url}`);
      googleCalls++;
      const q = new URL(url).searchParams.get("q") ?? "";
      const target = Math.max(20, Math.floor(q.length * 0.45));
      let seed = googleCalls * 7919 + q.length;
      let text = "";
      while (text.length < target) {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        text += pool[seed % pool.length];
        if (text.length % 18 === 0) text += "，";
      }
      return new Response(JSON.stringify([[[text + "。", "orig"]]]), {
        status: 200,
      });
    }) as typeof fetch;
    try {
      const paras = Array.from({ length: 60 }, (_, i) =>
        `Paragraph ${i}: detectives said the search continued overnight ` +
        "while relatives waited for answers from investigators. ".repeat(6),
      );
      expect(paras.join("").length).toBeGreaterThan(20000);
      const r = await translateArticle(
        `https://example.com/cbs-long/${Date.now()}`,
        paras,
        "zh-Hans",
        "en",
      );
      expect(r.ok).toBe(true);
      expect(r.translated).toHaveLength(60);
      expect(googleCalls).toBeGreaterThan(50);
      expect(mymemoryCalls).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
      if (saved.k === undefined) delete process.env.TRANSLATION_API_KEY;
      else process.env.TRANSLATION_API_KEY = saved.k;
      if (saved.ak === undefined) delete process.env.TRANSLATION_AZURE_KEY;
      else process.env.TRANSLATION_AZURE_KEY = saved.ak;
      if (saved.ar === undefined) delete process.env.TRANSLATION_AZURE_REGION;
      else process.env.TRANSLATION_AZURE_REGION = saved.ar;
      if (saved.p === undefined) delete process.env.TRANSLATION_PROVIDER;
      else process.env.TRANSLATION_PROVIDER = saved.p;
    }
  });

  test("段数超 60 / 空 / 非字符串仍拒绝", () => {
    expect(validateArticleTranslateInput(Array(61).fill("hello world"))).toMatch(/60/);
    expect(validateArticleTranslateInput([])).toMatch(/为空/);
    expect(validateArticleTranslateInput(["ok", 42])).toMatch(/字符串/);
  });
});

describe("译文质量校验（2026-12-11 缓存污染修复）", () => {
  const faSource =
    "آمریکا سفر اعلام‌نشده رئیس‌جمهوری به روسیه را تایید کرد و مقام‌های دو کشور " +
    "درباره روابط دوجانبه، تجارت و مسائل منطقه‌ای گفت‌وگو کردند. ".repeat(4);
  const garbage =
    "EPA 19 月 19 日：塔拉、拉、斯、拉、巴、亚、阿、巴扎尔 巴扎尔 20013 巴扎尔是的。" +
    "巴布亚和巴德·巴塞拉·巴德·巴德和巴德·巴德·巴德·巴德。" +
    "阿尔巴尼亚 阿尔巴尼亚约翰·塔克·巴里·巴蒂：巴扎尔·巴扎尔·巴扎尔·巴扎尔·巴扎尔·阿扎尔专辑。" +
    "巴扎尔·德莫尔·巴扎尔·巴扎尔·巴扎尔·巴扎尔·巴扎尔。Кест.ней сганий бай и и и и и и и по и и и и и и и и видео：" +
    "巴巴 巴巴 巴巴 巴巴 巴巴 巴巴 巴巴 巴巴 巴巴 巴巴是的。详细信息。" +
    "巴里·巴里·巴里·巴里·巴里·巴里·巴里·巴里·巴里·巴里·巴里·巴里巴扎尔·巴扎尔·巴扎尔·巴扎尔。" +
    "塞克瑞·阿德·巴德·罗兹阿尔及利亚 阿尔及利亚 阿尔及利亚 路透社报道巴巴尼德和巴巴尼德";

  test("截图同款垃圾译文（复读+串话）判定失败", () => {
    expect(isPlausibleTranslation(faSource, garbage, "zh-Hans")).toBe(false);
  });

  test("合法中文段落（主题词多次出现）不误杀", () => {
    const ok =
      "阿尔及利亚总统周四表示，阿尔及利亚将与美国扩大能源合作。美国官员说，" +
      "双方还讨论了贸易和地区安全问题。阿尔及利亚是北非重要的天然气出口国，" +
      "近年来欧洲多国希望增加从阿尔及利亚进口天然气，以减少对俄罗斯能源的依赖。" +
      "两国计划下月举行新一轮会谈，议题包括投资、签证和军事合作。";
    expect(isPlausibleTranslation(faSource, ok, "zh-Hans")).toBe(true);
  });

  test("合法重复型标题/列表不误杀", () => {
    expect(
      isPlausibleTranslation(
        "Beijing, Shanghai, Guangzhou, Shenzhen, Chengdu, Hangzhou, Wuhan, Xian",
        "北京、上海、广州、深圳、成都、杭州、武汉、西安",
        "zh-Hans",
      ),
    ).toBe(true);
    expect(
      isPlausibleTranslation(
        "Team A 1-0 Team B, Team C 2-1 Team D, Team E 0-0 Team F in the league",
        "Team A 1-0 Team B, Team C 2-1 Team D, Team E 0-0 Team F in the league round",
        "en",
      ),
    ).toBe(true);
    expect(
      isPlausibleTranslation(
        "iPhone 17 Pro Max and iPad Pro launch event announced by Apple",
        "Apple 宣布 iPhone 17 Pro Max 与 iPad Pro 发布会",
        "zh-Hans",
      ),
    ).toBe(true);
  });

  test("长文本译中文却几乎无汉字 / 译英文却满篇汉字，判定失败", () => {
    expect(
      isPlausibleTranslation(faSource, "This is a long English paragraph that is not Chinese at all and keeps going with more words here.", "zh-Hans"),
    ).toBe(false);
    expect(
      isPlausibleTranslation("这是一段足够长的中文原文，用来测试译成英文时如果返回满篇汉字应当判定为翻译失败而不是成功缓存起来继续展示给用户看。", "这根本不是英文译文，而是一段中文，长度足够长，应当被质量校验拦下来，不能当作成功译文缓存。", "en"),
    ).toBe(false);
  });

  test("整段原样返回原文 / 长度严重异常，判定失败", () => {
    const en = "The president announced a new trade agreement with neighboring countries on Thursday morning.";
    expect(isPlausibleTranslation(en, en, "zh-Hans")).toBe(false);
    expect(isPlausibleTranslation(en.repeat(3), "好", "zh-Hans")).toBe(false);
  });

  test("波斯语长句按词边界切块，拼回原文且不切词", () => {
    const para = "این یک جمله بسیار طولانی درباره روابط دو کشور و تجارت منطقه‌ای است ".repeat(12).trim();
    const { chunks } = splitIntoChunks([para]);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.length <= 400)).toBe(true);
    expect(chunks.join("")).toBe(para);
    // 除最后一块外，每块都结束在空格边界
    expect(chunks.slice(0, -1).every((c) => c.endsWith(" "))).toBe(true);
  });
});

describe("翻译校验误杀修复（2026-12-11 央视中→英）", () => {
  // 央视风格中文原文 129 字 → 正常英文译文 637 字母，比值 4.94、
  // 二元组 distinct/total 0.360：旧规则（上限 3.5、二元组 < 0.4）两条
  // 都会误杀，新规则必须放行；英文垃圾仍要拦住。
  const zhPara =
    "中央经济工作会议12月10日在北京举行。会议总结了今年经济工作，分析了当前经济形势，部署了明年经济工作。会议指出，我国经济运行总体平稳，稳中有进，高质量发展扎实推进，新质生产力加快培育，改革开放不断深化，民生保障持续加强，经济社会发展主要目标任务将顺利完成。";
  const enPara =
    "The Central Economic Work Conference was held in Beijing on December 10. The meeting reviewed this year's economic work, analyzed the current economic situation, and set out the tasks for next year's economic work. The conference noted that China's economy has remained generally stable with steady progress, high-quality development has advanced steadily, new quality productive forces have been cultivated at a faster pace, reform and opening up have continued to deepen, and people's livelihoods have been further safeguarded. The main targets and tasks for economic and social development this year will be accomplished as scheduled.";

  test("中→英正常长译文（比值约 4.9）不误杀", () => {
    expect(isPlausibleTranslation(zhPara, enPara, "en")).toBe(true);
  });

  test("中→英长英文整篇不误杀", () => {
    expect(isPlausibleTranslation(zhPara.repeat(3), enPara.repeat(3), "en")).toBe(true);
  });

  test("英文复读垃圾仍被拦住", () => {
    const garbageEn = ("blah blah blah blah blah blah blah blah blah blah ").repeat(6).trim();
    expect(isPlausibleTranslation(zhPara, garbageEn, "en")).toBe(false);
  });

  const realFetch = globalThis.fetch;
  let savedKeys: Record<string, string | undefined> = {};
  let n = 2000;
  const uniqUrl = () => `https://example.com/article-misfire/${++n}`;

  beforeEach(() => {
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

  function stubChain(opts: {
    google?: "ok" | "fail" | "garbage";
    mymemory?: "ok" | "fail" | "wrong-script";
  }) {
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.includes("translate.googleapis.com")) {
        if (opts.google === "fail") return new Response("Sorry, automated queries", { status: 403 });
        const text = opts.google === "garbage" ? ("blah ".repeat(60).trim()) : enPara;
        return new Response(JSON.stringify([[[text, "orig"]]]), { status: 200 });
      }
      if (url.includes("api.mymemory.translated.net")) {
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
        const text =
          opts.mymemory === "wrong-script"
            ? "这根本不是英文译文，而是一段中文，长度足够长，应当被质量校验拦下来。"
            : enPara;
        return new Response(
          JSON.stringify({ responseData: { translatedText: text }, responseStatus: 200 }),
          { status: 200 },
        );
      }
      throw new Error(`桩 fetch 未覆盖的地址：${url}`);
    }) as typeof fetch;
  }

  test("正文走链路：Google 返回正常长英文译文整篇 ok=true", async () => {
    stubChain({ google: "ok", mymemory: "ok" });
    const r = await translateArticle(uniqUrl(), [zhPara], "en", "zh-Hans");
    expect(r.ok).toBe(true);
    expect(r.translated).toEqual([enPara]);
    expect(r.provider).toContain("google");
  });

  test("校验拦下时 warning 写质量校验未通过，不写额度不足", async () => {
    stubChain({ google: "garbage", mymemory: "wrong-script" });
    const r = await translateArticle(uniqUrl(), [zhPara], "en", "zh-Hans");
    expect(r.ok).toBe(false);
    expect(r.warning).toMatch(/质量校验未通过/);
    expect(r.warning).not.toMatch(/额度不足/);
  });

  test("提供方都失败时报告 Google 实际状态", async () => {
    stubChain({ google: "fail", mymemory: "fail" });
    const r = await translateArticle(uniqUrl(), [zhPara], "en", "zh-Hans");
    expect(r.ok).toBe(false);
    expect(r.warning).toMatch(/Google HTTP 403/);
    expect(r.warning).not.toMatch(/质量校验未通过/);
  });
});

describe("垃圾译文不缓存、毒缓存自愈（2026-12-11）", () => {
  const realFetch = globalThis.fetch;
  let savedKeys: Record<string, string | undefined> = {};
  let n = 1000;
  const uniqUrl = () => `https://example.com/article-quality/${++n}`;
  const faPara =
    "آمریکا سفر اعلام‌نشده رئیس‌جمهوری به روسیه را تایید کرد و مقام‌های دو کشور درباره روابط دوجانبه گفت‌وگو کردند. ".repeat(3);
  const garbageText =
    "巴扎尔·巴扎尔·巴扎尔·巴扎尔·巴扎尔·巴扎尔·巴扎尔·巴扎尔·巴扎尔·巴扎尔·巴扎尔·巴扎尔·巴扎尔·巴扎尔·巴德·巴德·巴德·巴德·巴德·巴德·巴德·巴德。";
  const goodText =
    "美国证实了总统未宣布的俄罗斯之行，两国官员讨论了双边关系、贸易与地区问题，并计划下月继续会谈。";

  function stubTexts(googleText: string, mymemoryText: string) {
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.includes("translate.googleapis.com")) {
        return new Response(JSON.stringify([[[googleText, "orig"]]]), { status: 200 });
      }
      if (url.includes("api.mymemory.translated.net")) {
        return new Response(
          JSON.stringify({ responseData: { translatedText: mymemoryText }, responseStatus: 200 }),
          { status: 200 },
        );
      }
      throw new Error(`桩 fetch 未覆盖的地址：${url}`);
    }) as typeof fetch;
  }

  beforeEach(() => {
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

  test("正文：Google 返回垃圾则 fallback 到 MyMemory 好译文", async () => {
    stubTexts(garbageText, goodText);
    const r = await translateArticle(uniqUrl(), [faPara], "zh-Hans", "fa");
    expect(r.ok).toBe(true);
    expect(r.translated[0]).toContain("美国证实");
    expect(r.translated[0]).not.toContain("巴扎尔");
  });

  test("正文：全部提供方返回垃圾则 ok=false 回原文且不缓存", async () => {
    const url = uniqUrl();
    stubTexts(garbageText, garbageText);
    const r = await translateArticle(url, [faPara], "zh-Hans", "fa");
    expect(r.ok).toBe(false);
    expect(r.translated).toEqual([faPara]);
    // 没写缓存：换好译文再调同一篇应当成功
    stubTexts(goodText, goodText);
    const r2 = await translateArticle(url, [faPara], "zh-Hans", "fa");
    expect(r2.ok).toBe(true);
    expect(r2.fromCache).toBe(false);
  });

  test("模板残留译文不命中，替换后可复用", async () => {
    const url = uniqUrl();
    await db.insert(articleTranslations).values({
      articleKey: articleContentKey(url, [faPara], "fa"), lang: "zh-Hans",
      translatedJson: JSON.stringify(["&lt;!-- HTML_TAG_START --&gt;" + goodText]), createdAt: Date.now(),
    });
    const marked = "<!-- HTML_TAG_START -->" + goodText + "<!-- HTML_TAG_END -->";
    stubTexts(marked, marked);
    const result = await translateArticle(url, ["<!--it-->" + faPara, "<!--/it-->"], "zh-Hans", "fa");
    expect(result.ok).toBe(true);
    expect(result.fromCache).toBe(false);
    expect(result.translated.join("")).not.toContain("<!--");
    expect((await translateArticle(url, [faPara], "zh-Hans", "fa")).fromCache).toBe(true);
  });

  test("正文：已缓存的垃圾译文读取时被删并重翻，之后缓存好译文", async () => {
    const url = uniqUrl();
    await db.insert(articleTranslations).values({
      articleKey: articleContentKey(url, [faPara], "fa"),
      lang: "zh-Hans",
      translatedJson: JSON.stringify([garbageText]),
      createdAt: Date.now(),
    });
    stubTexts(goodText, goodText);
    const r = await translateArticle(url, [faPara], "zh-Hans", "fa");
    expect(r.ok).toBe(true);
    expect(r.fromCache).toBe(false);
    expect(r.translated[0]).toContain("美国证实");
    // 毒缓存已被好译文覆盖：不再调接口也能读到好译文
    globalThis.fetch = (() => {
      throw new Error("缓存命中不应调接口");
    }) as unknown as typeof fetch;
    const r2 = await translateArticle(url, [faPara], "zh-Hans", "fa");
    expect(r2.fromCache).toBe(true);
    expect(r2.translated[0]).toContain("美国证实");
  });

  test("标题：Google 返回垃圾则 fallback，成功率只计好译文", async () => {
    stubTexts(garbageText, "美国证实总统未宣布的访俄行程并公布会谈议题");
    const r = await translateTitles(
      [{ channelId: "dz", url: uniqUrl(), title: faPara.slice(0, 120), sourceLang: "fa" }],
      "zh-Hans",
    );
    expect(r.results[0].ok).toBe(true);
    expect(r.results[0].translated).toBe("美国证实总统未宣布的访俄行程并公布会谈议题");
  });

  test("标题：全部返回垃圾则 ok=false 回原文", async () => {
    stubTexts(garbageText, garbageText);
    const title = faPara.slice(0, 120);
    const r = await translateTitles(
      [{ channelId: "dz", url: uniqUrl(), title, sourceLang: "fa" }],
      "zh-Hans",
    );
    expect(r.results[0].ok).toBe(false);
    expect(r.results[0].translated).toBe(title);
  });
});

describe("代码段透传与长度比 6.5（2026-12-11）", () => {
  // 线上实测央视短文里的两段代码段（2026-12-11 23:05 推部署报告）
  const codeSeg =
    "[!--begin:htmlVideoCode--]90598b5115c64ae99aac26d098aa6972,0,1,16:9,newPlayer[!--end:htmlVideoCode--";
  const zhPara =
    "中央经济工作会议12月10日在北京举行。会议总结了今年经济工作，分析了当前经济形势，部署了明年经济工作。会议指出，我国经济运行总体平稳，稳中有进，高质量发展扎实推进，新质生产力加快培育，改革开放不断深化，民生保障持续加强，经济社会发展主要目标任务将顺利完成。";
  const enPara =
    "The Central Economic Work Conference was held in Beijing on December 10. The meeting reviewed this year's economic work, analyzed the current economic situation, and set out the tasks for next year's economic work. The conference noted that China's economy has remained generally stable with steady progress, high-quality development has advanced steadily, new quality productive forces have been cultivated at a faster pace, reform and opening up have continued to deepen, and people's livelihoods have been further safeguarded. The main targets and tasks for economic and social development this year will be accomplished as scheduled.";

  test("isUntranslatableSegment：央视视频代码段判定为不可翻译", () => {
    expect(isUntranslatableSegment(codeSeg)).toBe(true);
  });

  test("isUntranslatableSegment：JS 语句段判定为不可翻译，正常段落不误判", () => {
    expect(
      isUntranslatableSegment(
        'var isHttps = location.href.indexOf("https") > -1; var playerParas = {divId: "myFlash"}; window.player = createPlayer(playerParas);',
      ),
    ).toBe(true);
    expect(isUntranslatableSegment(zhPara)).toBe(false);
    // 科技正文讨论 window 是正常内容（单特征不算，见 article.test.ts）
    expect(
      isUntranslatableSegment(
        "工程师解释说，浏览器里的 window 对象是全局入口，这次故障正是因为旧代码直接改了它，导致页面在部分机型上白屏，修复版已经推送。",
      ),
    ).toBe(false);
    // 正常引文/数字段不误判
    expect(
      isUntranslatableSegment(
        "会议指出，2026年前三季度国内生产总值同比增长4.6%，就业保持平稳，货物贸易规模再创同期新高。",
      ),
    ).toBe(false);
  });

  // 定位到的第 5 段（94 字密集引文）+ 线上实测 Google 译文：
  // 两半分别实测比值 5.54 / 5.02，合起来约 5.31——5.0 上限正是卡住它的原因。
  const para5 =
    "这是深刻的分析——会议指出，“世界百年变局加速演进，大国关系牵动国际形势，国际形势演变深刻影响国内发展”“我国经济处在转型发展的关键时期，稳增长、调结构、防风险、惠民生需要克服不少困难”。";
  const para5Google =
    "This is a profound analysis - the meeting pointed out that \"the changes in the world over the past century are accelerating, relations between major powers affect the international situation, and the evolution of the international situation has a profound impact on domestic development.\"" +
    " \"Our country's economy is in a critical period of transformation and development, and many difficulties need to be overcome to stabilize growth, adjust structure, prevent risks, and improve people's livelihood.\"";
  const para5Medium =
    "This is a profound analysis — the meeting pointed out that the world is undergoing profound changes unseen in a century, which are accelerating, that relations among major countries are affecting the international situation, and that the evolution of the international situation is profoundly affecting domestic development. The meeting also noted that China's economy is at a critical stage of transformation and development, and that maintaining stable growth, adjusting the economic structure, preventing risks, and improving people's livelihoods will require overcoming quite a few difficulties.";

  test("长度比 6.5：第 5 段真实 Google 译文（比值约 5.3）通过", () => {
    expect(para5Google.length / para5.length).toBeGreaterThan(5.0);
    expect(isPlausibleTranslation(para5, para5Google, "en")).toBe(true);
  });

  test("长度比 6.5：忠实啰嗦译文（比值约 6.4）通过，超长啰嗦（比值约 6.8）仍拦", () => {
    expect(para5Medium.length / para5.length).toBeGreaterThan(6.0);
    expect(isPlausibleTranslation(para5, para5Medium, "en")).toBe(true);
    const verbose =
      "This is a profound analysis. The meeting pointed out that the world is undergoing profound changes unseen in a century, which are accelerating, and that relations among major countries are affecting the international situation, while the evolution of the international situation is profoundly affecting the development of the country. The meeting pointed out that China's economy is at a critical stage of transformation and development, and that in maintaining stable growth, adjusting the economic structure, preventing risks, and improving people's livelihoods, it will be necessary to overcome quite a few difficulties and challenges.";
    expect(verbose.length / para5.length).toBeGreaterThan(6.5);
    expect(isPlausibleTranslation(para5, verbose, "en")).toBe(false);
  });

  test("长度比 6.5：7 倍复读膨胀垃圾仍被拦住（不靠比值，靠三元组/同词检查）", () => {
    const garbage = ("economic development economic development ").repeat(20).trim();
    expect(garbage.length / para5.length).toBeGreaterThan(6.5);
    expect(isPlausibleTranslation(para5, garbage, "en")).toBe(false);
  });

  const realFetch = globalThis.fetch;
  let savedKeys: Record<string, string | undefined> = {};
  let n = 3000;
  const uniqUrl = () => `https://example.com/article-codeseg/${++n}`;

  beforeEach(() => {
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

  function stubGoogleOk() {
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.includes("translate.googleapis.com")) {
        return new Response(JSON.stringify([[[enPara, "orig"]]]), { status: 200 });
      }
      if (url.includes("api.mymemory.translated.net")) {
        return new Response(
          JSON.stringify({ responseData: { translatedText: enPara }, responseStatus: 200 }),
          { status: 200 },
        );
      }
      throw new Error(`桩 fetch 未覆盖的地址：${url}`);
    }) as typeof fetch;
  }

  test("正文：含代码段的文章整篇 ok=true，代码段原样透传、正常段翻出来", async () => {
    stubGoogleOk();
    const r = await translateArticle(uniqUrl(), [zhPara, codeSeg, zhPara], "en", "zh-Hans");
    expect(r.ok).toBe(true);
    expect(r.translated[0]).toBe(enPara);
    expect(r.translated[1]).toBe(codeSeg);
    expect(r.translated[2]).toBe(enPara);
  });

  test("正文：含代码段的缓存二次读取命中，代码段仍原样透传", async () => {
    stubGoogleOk();
    const url = uniqUrl();
    const r1 = await translateArticle(url, [zhPara, codeSeg, zhPara], "en", "zh-Hans");
    expect(r1.ok).toBe(true);
    expect(r1.fromCache).toBe(false);
    globalThis.fetch = (() => {
      throw new Error("缓存命中不应调接口");
    }) as unknown as typeof fetch;
    const r2 = await translateArticle(url, [zhPara, codeSeg, zhPara], "en", "zh-Hans");
    expect(r2.ok).toBe(true);
    expect(r2.fromCache).toBe(true);
    expect(r2.translated[1]).toBe(codeSeg);
    expect(r2.translated[0]).toBe(enPara);
  });

  test("正文：全是代码段时直接回原文 ok=true，不调接口", async () => {
    globalThis.fetch = (() => {
      throw new Error("全代码段不应调接口");
    }) as unknown as typeof fetch;
    const r = await translateArticle(uniqUrl(), [codeSeg], "en", "zh-Hans");
    expect(r.ok).toBe(true);
    expect(r.translated).toEqual([codeSeg]);
  });
});

describe("推文嵌入段透传（2026-12-20 SA Rugby 翻译失败修复）", () => {
  // 线上实测段落形态：合并段 + 配文复述 + Stream 链接段 + 署名日期行
  const tweetBlock = [
    "Canan Moodie finishes a Bulls team try in the corner 🐂🔵 📺 Stream #VURC on DStv: https://t.co/0P0NNhnwKw https://t.co/hCZIkgnZR9",
    "Canan Moodie finishes a Bulls team try in the corner 🐂🔵",
    "📺 Stream #VURC on DStv: https://t.co/0P0NNhnwKw https://t.co/hCZIkgnZR9",
    "— SuperSport Rugby (@SSRugby) December 19, 2026",
  ];
  const bodyPara =
    "The Bulls defeated the Sharks in Durban on Saturday after a two-and-a-half-hour rain delay, ending the hosts' long home winning streak with a performance built on discipline, territory and patience in difficult conditions.";

  test("强标记段：t.co 配文段与署名日期行判定为推文嵌入", () => {
    expect(isTweetEmbedSegment(tweetBlock[0])).toBe(true);
    expect(isTweetEmbedSegment(tweetBlock[2])).toBe(true);
    expect(isTweetEmbedSegment(tweetBlock[3])).toBe(true);
    // 配文复述段单看不强标记，靠邻近重复关系识别
    expect(isTweetEmbedSegment(tweetBlock[1])).toBe(false);
  });

  test("整块识别：合并段、复述段、链接段、署名行全跳过，正文段不误伤", () => {
    const paras = [bodyPara, ...tweetBlock, bodyPara];
    expect([...tweetEmbedIndexes(paras)].sort()).toEqual([1, 2, 3, 4]);
  });

  test("防误删：正常正文含 @handle、普通链接、话题标签不触发", () => {
    const normal =
      "The club confirmed on its account @BullsOfficial that tickets for the return fixture would go on sale next week, with details published at https://example.com/tickets and supporters using the #VURC hashtag to share travel plans for the trip to Durban.";
    expect(isTweetEmbedSegment(normal)).toBe(false);
    expect(tweetEmbedIndexes([bodyPara, normal, bodyPara]).size).toBe(0);
    // 长正文段引用 t.co 短链不整段跳（只剥链接进翻译）
    const longWithTco = `${bodyPara} ${bodyPara} Match footage was shared at https://t.co/abc123XYZ0 after the final whistle.`;
    expect(longWithTco.length).toBeGreaterThan(320);
    expect(isTweetEmbedSegment(longWithTco)).toBe(false);
  });

  const realFetch = globalThis.fetch;
  let n = 5000;
  const uniqUrl = () => `https://example.com/article-tweet/${++n}`;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("正文：含推文嵌入的文章整篇 ok=true，推文段原样透传且不进翻译请求", async () => {
    resetGoogleGatewayForTests();
    const zh =
      "公牛队周六在德班击败鲨鱼队，比赛因暴雨推迟了两个半小时。客队靠纪律、领地控制和耐心终结了主队漫长的主场连胜，在恶劣条件下打出了成熟的表现。";
    const sent: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.includes("translate.googleapis.com")) {
        const q = new URL(url).searchParams.get("q")!;
        sent.push(q);
        // 合并请求按行返回；单段请求回同一句中文
        const lines = q.split("\n").map(() => zh);
        return new Response(JSON.stringify([[[lines.join("\n"), q]]]), { status: 200 });
      }
      throw new Error(`桩 fetch 未覆盖的地址：${url}`);
    }) as typeof fetch;
    const paras = [bodyPara, ...tweetBlock, bodyPara];
    const r = await translateArticle(uniqUrl(), paras, "zh-Hans", "en");
    expect(r.ok).toBe(true);
    expect(r.translated[0]).toBe(zh);
    expect(r.translated.slice(1, 5)).toEqual(tweetBlock);
    expect(r.translated[5]).toBe(zh);
    expect(sent.join("\n")).not.toContain("t.co");
    expect(sent.join("\n")).not.toContain("SSRugby");
  });
});

describe("MyMemory 邮箱参数名 de（2026-12-12 额度层修复）", () => {
  const realFetch = globalThis.fetch;
  let savedKeys: Record<string, string | undefined> = {};
  let n = 4000;

  beforeEach(() => {
    savedKeys = {
      TRANSLATION_PROVIDER: process.env.TRANSLATION_PROVIDER,
      TRANSLATION_EMAIL: process.env.TRANSLATION_EMAIL,
    };
    process.env.TRANSLATION_PROVIDER = "mymemory";
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(savedKeys)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  function stubCapture() {
    const urls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("api.mymemory.translated.net")) {
        return new Response(
          JSON.stringify({
            responseData: { translatedText: "你好，世界" },
            responseStatus: 200,
          }),
          { status: 200 },
        );
      }
      throw new Error(`桩 fetch 未覆盖的地址：${url}`);
    }) as typeof fetch;
    return urls;
  }

  test("设了 TRANSLATION_EMAIL 时请求带 de=<邮箱>，不带 email=", async () => {
    process.env.TRANSLATION_EMAIL = "quota-test@example.com";
    const urls = stubCapture();
    const r = await translateTitles(
      [{ channelId: "us", url: `https://example.com/de-param/${++n}`, title: "Hello world today", sourceLang: "en" }],
      "zh-Hans",
    );
    expect(r.results[0].ok).toBe(true);
    expect(urls.length).toBe(1);
    const params = new URL(urls[0]).searchParams;
    expect(params.get("de")).toBe("quota-test@example.com");
    expect(params.has("email")).toBe(false);
  });

  test("未设 TRANSLATION_EMAIL 时请求不带 de 也不带 email", async () => {
    delete process.env.TRANSLATION_EMAIL;
    const urls = stubCapture();
    const r = await translateTitles(
      [{ channelId: "us", url: `https://example.com/de-param/${++n}`, title: "Hello world again", sourceLang: "en" }],
      "zh-Hans",
    );
    expect(r.results[0].ok).toBe(true);
    expect(urls.length).toBe(1);
    const params = new URL(urls[0]).searchParams;
    expect(params.has("de")).toBe(false);
    expect(params.has("email")).toBe(false);
  });
});

describe("段内广告 JS 剥离（2026-12-12 PPTV 正文翻译失败修复）", () => {
  // 线上实测 PPTV 段落（18 段 5502 字中的第 10 段）：泰文正文中间嵌
  // 整段广告 JS，旧逻辑切块后含代码块汉字占比跌破红线，整篇回原文。
  const pptvPara = "เตือนเฝ้าระวังค่าฝุ่นพุ่งเกินมาตรฐานช่วง 7 วัน! 12 – 18 ธ.ค.นี้ 11 ธ.ค. 2569 “อนุทิน” แจงสถานการณ์ฝุ่น PM2.5 กำชับผู้ว่าฯ ใช้กฎหมายควบคุม 11 ธ.ค. 2569 if(typeof runGoogleAds!=='undefined'){if((news_config_testing_ads!==undefined)&&(news_config_testing_ads==true)){}else{function runAdsInarticleDynamic_2(){googletag.cmd.push(function(){googletag.display('div-gpt-ppn-inarticle2');});}runGoogleAds.then(runAdsInarticleDynamic_2);}} ส่วนระบบแจ้งเตือน Alert ที่จะแจ้งเตือนไปยังมือถือประชาชนในพื้นที่ต่างๆ ทางด้านอธิบดีป้องกันและบรรเทาสาธารณภัย จะทำเลยทันที พร้อมมีข้อสั่งการเพิ่มเติมคือ จะไม่ใช่แค่การ Alert ไปถึงประชาชนอย่างเดียว แต่ต้อง Alert ไปถึงหน่วยงานราชการผู้ว่าฯ เพราะต้องบอกว่าเรื่องฝุ่น PM 2.5 เป็นภัยที่บางทีไม่ได้เกิดในจังหวัด แต่อาจจะลามหรือพัดมาจากจังหวัดอื่น หรือประเทศอื่นด้วยซ้ำเพราะมันเป็นภัยทางธรรมชาติ รวมถึงแต่ละจังหวัดจะต้องเช็คลิสต์เป็นข้อสั่งการว่าถ้าเกิดเรื่องนี้ต้องทำอะไรบ้าง";
  const thSource =
    "นายเอกนิติเปิดเผยหลังการประชุมคณะกรรมการป้องกันและแก้ไขปัญหาภัยพิบัติในพื้นที่ภาคกลางว่าสถานการณ์ฝุ่นในวันนี้ยังสามารถควบคุมได้และรัฐบาลเตรียมระบบแจ้งเตือนประชาชนในพื้นที่ต่างๆให้เตรียมความพร้อมรับมือ";

  test("PPTV 混排段：广告 JS 被剥，泰文正文与专名保留", () => {
    const stripped = stripInlineCodeJunk(pptvPara);
    expect(stripped).not.toContain("googletag");
    expect(stripped).not.toContain("runGoogleAds");
    expect(stripped).not.toContain("news_config_testing_ads");
    expect(stripped).toContain("เตือนเฝ้าระวังค่าฝุ่น");
    expect(stripped).toContain("ส่วนระบบแจ้งเตือน Alert");
    expect(stripped).toContain("PM 2.5");
  });

  test("正常英文引文/专名/数字不误删", () => {
    const para =
      'เมื่อถามว่าสถานการณ์ตอนนี้ถึงขั้นจะต้องมีการ Work from Home หรือไม่ นายเอกนิติกล่าวว่ายังไม่ถึงขั้นนั้น โดย GISTDA รายงานค่าฝุ่น PM 2.5 ในปี 2570 จะมาเร็วกว่าปกติ และประชาชนควรติดตามประกาศอย่างใกล้ชิด';
    expect(stripInlineCodeJunk(para)).toBe(para);
    const en =
      'The minister said "Work from Home" preparations would begin in 2570, and GISTDA reported that PM 2.5 levels in Bangkok remained under control for the seventh consecutive day.';
    expect(stripInlineCodeJunk(en)).toBe(en);
  });

  test("科技正文单特征引用不剥（window 赋值一句）", () => {
    const para =
      '工程师解释说，旧代码里 window.location.href = "https://example.com/some/long/path"; 这一句会在部分机型上触发跳转，导致页面白屏，修复版已经推送给全部用户。';
    expect(stripInlineCodeJunk(para)).toBe(para);
  });

  test("var 配置对象与 googletag 调用混排时剥离，正文保留", () => {
    const para =
      thSource +
      ' var news_config = {ads: "enabled", slot: "inarticle2"}; googletag.cmd.push(function(){googletag.display("div-gpt-1");}); ' +
      thSource;
    const stripped = stripInlineCodeJunk(para);
    expect(stripped).not.toContain("news_config");
    expect(stripped).not.toContain("googletag");
    expect(stripped).toContain("นายเอกนิติเปิดเผย");
  });

  test("连排 CSS 规则剥离，单条规则保留", () => {
    const css = ".ad-box{width:100%;height:250px} .ad-title{font-size:16px;color:red} ";
    expect(stripInlineCodeJunk(css + thSource)).not.toContain(".ad-box");
    const one = "文章讨论了 .ad-box{width:100%} 这种写法为什么会撑破移动端布局，并给出了替代方案供读者参考。";
    expect(stripInlineCodeJunk(one)).toBe(one);
  });

  test("防垃圾阈值未放宽：近无汉字/复读/回显垃圾仍被拦截", () => {
    // 近无汉字：泰文源译文几乎全是英文（非回显）仍拦
    expect(
      isPlausibleTranslation(
        thSource,
        "This is a long English rendering that contains almost no Chinese characters at all and keeps going with more and more words to fill the paragraph length.",
        "zh-Hans",
      ),
    ).toBe(false);
    // 复读垃圾仍拦
    expect(
      isPlausibleTranslation(thSource, "巴扎尔巴德巴里".repeat(20), "zh-Hans"),
    ).toBe(false);
    // 整段回显原文仍拦
    expect(isPlausibleTranslation(thSource, thSource, "zh-Hans")).toBe(false);
  });

  const realFetch = globalThis.fetch;
  let savedKeys: Record<string, string | undefined> = {};
  let n = 5000;
  const zhPara =
    "副总理兼财政部长在中央地区灾害防治委员会会议后表示，今天的粉尘形势仍可控制，政府已准备好预警系统，通知各地区民众提前做好应对准备，并要求各府密切监测空气质量变化，及时向公众发布最新情况。";

  beforeEach(() => {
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

  test("正文：PPTV 混排段整篇 ok=true，送翻译的块不含广告代码，译文不带代码", async () => {
    const sent: string[] = [];
    // 2026-12-23 按字节切块后泰文长段的块数变多（泰文 1 字 3 字节，480 字节
    // 上限≈160 字），桩不能再对每块都回同一段固定中文：同一段译文重复多次
    // 会被整篇复读校验（三元组/二元组多样性）如实拦下。这里按请求顺序从
    // zhPara 轮流取不同片段，模拟真实接口“逐块给不同译文”。
    let translatedSeq = 0;
    const nextZh = () => {
      const i = translatedSeq++;
      const span = Math.max(1, zhPara.length - 46);
      const start = (i * 7) % span;
      return zhPara.slice(start, start + 44) + "。";
    };
    const linesFor = (q: string) => q.split("\n").map(() => nextZh()).join("\n");
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.includes("translate.googleapis.com")) {
        const q = new URL(url).searchParams.get("q") ?? "";
        sent.push(q);
        return new Response(JSON.stringify([[[linesFor(q), "orig"]]]), { status: 200 });
      }
      if (url.includes("api.mymemory.translated.net")) {
        const q = new URL(url).searchParams.get("q") ?? "";
        sent.push(q);
        return new Response(
          JSON.stringify({ responseData: { translatedText: linesFor(q) }, responseStatus: 200 }),
          { status: 200 },
        );
      }
      throw new Error(`桩 fetch 未覆盖的地址：${url}`);
    }) as typeof fetch;
    const url = `https://example.com/article-inline-code/${++n}`;
    const r = await translateArticle(url, [pptvPara], "zh-Hans", "th");
    expect(r.ok).toBe(true);
    expect(r.translated[0]).toContain("副总理");
    expect(r.translated[0]).not.toContain("googletag");
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.join("")).not.toContain("googletag");
    expect(sent.join("")).not.toContain("runGoogleAds");
    // 缓存二次读取命中（对照剥离后输入复检，不误判好缓存）
    globalThis.fetch = (() => {
      throw new Error("缓存命中不应调接口");
    }) as unknown as typeof fetch;
    const r2 = await translateArticle(url, [pptvPara], "zh-Hans", "th");
    expect(r2.ok).toBe(true);
    expect(r2.fromCache).toBe(true);
    expect(r2.translated[0]).toBe(r.translated[0]);
  });
});

describe("火山机器翻译保底（2026-12-19 接入）", () => {
  const realFetch = globalThis.fetch;
  const saved: Record<string, string | undefined> = {};
  const keys = [
    "TRANSLATION_VOLC_ACCESS_KEY_ID",
    "TRANSLATION_VOLC_SECRET_ACCESS_KEY",
    "TRANSLATION_PROVIDER",
  ];
  beforeEach(() => {
    for (const k of keys) saved[k] = process.env[k];
    sqliteDb.exec("DELETE FROM translation_usage WHERE provider = 'volcengine'");
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    sqliteDb.exec("DELETE FROM translation_usage WHERE provider = 'volcengine'");
  });

  test("语种映射：zh-Hans→zh、蒙古语 mn 支持、表外语种跳过", () => {
    expect(volcLang("zh-Hans")).toBe("zh");
    expect(volcLang("zh-CN")).toBe("zh");
    expect(volcLang("mn")).toBe("mn");
    expect(volcLang("fa")).toBe("fa");
    expect(volcLang("xx")).toBeNull();
  });

  test("签名 V4 固定向量（独立 Python 实现对照）", () => {
    const { authorization, xDate } = signVolcRequest({
      accessKeyId: "test-ak",
      secretAccessKey: "test-secret",
      host: "translate.volcengineapi.com",
      query: "Action=TranslateText&Version=2020-06-01",
      body: '{"SourceLanguage":"en","TargetLanguage":"zh","TextList":["Hello world"]}',
      date: new Date("2026-12-19T06:00:00Z"),
    });
    expect(xDate).toBe("20261219T060000Z");
    expect(authorization).toBe(
      "HMAC-SHA256 Credential=test-ak/20261219/cn-north-1/translate/request, " +
        "SignedHeaders=content-type;host;x-date, " +
        "Signature=3573b111914ddcc3c1a135b6463b62756ba653dacf6d4bdc59bae0ad38cb0169",
    );
  });

  test("月度硬上限：预留记账到 180 万停、跨月重置", () => {
    expect(VOLC_MONTHLY_CHAR_CAP).toBe(1_800_000);
    const dec = Date.UTC(2026, 11, 19, 6, 0, 0);
    expect(volcMonthKey(dec)).toBe("2026-12");
    expect(reserveVolcChars(1_799_999, dec)).toBe(true);
    expect(reserveVolcChars(2, dec)).toBe(false);
    expect(reserveVolcChars(1, dec)).toBe(true);
    expect(reserveVolcChars(1, dec)).toBe(false);
    const jan = Date.UTC(2027, 0, 1, 0, 0, 0); // 上海时间 2027-01-01 08:00
    expect(volcMonthKey(jan)).toBe("2027-01");
    expect(reserveVolcChars(100, jan)).toBe(true);
  });

  test("未配 key 时火山不进链、provider 指定也降级 none", () => {
    delete process.env.TRANSLATION_VOLC_ACCESS_KEY_ID;
    delete process.env.TRANSLATION_VOLC_SECRET_ACCESS_KEY;
    process.env.TRANSLATION_PROVIDER = "auto";
    expect(isVolcConfigured()).toBe(false);
    expect(resolveChain()).not.toContain("volcengine");
    process.env.TRANSLATION_PROVIDER = "volcengine";
    expect(resolveChain()).toEqual(["none"]);
  });

  test("配 key 后标题走火山：请求签名头齐全、译文入缓存、字符记账", async () => {
    process.env.TRANSLATION_VOLC_ACCESS_KEY_ID = "test-ak";
    process.env.TRANSLATION_VOLC_SECRET_ACCESS_KEY = "test-secret";
    process.env.TRANSLATION_PROVIDER = "volcengine";
    let seenAuth = "";
    let seenBody = "";
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      expect(String(url)).toContain("translate.volcengineapi.com/?Action=TranslateText&Version=2020-06-01");
      seenAuth = String((init?.headers as Record<string, string>)["Authorization"] ?? "");
      seenBody = String(init?.body ?? "");
      return Response.json({
        TranslationList: [{ Translation: "你好世界新闻" }],
        ResponseMetadata: { Error: null },
      });
    }) as typeof fetch;
    const r = await translateTitles(
      [{ channelId: "us", url: "https://example.com/volc-1", title: "Hello world news", sourceLang: "en" }],
      "zh-Hans",
    );
    expect(r.results[0].ok).toBe(true);
    expect(r.results[0].translated).toBe("你好世界新闻");
    expect(seenAuth).toStartWith("HMAC-SHA256 Credential=test-ak/");
    expect(JSON.parse(seenBody)).toEqual({
      SourceLanguage: "en",
      TargetLanguage: "zh",
      TextList: ["Hello world news"],
    });
    const row = sqliteDb
      .query("SELECT chars FROM translation_usage WHERE provider = 'volcengine' AND month = ?")
      .get(volcMonthKey()) as { chars: number };
    expect(row.chars).toBe("Hello world news".length);
  });

  test("火山错误响应不当译文：诚实回原文不缓存", async () => {
    process.env.TRANSLATION_VOLC_ACCESS_KEY_ID = "test-ak";
    process.env.TRANSLATION_VOLC_SECRET_ACCESS_KEY = "test-secret";
    process.env.TRANSLATION_PROVIDER = "volcengine";
    globalThis.fetch = (async () =>
      Response.json({
        ResponseMetadata: { Error: { Code: "-415", Message: "unsupported" } },
      })) as unknown as typeof fetch;
    const r = await translateTitles(
      [{ channelId: "us", url: "https://example.com/volc-2", title: "Some headline here", sourceLang: "en" }],
      "zh-Hans",
    );
    expect(r.results[0].ok).toBe(false);
    expect(r.results[0].translated).toBe("Some headline here");
  });

  test("部分失败不整批作废：合并失败回退逐条、网络错误重试、业务错误不重试、记账不重复", async () => {
    process.env.TRANSLATION_ALIYUN_ACCESS_KEY_ID = "test-ak";
    process.env.TRANSLATION_ALIYUN_ACCESS_KEY_SECRET = "test-secret";
    process.env.TRANSLATION_PROVIDER = "aliyun";
    const calls = new Map<string, number>();
    let mergedCalls = 0;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const text = new URLSearchParams(String(init?.body ?? "")).get("SourceText") ?? "";
      if (text.includes("\n")) {
        mergedCalls++;
        return Response.json({ Code: 10010, Message: "merged rejected" });
      }
      calls.set(text, (calls.get(text) ?? 0) + 1);
      if (text.includes("Flaky") && calls.get(text) === 1) {
        throw new Error("network down"); // 网络错误：重试一次
      }
      if (text.includes("Broken")) {
        return Response.json({ Code: 10010, Message: "always fails" }); // 业务错误：不重试
      }
      return Response.json({
        Code: 200,
        Message: "success",
        Data: { Translated: "译文：" + text },
      });
    }) as typeof fetch;
    const uniq = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const titles = [
      `Good headline alpha ${uniq}`,
      `Flaky headline beta ${uniq}`,
      `Broken headline gamma ${uniq}`,
    ];
    const r = await translateTitles(
      titles.map((title, i) => ({
        channelId: "us",
        url: `https://example.com/aliyun-partial-${uniq}-${i}`,
        title,
        sourceLang: "en",
      })),
      "zh-Hans",
    );
    const byTitle = new Map(r.results.map((x) => [x.title, x]));
    expect(mergedCalls).toBe(1); // 先合并请求，业务失败后回退逐条隔离
    expect(byTitle.get(titles[0])?.ok).toBe(true);
    expect(byTitle.get(titles[1])?.ok).toBe(true); // 网络错误重试后成功
    expect(byTitle.get(titles[2])?.ok).toBe(false); // 只废该条
    expect(byTitle.get(titles[2])?.translated).toBe(titles[2]);
    expect(calls.get(titles[0])).toBe(1);
    expect(calls.get(titles[1])).toBe(2);
    expect(calls.get(titles[2])).toBe(1); // 业务错误不重试
    const row = sqliteDb
      .query("SELECT chars FROM translation_usage WHERE provider = 'aliyun' AND month = ?")
      .get(volcMonthKey()) as { chars: number };
    // 每条只记账一次，合并/回退/重试不重复记账
    expect(row.chars).toBe(titles.reduce((n, t) => n + t.length, 0));
  });
});

describe("阿里云机器翻译保底（2026-12-19 接入）", () => {
  const realFetch = globalThis.fetch;
  const saved: Record<string, string | undefined> = {};
  const keys = [
    "TRANSLATION_ALIYUN_ACCESS_KEY_ID",
    "TRANSLATION_ALIYUN_ACCESS_KEY_SECRET",
    "TRANSLATION_PROVIDER",
  ];
  beforeEach(() => {
    for (const k of keys) saved[k] = process.env[k];
    sqliteDb.exec("DELETE FROM translation_usage WHERE provider = 'aliyun'");
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    sqliteDb.exec("DELETE FROM translation_usage WHERE provider = 'aliyun'");
  });

  test("语种映射：zh-Hans→zh、zh-Hant→zh-tw、蒙古语 mn 支持、表外跳过", () => {
    expect(aliyunLang("zh-Hans")).toBe("zh");
    expect(aliyunLang("zh-Hant")).toBe("zh-tw");
    expect(aliyunLang("mn")).toBe("mn");
    expect(aliyunLang("fa")).toBe("fa");
    expect(aliyunLang("nb")).toBe("no");
    expect(aliyunLang("xx")).toBeNull();
  });

  test("RPC 签名固定向量（独立 Python 实现对照）", () => {
    const { signature, body } = signAliyunRequest({
      accessKeyId: "test-ak",
      accessKeySecret: "test-secret",
      params: {
        Action: "TranslateGeneral",
        FormatType: "text",
        Scene: "general",
        SourceLanguage: "en",
        SourceText: "Hello world",
        TargetLanguage: "zh",
      },
      date: new Date("2026-12-19T06:00:00Z"),
      nonce: "test-nonce-123",
    });
    expect(signature).toBe("qL8ReV+qfXg0dwFq7NeOp8Z7tt0=");
    expect(body).toContain("Signature=qL8ReV%2BqfXg0dwFq7NeOp8Z7tt0%3D");
    expect(body).toContain("SourceText=Hello%20world");
  });

  test("月度硬上限：预留记账到 90 万停、跨月重置、与火山账本隔离", () => {
    expect(ALIYUN_MONTHLY_CHAR_CAP).toBe(900_000);
    const dec = Date.UTC(2026, 11, 19, 6, 0, 0);
    expect(reserveAliyunChars(899_999, dec)).toBe(true);
    expect(reserveAliyunChars(2, dec)).toBe(false);
    expect(reserveAliyunChars(1, dec)).toBe(true);
    expect(reserveAliyunChars(1, dec)).toBe(false);
    const jan = Date.UTC(2027, 0, 1, 0, 0, 0);
    expect(reserveAliyunChars(100, jan)).toBe(true);
    sqliteDb.exec("DELETE FROM translation_usage WHERE provider = 'volcengine'");
    expect(reserveVolcChars(100, dec)).toBe(true);
    sqliteDb.exec("DELETE FROM translation_usage WHERE provider = 'volcengine'");
  });

  test("未配 key 时阿里云不进链、provider 指定也降级 none", () => {
    delete process.env.TRANSLATION_ALIYUN_ACCESS_KEY_ID;
    delete process.env.TRANSLATION_ALIYUN_ACCESS_KEY_SECRET;
    process.env.TRANSLATION_PROVIDER = "auto";
    expect(isAliyunConfigured()).toBe(false);
    expect(resolveChain()).not.toContain("aliyun");
    process.env.TRANSLATION_PROVIDER = "aliyun";
    expect(resolveChain()).toEqual(["none"]);
  });

  test("配 key 后标题走阿里云：签名参数齐全、译文入缓存、字符记账", async () => {
    process.env.TRANSLATION_ALIYUN_ACCESS_KEY_ID = "test-ak";
    process.env.TRANSLATION_ALIYUN_ACCESS_KEY_SECRET = "test-secret";
    process.env.TRANSLATION_PROVIDER = "aliyun";
    let seenBody = "";
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      expect(String(url)).toBe("https://mt.cn-hangzhou.aliyuncs.com/");
      seenBody = String(init?.body ?? "");
      return Response.json({
        Code: 200,
        Message: "success",
        Data: { Translated: "你好世界新闻" },
      });
    }) as typeof fetch;
    const r = await translateTitles(
      [{ channelId: "us", url: "https://example.com/aliyun-1", title: "Hello world news", sourceLang: "en" }],
      "zh-Hans",
    );
    expect(r.results[0].ok).toBe(true);
    expect(r.results[0].translated).toBe("你好世界新闻");
    expect(seenBody).toContain("Action=TranslateGeneral");
    expect(seenBody).toContain("SignatureMethod=HMAC-SHA1");
    expect(seenBody).toContain("Signature=");
    const row = sqliteDb
      .query("SELECT chars FROM translation_usage WHERE provider = 'aliyun' AND month = ?")
      .get(volcMonthKey()) as { chars: number };
    expect(row.chars).toBe("Hello world news".length);
  });

  test("阿里云错误响应不当译文：诚实回原文不缓存", async () => {
    process.env.TRANSLATION_ALIYUN_ACCESS_KEY_ID = "test-ak";
    process.env.TRANSLATION_ALIYUN_ACCESS_KEY_SECRET = "test-secret";
    process.env.TRANSLATION_PROVIDER = "aliyun";
    globalThis.fetch = (async () =>
      Response.json({ Code: 10010, Message: "账号没有开通服务" })) as unknown as typeof fetch;
    const r = await translateTitles(
      [{ channelId: "us", url: "https://example.com/aliyun-2", title: "Some headline here", sourceLang: "en" }],
      "zh-Hans",
    );
    expect(r.results[0].ok).toBe(false);
    expect(r.results[0].translated).toBe("Some headline here");
  });

  test("部分失败不整批作废：合并失败回退逐条、网络错误重试、业务错误不重试、记账不重复", async () => {
    process.env.TRANSLATION_ALIYUN_ACCESS_KEY_ID = "test-ak";
    process.env.TRANSLATION_ALIYUN_ACCESS_KEY_SECRET = "test-secret";
    process.env.TRANSLATION_PROVIDER = "aliyun";
    const calls = new Map<string, number>();
    let mergedCalls = 0;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const text = new URLSearchParams(String(init?.body ?? "")).get("SourceText") ?? "";
      if (text.includes("\n")) {
        mergedCalls++;
        return Response.json({ Code: 10010, Message: "merged rejected" });
      }
      calls.set(text, (calls.get(text) ?? 0) + 1);
      if (text.includes("Flaky") && calls.get(text) === 1) {
        throw new Error("network down"); // 网络错误：重试一次
      }
      if (text.includes("Broken")) {
        return Response.json({ Code: 10010, Message: "always fails" }); // 业务错误：不重试
      }
      return Response.json({
        Code: 200,
        Message: "success",
        Data: { Translated: "译文：" + text },
      });
    }) as typeof fetch;
    const uniq = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const titles = [
      `Good headline alpha ${uniq}`,
      `Flaky headline beta ${uniq}`,
      `Broken headline gamma ${uniq}`,
    ];
    const r = await translateTitles(
      titles.map((title, i) => ({
        channelId: "us",
        url: `https://example.com/aliyun-partial-${uniq}-${i}`,
        title,
        sourceLang: "en",
      })),
      "zh-Hans",
    );
    const byTitle = new Map(r.results.map((x) => [x.title, x]));
    expect(mergedCalls).toBe(1); // 先合并请求，业务失败后回退逐条隔离
    expect(byTitle.get(titles[0])?.ok).toBe(true);
    expect(byTitle.get(titles[1])?.ok).toBe(true); // 网络错误重试后成功
    expect(byTitle.get(titles[2])?.ok).toBe(false); // 只废该条
    expect(byTitle.get(titles[2])?.translated).toBe(titles[2]);
    expect(calls.get(titles[0])).toBe(1);
    expect(calls.get(titles[1])).toBe(2);
    expect(calls.get(titles[2])).toBe(1); // 业务错误不重试
    const row = sqliteDb
      .query("SELECT chars FROM translation_usage WHERE provider = 'aliyun' AND month = ?")
      .get(volcMonthKey()) as { chars: number };
    // 每条只记账一次，合并/回退/重试不重复记账
    expect(row.chars).toBe(titles.reduce((n, t) => n + t.length, 0));
  });
});

test("near-limit named-entity list retains sentence context without relaxing validation",()=>{
  const names=Array.from({length:44},(_,i)=>"County"+String(i).padStart(2,"0")).join(", ");
  const paragraph="The expected rainfall will affect "+names+".";
  expect(paragraph.length).toBeGreaterThan(400);
  expect(new TextEncoder().encode(paragraph).length).toBeLessThanOrEqual(480);
  expect(splitIntoChunks([paragraph]).chunks.length).toBe(2);
  expect(splitArticleTranslationChunks(["First.",paragraph,"Last."])).toEqual({
    chunks:["First.",paragraph,"Last."],paraOfChunk:[0,1,2]
  });
  const enormous=paragraph.repeat(3);
  // 2026-12-23 起正文按 UTF-8 字节（≤480）切块，不再按 400 字符：
  // 纯 ASCII 的 enormous 每段 ≤480 字节，整句保留 3 块，拼回去与原文一致，
  // 每块字节数都在 MyMemory 的 500 字节上限内。
  const byBytes = splitIntoChunksByBytes([enormous]);
  expect(splitArticleTranslationChunks([enormous]).chunks).toEqual(byBytes.chunks);
  expect(byBytes.chunks.length).toBe(3);
  expect(byBytes.chunks.join("")).toBe(enormous);
  for (const c of byBytes.chunks) expect(new TextEncoder().encode(c).length).toBeLessThanOrEqual(480);
  expect(isPlausibleTranslation(paragraph,paragraph,"zh-Hans")).toBe(false);
});

test("splitIntoChunksByBytes：中文按字节切，每块 ≤480 字节且拼回原文", () => {
  const zh = "今天天气很好，我们一起去公园散步。".repeat(12); // 204 字 ≈ 612 字节
  expect(new TextEncoder().encode(zh).length).toBeGreaterThan(480);
  const { chunks, paraOfChunk } = splitIntoChunksByBytes([zh]);
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.join("")).toBe(zh);
  for (const c of chunks) {
    expect(new TextEncoder().encode(c).length).toBeLessThanOrEqual(480);
    // 不能把多字节字符劈成乱码：解码后不应出现替换符
    expect(c).not.toContain("\uFFFD");
  }
  expect(paraOfChunk.every((p) => p === 0)).toBe(true);
  // 超长单句（无标点可断）：硬切也不劈开汉字
  const noStop = "春".repeat(400); // 1200 字节
  const hard = splitIntoChunksByBytes([noStop]);
  expect(hard.chunks.join("")).toBe(noStop);
  for (const c of hard.chunks) expect(new TextEncoder().encode(c).length).toBeLessThanOrEqual(480);
});

describe("本地翻译提速与隧道（2026-12-23）", () => {
  const realFetch = globalThis.fetch;
  const saved: Record<string, string | undefined> = {};
  const keys = [
    "TRANSLATION_PROVIDER",
    "TRANSLATION_API_KEY",
    "TRANSLATION_API_BASE",
    "TRANSLATION_MODEL",
    "TRANSLATION_ALIYUN_ACCESS_KEY_ID",
    "TRANSLATION_ALIYUN_ACCESS_KEY_SECRET",
    "TRANSLATION_VOLC_ACCESS_KEY_ID",
    "TRANSLATION_VOLC_SECRET_ACCESS_KEY",
  ];
  beforeEach(() => {
    for (const k of keys) saved[k] = process.env[k];
    sqliteDb.exec("DELETE FROM translation_usage WHERE provider IN ('aliyun','volcengine')");
    resetGoogleGatewayForTests();
    setTranslateTransportForTests(null);
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    setTranslateTransportForTests(null);
    resetGoogleGatewayForTests();
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    sqliteDb.exec("DELETE FROM translation_usage WHERE provider IN ('aliyun','volcengine')");
  });

  // 确定性伪译文：长度约为原文一半的汉字串，逐行可复算以核对映射不错位
  function fakeLine(line: string): string {
    const target = Math.max(12, Math.floor(line.length / 2));
    let seed = 0;
    for (const c of line) seed = (seed * 31 + c.charCodeAt(0)) >>> 0;
    let out = "";
    for (let i = 0; i < target; i++) {
      seed = (seed * 1103515245 + 12345) >>> 0;
      out += String.fromCharCode(0x4e00 + (seed % 0x5200));
    }
    return out;
  }
  function aliyunMock(onText: (text: string) => Response | Promise<Response>) {
    let requests = 0;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      requests++;
      const text = new URLSearchParams(String(init?.body ?? "")).get("SourceText") ?? "";
      return onText(text);
    }) as typeof fetch;
    return () => requests;
  }
  function okAliyun(text: string): Response {
    return Response.json({
      Code: 200,
      Message: "success",
      Data: { Translated: text.split("\n").map(fakeLine).join("\n") },
    });
  }
  function setAliyunOnly() {
    process.env.TRANSLATION_ALIYUN_ACCESS_KEY_ID = "test-ak";
    process.env.TRANSLATION_ALIYUN_ACCESS_KEY_SECRET = "test-secret";
    delete process.env.TRANSLATION_VOLC_ACCESS_KEY_ID;
    delete process.env.TRANSLATION_VOLC_SECRET_ACCESS_KEY;
    process.env.TRANSLATION_PROVIDER = "aliyun";
  }

  test("阿里云合并短块：20 条标题一个请求，拆回映射不错位", async () => {
    setAliyunOnly();
    const count = aliyunMock(okAliyun);
    const uniq = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const titles = Array.from({ length: 20 }, (_, i) =>
      `Technology headline number ${i} about global markets and policy ${uniq}`);
    const r = await translateTitles(
      titles.map((title, i) => ({
        channelId: "us",
        url: `https://example.com/merge-${uniq}-${i}`,
        title,
        sourceLang: "en",
      })),
      "zh-Hans",
    );
    expect(count()).toBe(1);
    expect(r.results.every((x) => x.ok)).toBe(true);
    for (const x of r.results) expect(x.translated).toBe(fakeLine(x.title));
  });

  test("合并拆分对不上回退逐条，不错位", async () => {
    setAliyunOnly();
    const count = aliyunMock((text) => {
      if (text.includes("\n")) {
        // 只回一行：拆分数量对不上
        return Response.json({ Code: 200, Data: { Translated: fakeLine(text) } });
      }
      return okAliyun(text);
    });
    const uniq = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const titles = [0, 1, 2].map((i) => `Split fallback headline ${i} for testing ${uniq}`);
    const r = await translateTitles(
      titles.map((title, i) => ({
        channelId: "us",
        url: `https://example.com/split-${uniq}-${i}`,
        title,
        sourceLang: "en",
      })),
      "zh-Hans",
    );
    expect(count()).toBe(1 + 3);
    expect(r.results.every((x) => x.ok)).toBe(true);
    for (const x of r.results) expect(x.translated).toBe(fakeLine(x.title));
  });

  test("重试分类：HTTP 5xx 重试、4xx 不重试", async () => {
    setAliyunOnly();
    const uniq = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    let calls500 = 0;
    aliyunMock(() => {
      calls500++;
      return calls500 === 1
        ? new Response("err", { status: 503 })
        : okAliyun(`Retry five hundred headline ${uniq}`);
    });
    const r1 = await translateTitles(
      [{ channelId: "us", url: `https://example.com/retry500-${uniq}`, title: `Retry five hundred headline ${uniq}`, sourceLang: "en" }],
      "zh-Hans",
    );
    expect(r1.results[0].ok).toBe(true);
    expect(calls500).toBe(2);

    let calls400 = 0;
    aliyunMock(() => {
      calls400++;
      return new Response("bad", { status: 400 });
    });
    const r2 = await translateTitles(
      [{ channelId: "us", url: `https://example.com/retry400-${uniq}`, title: `Retry four hundred headline ${uniq}`, sourceLang: "en" }],
      "zh-Hans",
    );
    expect(r2.results[0].ok).toBe(false);
    expect(calls400).toBe(1);
  });

  test("合并译文仍过质量校验：回原文英文被拦截不缓存", async () => {
    setAliyunOnly();
    aliyunMock((text) =>
      Response.json({ Code: 200, Data: { Translated: text } }));
    const uniq = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const title = `Quality guard headline that must not pass untranslated ${uniq}`;
    const r = await translateTitles(
      [{ channelId: "us", url: `https://example.com/quality-${uniq}`, title, sourceLang: "en" }],
      "zh-Hans",
    );
    expect(r.results[0].ok).toBe(false);
    expect(r.results[0].translated).toBe(title);
  });

  test("隧道成功：LLM 请求经隧道，POST body/header/超时透传", async () => {
    process.env.TRANSLATION_PROVIDER = "auto";
    process.env.TRANSLATION_API_KEY = "test-llm-key";
    process.env.TRANSLATION_API_BASE = "https://api.groq.com/openai/v1";
    process.env.TRANSLATION_MODEL = "test-model";
    delete process.env.TRANSLATION_ALIYUN_ACCESS_KEY_ID;
    delete process.env.TRANSLATION_ALIYUN_ACCESS_KEY_SECRET;
    delete process.env.TRANSLATION_VOLC_ACCESS_KEY_ID;
    delete process.env.TRANSLATION_VOLC_SECRET_ACCESS_KEY;
    const uniq = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const title = `Tunnel headline about artificial intelligence ${uniq}`;
    let seen: { url: string; timeoutMs: number; method: string; body?: string; headers?: Record<string, string> } | null = null;
    let directCalls = 0;
    globalThis.fetch = (async () => {
      directCalls++;
      throw new Error("direct fetch must not be used when proxy present");
    }) as typeof fetch;
    setTranslateTransportForTests({
      resolveProxy: async () => ({ host: "127.0.0.1", port: 65533 }),
      tunnelFetch: async (url, _proxy, timeoutMs, opts) => {
        seen = { url, timeoutMs, method: opts.method, body: opts.body, headers: opts.headers };
        return {
          text: JSON.stringify({
            choices: [{ message: { content: JSON.stringify([fakeLine(title)]) } }],
          }),
        };
      },
    });
    const r = await translateTitles(
      [{ channelId: "us", url: `https://example.com/tunnel-${uniq}`, title, sourceLang: "en" }],
      "zh-Hans",
    );
    expect(r.results[0].ok).toBe(true);
    expect(r.results[0].translated).toBe(fakeLine(title));
    expect(directCalls).toBe(0);
    expect(seen!.url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(seen!.method).toBe("POST");
    expect(seen!.timeoutMs).toBe(25_000);
    expect(seen!.headers?.Authorization).toBe("Bearer test-llm-key");
    expect(seen!.headers?.["Content-Type"]).toBe("application/json");
    expect(seen!.body).toContain("test-model");
  });

  test("隧道失败快速落阿里云，冷却期内境外不再逐家等超时", async () => {
    process.env.TRANSLATION_PROVIDER = "auto";
    process.env.TRANSLATION_API_KEY = "test-llm-key";
    process.env.TRANSLATION_API_BASE = "https://api.groq.com/openai/v1";
    process.env.TRANSLATION_MODEL = "test-model";
    process.env.TRANSLATION_ALIYUN_ACCESS_KEY_ID = "test-ak";
    process.env.TRANSLATION_ALIYUN_ACCESS_KEY_SECRET = "test-secret";
    delete process.env.TRANSLATION_VOLC_ACCESS_KEY_ID;
    delete process.env.TRANSLATION_VOLC_SECRET_ACCESS_KEY;
    let tunnelCalls = 0;
    setTranslateTransportForTests({
      resolveProxy: async () => ({ host: "127.0.0.1", port: 65533 }),
      tunnelFetch: async () => {
        tunnelCalls++;
        throw new Error("connect proxy failed");
      },
    });
    aliyunMock(okAliyun);
    const uniq = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const t0 = Date.now();
    const r1 = await translateTitles(
      [{ channelId: "us", url: `https://example.com/tunnelfail-${uniq}-1`, title: `Tunnel failure fallback headline one ${uniq}`, sourceLang: "en" }],
      "zh-Hans",
    );
    const r2 = await translateTitles(
      [{ channelId: "us", url: `https://example.com/tunnelfail-${uniq}-2`, title: `Tunnel failure fallback headline two ${uniq}`, sourceLang: "en" }],
      "zh-Hans",
    );
    const elapsed = Date.now() - t0;
    expect(r1.results[0].ok).toBe(true);
    expect(r2.results[0].ok).toBe(true);
    expect(r1.provider).toContain("aliyun");
    // 第一次隧道失败后进入冷却：LLM/Google/MyMemory 与第二次调用都不再试隧道
    expect(tunnelCalls).toBe(1);
    expect(elapsed).toBeLessThan(2_000);
  });

  test("无代理直连不变：不走隧道、直连 fetch 照常", async () => {
    process.env.TRANSLATION_PROVIDER = "auto";
    process.env.TRANSLATION_API_KEY = "test-llm-key";
    process.env.TRANSLATION_API_BASE = "https://api.groq.com/openai/v1";
    process.env.TRANSLATION_MODEL = "test-model";
    delete process.env.TRANSLATION_ALIYUN_ACCESS_KEY_ID;
    delete process.env.TRANSLATION_ALIYUN_ACCESS_KEY_SECRET;
    delete process.env.TRANSLATION_VOLC_ACCESS_KEY_ID;
    delete process.env.TRANSLATION_VOLC_SECRET_ACCESS_KEY;
    const uniq = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const title = `Direct connection headline without proxy ${uniq}`;
    let tunnelCalls = 0;
    setTranslateTransportForTests({
      resolveProxy: async () => null,
      tunnelFetch: async () => {
        tunnelCalls++;
        throw new Error("tunnel must not be used without proxy");
      },
    });
    globalThis.fetch = (async () =>
      Response.json({
        choices: [{ message: { content: JSON.stringify([fakeLine(title)]) } }],
      })) as unknown as typeof fetch;
    const r = await translateTitles(
      [{ channelId: "us", url: `https://example.com/direct-${uniq}`, title, sourceLang: "en" }],
      "zh-Hans",
    );
    expect(r.results[0].ok).toBe(true);
    expect(tunnelCalls).toBe(0);
  });

  test("国内保底顺序阿里云在火山前；火山失败冷却跳过", async () => {
    process.env.TRANSLATION_PROVIDER = "auto";
    delete process.env.TRANSLATION_API_KEY;
    process.env.TRANSLATION_ALIYUN_ACCESS_KEY_ID = "test-ak";
    process.env.TRANSLATION_ALIYUN_ACCESS_KEY_SECRET = "test-secret";
    process.env.TRANSLATION_VOLC_ACCESS_KEY_ID = "test-ak";
    process.env.TRANSLATION_VOLC_SECRET_ACCESS_KEY = "test-secret";
    const chain = resolveChain();
    expect(chain.indexOf("aliyun")).toBeGreaterThan(-1);
    expect(chain.indexOf("aliyun")).toBeLessThan(chain.indexOf("volcengine"));

    process.env.TRANSLATION_PROVIDER = "volcengine";
    let volcCalls = 0;
    globalThis.fetch = (async () => {
      volcCalls++;
      return Response.json({
        ResponseMetadata: { Error: { Code: "-415", Message: "unsupported" } },
      });
    }) as unknown as typeof fetch;
    const uniq = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const r1 = await translateTitles(
      [{ channelId: "us", url: `https://example.com/volcdown-${uniq}-1`, title: `Volcengine cooldown headline one ${uniq}`, sourceLang: "en" }],
      "zh-Hans",
    );
    const r2 = await translateTitles(
      [{ channelId: "us", url: `https://example.com/volcdown-${uniq}-2`, title: `Volcengine cooldown headline two ${uniq}`, sourceLang: "en" }],
      "zh-Hans",
    );
    expect(r1.results[0].ok).toBe(false);
    expect(r2.results[0].ok).toBe(false);
    expect(volcCalls).toBe(1); // 第二次冷却跳过，不再发请求
  });
});
