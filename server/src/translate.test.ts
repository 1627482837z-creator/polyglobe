/**
 * 正文翻译最小集测试（2026-12-10 翻译收窄新增）：
 * splitIntoChunks 分块规则 + articleKey 缓存键稳定性。
 * 提供方真实调用（MyMemory/LLM）不进单元测试：额度有限且依赖外网，
 * 由 curl + 浏览器实测覆盖。
 */
import { describe, expect, test } from "bun:test";
import {
  UnsupportedLanguageError,
  articleKey,
  isSupportedLang,
  splitIntoChunks,
} from "./translate";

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
