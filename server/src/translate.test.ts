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
import { db, runMigrations } from "./db";
import { articleTranslations } from "./schema";
import {
  UnsupportedLanguageError,
  articleKey,
  isPlausibleTranslation,
  isSupportedLang,
  isUntranslatableSegment,
  resolveChain,
  splitIntoChunks,
  translateArticle,
  translateTitles,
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

  test("提供方都失败时 warning 仍写额度不足/服务不可用", async () => {
    stubChain({ google: "fail", mymemory: "fail" });
    const r = await translateArticle(uniqUrl(), [zhPara], "en", "zh-Hans");
    expect(r.ok).toBe(false);
    expect(r.warning).toMatch(/额度不足或服务不可用/);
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

  test("正文：已缓存的垃圾译文读取时被删并重翻，之后缓存好译文", async () => {
    const url = uniqUrl();
    await db.insert(articleTranslations).values({
      articleKey: articleKey(url),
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
