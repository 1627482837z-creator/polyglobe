import { describe, expect, test } from "bun:test";
import { clusterChannels, eventEdge } from "./events";
import type { NewsItem } from "./schema";

function item(p: Partial<NewsItem>): NewsItem {
  return {
    rank: 1,
    title: "标题",
    url: "https://example.com/a",
    source: "媒体A",
    publishedAt: "2026-12-14T00:00:00.000Z",
    readerState: "unverified",
    ...p,
  };
}

describe("阶段1.4 事件聚类", () => {
  test("L1 同真实URL跨频道只保留国家频道一条，alsoIn记global", () => {
    const a = item({ title: "Serbia explosion death toll rises", source: "BBC", canonicalUrl: "https://www.bbc.co.uk/news/articles/x1?utm_source=rss" });
    const b = item({ title: "Serbia explosion death toll rises", source: "BBC", canonicalUrl: "https://bbc.co.uk/news/articles/x1" });
    const out = clusterChannels([
      { channelId: "global", items: [a] },
      { channelId: "gb", items: [b] },
    ]);
    expect(out[0].items.length).toBe(0);
    expect(out[1].items.length).toBe(1);
    expect(out[1].items[0].alsoIn).toEqual(["global"]);
  });

  test("L1 已验证全文优先于国家频道", () => {
    const a = item({ title: "同一篇报道标题足够长", source: "BBC", canonicalUrl: "https://bbc.co.uk/news/articles/x2", readerState: "verified-full" });
    const b = item({ title: "同一篇报道标题足够长", source: "BBC", canonicalUrl: "https://bbc.co.uk/news/articles/x2" });
    const out = clusterChannels([
      { channelId: "global", items: [a] },
      { channelId: "gb", items: [b] },
    ]);
    expect(out[0].items.length).toBe(1);
    expect(out[0].items[0].alsoIn).toEqual(["gb"]);
    expect(out[1].items.length).toBe(0);
  });

  test("L1 严格标题相同且同源（无真实URL）合并，不同源不合并", () => {
    const a = item({ title: "习近平会见欧洲理事会主席科斯塔", source: "央视网" });
    const b = item({ title: "习近平会见欧洲理事会主席科斯塔 - 央视网", source: "央视网" });
    const c = item({ title: "习近平会见欧洲理事会主席科斯塔", source: "新华网" });
    const out = clusterChannels([
      { channelId: "global", items: [a] },
      { channelId: "cn", items: [b, c] },
    ]);
    const total = out.reduce((n, x) => n + x.items.length, 0);
    expect(total).toBe(2); // 央视两条并一条，新华独立保留（L2标注）
  });

  test("L2 同事件不同媒体全部保留并标注依据与媒体名单", () => {
    const a = item({
      title: "Canada clinches India trade deal with farm tariff concessions, investment pledge",
      source: "CNBC", canonicalUrl: "https://cnbc.com/1",
    });
    const b = item({
      title: "Canada, India clinch trade deal with farm tariff concessions, investment pledges",
      source: "Reuters", canonicalUrl: "https://reuters.com/2",
    });
    const out = clusterChannels([
      { channelId: "in", items: [a] },
      { channelId: "ca", items: [b] },
    ]);
    const all = out.flatMap((x) => x.items);
    expect(all.length).toBe(2);
    expect(all[0].eventId).toBeTruthy();
    expect(all[0].eventId).toBe(all[1].eventId);
    expect(all[0].eventSize).toBe(2);
    expect(all[0].eventSources).toEqual(expect.arrayContaining(["CNBC", "Reuters"]));
    expect(all[0].eventBasis).toContain("相似度");
  });

  test("L3 不确定不聚类：相似度不足/跨语言/超48h/同源/无时间", () => {
    const base = item({ title: "Trump meets leaders at golf resort summit", source: "A" });
    expect(eventEdge(base, item({ title: "Trump golf course wins award for design", source: "B" }))).toBeNull();
    expect(eventEdge(base, item({ title: "特朗普在高尔夫度假村会见各国领导人", source: "B" }))).toBeNull();
    expect(eventEdge(base, item({
      title: "Trump meets leaders at golf resort summit talks", source: "B",
      publishedAt: "2026-12-11T00:00:00.000Z",
    }))).toBeNull();
    expect(eventEdge(base, item({ title: "Trump meets leaders at golf resort summit talks", source: "A" }))).toBeNull();
    expect(eventEdge(base, item({
      title: "Trump meets leaders at golf resort summit talks", source: "B", publishedAt: null,
    }))).toBeNull();
  });

  test("五态不被聚类改动，rank频道内重排连续", () => {
    const a = item({ rank: 5, title: "第一条新闻标题内容", source: "BBC", canonicalUrl: "https://bbc.co.uk/1", readerState: "verified-full" });
    const b = item({ rank: 9, title: "第二条完全不同的新闻", source: "CNN", canonicalUrl: "https://cnn.com/2", readerState: "verified-failed" });
    const out = clusterChannels([{ channelId: "gb", items: [a, b] }]);
    expect(out[0].items.map((i) => i.rank)).toEqual([1, 2]);
    expect(out[0].items.map((i) => i.readerState)).toEqual(["verified-full", "verified-failed"]);
  });
});
