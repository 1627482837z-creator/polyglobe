import { describe, expect, test } from "bun:test";
import { CHANNELS, CHANNEL_MAP } from "./channels";

describe("supplyLimited 来源供给受限标记", () => {
  test("蒙古英语策略：带供给受限说明，语言仍为 en", () => {
    expect(CHANNEL_MAP.mn.lang).toBe("en");
    expect(CHANNEL_MAP.mn.supplyLimited).toContain("英语新闻源更新较慢");
  });

  test("其余频道不带标记（不误标故障）", () => {
    const marked = CHANNELS.filter((c) => c.supplyLimited).map((c) => c.id);
    expect(marked).toEqual(["mn"]);
  });
});
