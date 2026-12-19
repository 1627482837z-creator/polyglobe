import { describe, expect, test } from "bun:test";
import {
  missingTranslationItems,
  pruneFailedTranslations,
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
