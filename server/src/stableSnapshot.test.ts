import { describe, expect, test } from "bun:test";
import { mergeStableChannels } from "../../client/src/stableSnapshot";

const it = (id: string, rank: number, extra = {}) => ({ storyId: id, url: `https://x/${id}`, rank, ...extra });
describe("列表稳定合并", () => {
  test("保留旧顺序、新条目追加、消失移除、字段更新", () => {
    const prev = [{ id: "global", items: [it("a", 1), it("b", 2), it("c", 3)] }];
    const next = [{ id: "global", items: [it("c", 1), it("d", 2), it("a", 3, { readerState: "verified-full" })] }];
    const out = mergeStableChannels(prev, next as never);
    expect(out[0].items.map((i) => i.storyId)).toEqual(["a", "c", "d"]);
    expect(out[0].items.map((i) => i.rank)).toEqual([1, 2, 3]);
    expect((out[0].items[0] as { readerState?: string }).readerState).toBe("verified-full");
  });
  test("无上一份时原样返回", () => {
    const next = [{ id: "global", items: [it("a", 1)] }];
    expect(mergeStableChannels(undefined, next)).toBe(next);
  });
});
