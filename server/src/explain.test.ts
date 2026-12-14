import { describe, expect, test } from "bun:test";
import {
  chineseEntityCandidates,
  countIndependentSources,
  explainEnabled,
  judgeEligibility,
  markConflicts,
  assembleMaterials,
  selectFocusEvents,
} from "./explain";
import type { NewsItem } from "./schema";

function item(partial: Partial<NewsItem>): NewsItem {
  return {
    rank: 1,
    title: "测试标题新闻事件发生",
    url: "https://example.com/a",
    source: "媒体A",
    publishedAt: "2026-12-14T00:00:00Z",
    publishedAtKind: "exact",
    readerState: "unverified",
    ...partial,
  } as NewsItem;
}

describe("阶段2.1a 资格判定", () => {
  test("正：2家独立媒体各1篇verified-full → eligible", () => {
    const e = judgeEligibility([
      item({ source: "BBC", title: "地震袭击沿海城市救援展开", readerState: "verified-full", canonicalUrl: "https://bbc.com/1" }),
      item({ source: "央视新闻", title: "沿海城市地震救援正在进行", readerState: "verified-full", canonicalUrl: "https://cctv.com/1" }),
    ]);
    expect(e.state).toBe("eligible");
    expect(e.independentSources).toBe(2);
  });

  test("反：通讯社稿多家转载 → 独立计1 → insufficient", () => {
    const title = "地震袭击沿海城市造成多人受伤救援展开";
    const e = judgeEligibility([
      item({ source: "Reuters", title, readerState: "verified-full", canonicalUrl: "https://reuters.com/1" }),
      item({ source: "媒体B", title: "地震袭击沿海城市造成多人受伤救援进行", canonicalUrl: "https://b.com/1" }),
      item({ source: "媒体C", title: "地震袭击沿海城市多人受伤救援展开中", canonicalUrl: "https://c.com/1" }),
    ]);
    expect(e.independentSources).toBe(1);
    expect(e.state).toBe("insufficient");
  });

  test("反：同机构别名域名 → 计1", () => {
    const n = countIndependentSources([
      item({ source: "BBC", title: "标题甲完全不同内容一", linkDomain: "bbc.com" }),
      item({ source: "BBC波斯语", title: "标题乙毫无关系内容二", linkDomain: "feeds.bbci.co.uk" }),
    ]);
    expect(n).toBe(1);
  });

  test("反：无verified-full → insufficient，摘要不构成资格", () => {
    const e = judgeEligibility([
      item({ source: "媒体A", readerState: "summary-only", summary: "合格摘要文本" }),
      item({ source: "媒体B", title: "另一家媒体的标题报道", canonicalUrl: "https://b.com/2" }),
    ]);
    expect(e.state).toBe("insufficient");
    expect(e.verifiedFullCount).toBe(0);
  });

  test("单条verified-full → single-source 例外标注", () => {
    const e = judgeEligibility([item({ readerState: "verified-full" })]);
    expect(e.state).toBe("single-source");
  });
});

describe("重点事件选取", () => {
  test("热点前8+全球前5先eventId去重，集合≤13", () => {
    const hot = Array.from({ length: 10 }, (_, i) =>
      item({ eventId: `ev-${i}`, url: `https://h.com/${i}` }));
    const global = [
      item({ eventId: "ev-0", url: "https://h.com/0" }), // 与热点重复
      ...Array.from({ length: 6 }, (_, i) => item({ eventId: `gv-${i}`, url: `https://g.com/${i}` })),
    ];
    const focus = selectFocusEvents(hot, global);
    expect(focus.length).toBe(13);
    expect(focus.filter((f) => f.eventId === "ev-0").length).toBe(1);
    expect(focus.filter((f) => f.from === "hot").length).toBe(8);
    expect(focus.filter((f) => f.from === "global").length).toBe(5);
  });
});

describe("冲突结构化预标记", () => {
  test("同单位数字不一致预标记", () => {
    const mats = assembleMaterials([
      item({ title: "事故造成20人受伤" }),
      item({ title: "事故造成30人受伤", source: "媒体B" }),
    ]);
    const marks = markConflicts(mats);
    expect(marks.some((m) => m.field === "number")).toBe(true);
  });
  test("数字一致不标记", () => {
    const mats = assembleMaterials([
      item({ title: "事故造成20人受伤" }),
      item({ title: "20人受伤送医治疗", source: "媒体B" }),
    ]);
    expect(markConflicts(mats).filter((m) => m.field === "number").length).toBe(0);
  });
});

describe("中文实体候选与开关", () => {
  test("材料未出现的新增机构名被识别，材料内出现的不报", () => {
    expect(chineseEntityCandidates("黄石市政府发布通报", "黄石市政府发布通报")).toEqual([]);
    const c = chineseEntityCandidates("某某集团宣布收购", "市场消息称收购将进行");
    expect(c.length).toBeGreaterThan(0);
  });
  test("开关默认关", () => {
    expect(explainEnabled({})).toBe(false);
    expect(explainEnabled({ EXPLAIN_ENABLED: "1" })).toBe(true);
  });
});
