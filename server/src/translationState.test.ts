import { describe, expect, test } from "bun:test";
import {
  missingTranslationItems,
  pruneFailedTranslations,
  readerTranslationKey,
  rememberReaderTranslation,
  READER_TRANSLATION_CACHE_MAX,
} from "../../client/src/translationState";

describe("标题翻译状态（快照切换不冲译文）", () => {
  test("新版本只清 failed，ok/pending 保留", () => {
    const next = pruneFailedTranslations({
      a: { status: "ok", text: "甲" },
      b: { status: "pending" },
      c: { status: "failed" },
    });
    expect(Object.keys(next).sort()).toEqual(["a", "b"]);
  });

  test("增量补翻只挑无状态条目（含失败被清后重试）", () => {
    const items = [{ url: "a" }, { url: "b" }, { url: "c" }];
    const state = pruneFailedTranslations({
      a: { status: "ok", text: "甲" },
      c: { status: "failed" },
    });
    expect(missingTranslationItems(items, state).map((i) => i.url)).toEqual(["b", "c"]);
  });

  test("数据后到：空状态时全球条目全部待翻", () => {
    const items = [{ url: "x" }, { url: "y" }];
    expect(missingTranslationItems(items, {})).toHaveLength(2);
  });
});

describe("阅读器译文缓存（重开直接显示译文）", () => {
  test("键按条目标识+目标语言区分，storyId 优先", () => {
    const item = { storyId: "s1", publicationId: "p1", url: "https://a.example/x" };
    expect(readerTranslationKey(item, "zh-Hans")).toBe(readerTranslationKey({ ...item, url: "https://b.example/y" }, "zh-Hans"));
    expect(readerTranslationKey(item, "zh-Hans")).not.toBe(readerTranslationKey(item, "ja"));
    expect(readerTranslationKey({ url: "https://a.example/x" }, "zh-Hans"))
      .not.toBe(readerTranslationKey({ url: "https://a.example/y" }, "zh-Hans"));
  });

  test("写入后可取回；超上限淘汰最旧，重复写入刷新位置", () => {
    const cache = new Map<string, string[]>();
    rememberReaderTranslation(cache, "k1", ["译文一"]);
    expect(cache.get("k1")).toEqual(["译文一"]);
    for (let i = 2; i <= READER_TRANSLATION_CACHE_MAX + 1; i++) {
      rememberReaderTranslation(cache, `k${i}`, [`译文${i}`]);
    }
    expect(cache.size).toBe(READER_TRANSLATION_CACHE_MAX);
    expect(cache.has("k1")).toBe(false);
    rememberReaderTranslation(cache, "k2", ["新译文二"]);
    rememberReaderTranslation(cache, "k-new", ["新"]);
    expect(cache.get("k2")).toEqual(["新译文二"]);
  });
});
