import { beforeAll, describe, expect, test } from "bun:test";
import { CHANNELS } from "./channels";
import {
  computeNewUrls,
  isNewMarkedChannel,
  matchDirectLink,
  mergeSupplements,
  fetchChannelPool,
  deriveChannelSource,
  normalizeTitleForMatch,
  refreshNews,
  candidateSnapshot,
  shouldEntryRefresh,

  shouldKeepOldSnapshot,
  retainRecentLinks,
  recoveryPlan,
  ENTRY_REFRESH_MIN_INTERVAL_MS,
} from "./news";
import { runMigrations, sqliteDb } from "./db";
import { recordVerdict, updateVerdictSummary, overlayVerdicts } from "./articleVerdicts";
import type { DirectCandidate } from "./directSources";
import type { NewsItem } from "./schema";

// 单元测试用隔离库（DATABASE_PATH 环境变量指定）：先跑迁移建表，
// 否则 refreshNews 写快照/剪枝时会报 no such table。
beforeAll(() => {
  runMigrations();
});

function item(url: string, title = "t"): NewsItem {
  return { rank: 1, title, url, source: "s", publishedAt: new Date().toISOString() };
}

const OLD = [item("https://a.example.com/1", "旧一"), item("https://a.example.com/2", "旧二")];

test("增量列表跟随失败、补录摘要、恢复全文及自然过期", async () => {
  const url = "https://example.org/reader-sync";
  const entry = { ...item(url), originalUrl: url };
  const row = async () => (await overlayVerdicts([entry]))[0];
  try {
    await recordVerdict([url], { verdict: "ok" });
    const initial = await candidateSnapshot();
    expect((await row()).readerState).toBe("verified-full");
    await recordVerdict([url], { verdict: "failed", category: "blocked", httpStatus: 403 });
    const failed = await candidateSnapshot(initial.version);
    expect(failed.unchanged).toBe(false);
    const bad = await row();
    expect(bad.readerState).toBe("verified-failed");
    await updateVerdictSummary([url], "rss-description");
    const summary = await candidateSnapshot(failed.version);
    expect(summary.unchanged).toBe(false);
    expect((await row()).readerState).toBe("summary-only");
    expect((await candidateSnapshot(summary.version)).unchanged).toBe(true);
    await recordVerdict([url], { verdict: "ok" });
    const recovered = await candidateSnapshot(summary.version);
    expect(recovered.unchanged).toBe(false);
    const [good] = await overlayVerdicts([bad]);
    expect(good.readerState).toBe("verified-full");
    expect(good.articleHttpStatus).toBeUndefined();
    expect(good.articleFailureLabel).toBeUndefined();
    sqliteDb.run("UPDATE article_verdicts SET expires_at=0 WHERE url_key=?", [url]);
    expect((await candidateSnapshot(recovered.version)).unchanged).toBe(false);
    const [expired] = await overlayVerdicts([good]);
    expect(expired.readerState).toBe("unverified");
    expect(expired.articleVerdict).toBeUndefined();
  } finally {
    sqliteDb.run("DELETE FROM article_verdicts WHERE url_key=?", [url]);
  }
});
const CURRENT = [
  item("https://a.example.com/1", "旧一"),
  item("https://a.example.com/2", "旧二"),
  item("https://a.example.com/3", "新三"),
];

describe("computeNewUrls（NEW 计算）", () => {
  test("首次拉取（无旧快照）不标 NEW", () => {
    expect(computeNewUrls([], [], CURRENT, false)).toEqual([]);
  });
  test("新出现的链接标 NEW，按当前顺序排", () => {
    expect(computeNewUrls([], OLD, CURRENT, true)).toEqual([
      "https://a.example.com/3",
    ]);
  });
  test("粘住未读：上次未读且仍在 Top 10 里的继续保留", () => {
    expect(
      computeNewUrls(["https://a.example.com/2"], OLD, CURRENT, true),
    ).toEqual(["https://a.example.com/2", "https://a.example.com/3"]);
  });
  test("已掉出 Top 10 的未读不再保留", () => {
    const gone = [item("https://a.example.com/1", "旧一")];
    expect(
      computeNewUrls(["https://a.example.com/2"], OLD, gone, true),
    ).toEqual([]);
  });
  test("读后（prevUnread 为空）且无新内容时 NEW 为空", () => {
    expect(computeNewUrls([], OLD, OLD, true)).toEqual([]);
  });
  test("归一化后相同的链接不重复标 NEW（追踪参数不同算同一篇）", () => {
    const dup = [
      item("https://a.example.com/1", "旧一"),
      item("https://a.example.com/3?utm_source=x", "新三"),
      item("https://a.example.com/3?fbclid=y", "新三"),
    ];
    expect(computeNewUrls([], OLD, dup, true)).toEqual([
      "https://a.example.com/3",
    ]);
  });
});

describe("NEW 只给全球新闻（2026-12-10）", () => {
  test("只有 global 频道标 NEW，其他国家频道不标", () => {
    expect(isNewMarkedChannel("global")).toBe(true);
    expect(isNewMarkedChannel("cn")).toBe(false);
    expect(isNewMarkedChannel("us")).toBe(false);
    expect(isNewMarkedChannel("jp")).toBe(false);
  });
});

describe("标题匹配补原文链接（2026-12-10）", () => {
  function googleItem(
    title: string,
    source = "央视网",
    url = "https://news.google.com/rss/articles/CBMiTest1",
  ): NewsItem {
    return {
      rank: 1,
      title,
      url,
      source,
      publishedAt: "2026-12-10T12:00:00.000Z",
      id: url,
      urlStatus: "google-news-unresolvable",
      readable: false,
      readerStatus: "google-news-unresolvable",
      articleReadable: false,
    };
  }
  function candidate(
    title: string,
    url: string,
    source = "央视网",
    label = "cctv-jsonp/china",
  ): DirectCandidate {
    return {
      sourceLabel: label,
      item: {
        rank: 0,
        title,
        url,
        source,
        publishedAt: "2026-12-10T12:00:00.000Z",
        id: url,
        originalUrl: url,
        canonicalUrl: url,
        urlSource: "cctv-jsonp",
        urlStatus: "direct",
        readable: true,
        readerStatus: "readable",
        articleReadable: true,
      },
    };
  }

  test("归一化：标点/空白/全半角/末尾来源后缀不同算相同，空标题为空", () => {
    expect(
      normalizeTitleForMatch("坚定信心、攻坚克难 推动经济持续向新向优向好发展"),
    ).toBe(
      normalizeTitleForMatch("坚定信心攻坚克难推动经济持续向新向优向好发展"),
    );
    expect(normalizeTitleForMatch("ＡＢＣ标题 - 央视网")).toBe("abc标题");
    expect(normalizeTitleForMatch("新闻8点见丨中国加入世贸组织25周年")).toBe(
      normalizeTitleForMatch("新闻8点见中国加入世贸组织25周年"),
    );
    expect(normalizeTitleForMatch("   ")).toBe("");
  });

  test("两路聚合均失败时仍独立接收可核对的媒体链接",async()=>{
    const ch=CHANNELS.find(c=>c.id==="us")!;
    let calls=0;
    const deps={
      fetchPrimary:async()=>{throw Error("primary offline")},
      fetchBackup:async()=>{throw Error("backup offline")},
      fetchDirect:async()=>{calls++;return [
        candidate("Independent report","https://www.pbs.org/newshour/test","PBS NewsHour","pbs"),
        candidate("False attribution","https://other.example.org/news","PBS NewsHour","pbs"),
      ]},
    };
    const pool=await fetchChannelPool(ch,Date.now()+5000,deps);
    expect(pool.items.map(i=>i.title)).toEqual(["Independent report"]);
    expect(deriveChannelSource(pool.items)).toBe("publisher");
    expect(calls).toBe(1);
    await expect(fetchChannelPool(ch,Date.now()-1,deps)).rejects.toThrow();
    expect(calls).toBe(1);
    await expect(fetchChannelPool(ch,Date.now()+5000,{...deps,fetchDirect:async()=>[]})).rejects.toThrow("backup offline");
  });

  test("新接单源频道保留聚合头条，直供失败也不丢主源",async()=>{
    const ch = CHANNELS.find(c=>c.id==="ca")!;
    const primary = Array.from({length:10},(_,i)=>googleItem("News "+i,"CBC","https://news.google.com/rss/articles/"+i));
    const direct = Array.from({length:10},(_,i)=>candidate("Report "+i,"https://globalnews.ca/news/"+i+"/report/","Global News","global-news-ca-rss"));
    const deps = {fetchPrimary:async()=>primary,fetchDirect:async()=>direct};
    const pool = await fetchChannelPool(ch,Date.now()+5000,deps);
    expect(pool.items.slice(0,10).map(i=>i.url)).toEqual(primary.map(i=>i.url));
    expect(pool.items.length).toBe(10); // 2026-12-19 各国频道封顶10
    const fallback = await fetchChannelPool(ch,Date.now()+5000,{...deps,fetchDirect:async()=>{throw Error("offline")}});
    expect(fallback.items.map(i=>i.url)).toEqual(primary.map(i=>i.url));
  });

  test("Nigeria replaces failed channel source with existing Premium Times without extra feed requests",async()=>{
    const ch=CHANNELS.find(c=>c.id==="ng")!;
    const blocked={...googleItem("Blocked news","Channels Television"),canonicalUrl:"https://www.channelstv.com/news/blocked"};
    const base=[blocked,...Array.from({length:9},(_,i)=>googleItem("Discovery news "+i,"Other Media","https://news.google.com/rss/articles/ng-"+i))];
    const direct=Array.from({length:9},(_,i)=>candidate("Nigeria local report "+i,"https://www.premiumtimesng.com/news/fixture-"+i,"Premium Times Nigeria","premium-times-rss"));
    let calls=0;
    const pool=await fetchChannelPool(ch,Date.now()+5000,{fetchPrimary:async()=>base,fetchDirect:async()=>{calls++;return direct}});
    expect(calls).toBe(1);
    expect(pool.items).toHaveLength(10);
    expect(pool.items.some(i=>i.source==="Channels Television")).toBe(false);
    expect(pool.items.filter(i=>i.source==="Premium Times Nigeria")).toHaveLength(5);
    const fallback=retainRecentLinks([], [blocked,...base.slice(1)],Date.now(),Date.now(),10,"ng");
    expect(fallback.some(i=>i.source==="Channels Television")).toBe(false);
  });
  test("Mongolia fills direct slots from MNB rather than link-only iKon if enough supply exists",async()=>{
    const ch=CHANNELS.find(c=>c.id==="mn")!;
    const base=Array.from({length:10},(_,i)=>googleItem("Mongolia discovery "+i,"Other Media","https://news.google.com/rss/articles/mn-"+i));
    const direct=[...Array.from({length:9},(_,i)=>candidate("Local MNB report "+i,"https://www.mnb.mn/article/fixture-"+i,"МҮОНРТ","mnb-rss")),
      ...Array.from({length:9},(_,i)=>candidate("Original link "+i,"https://ikon.mn/n/fixture-"+i,"iKon.mn","ikon-mn-rss"))];
    let calls=0;
    const pool=await fetchChannelPool(ch,Date.now()+5000,{fetchPrimary:async()=>base,fetchDirect:async()=>{calls++;return direct}});
    expect(calls).toBe(1);
    expect(pool.items.filter(i=>i.source==="МҮОНРТ")).toHaveLength(5);
    expect(pool.items.some(i=>i.source==="iKon.mn")).toBe(false);
  });

  test("相同标题不能把其他媒体的链接挂到聚合标题下",()=>{
    const title="Same story reported by two separate publishers";
    const row={...googleItem(title,"BBC"),claimedPublisherUrl:"https://www.bbc.com"};
    const other=candidate(title,"https://www.theguardian.com/story","The Guardian","guardian");
    const good=candidate(title,"https://www.bbc.com/story","BBC","bbc");
    expect(matchDirectLink(row,[other])).toBeNull();
    expect(matchDirectLink(row,[other,good])?.candidate.url).toBe(good.item.url);
    expect(matchDirectLink(row,[{...other,item:{...other.item,source:"BBC"}}])).toBeNull();
    const separate=mergeSupplements([row],[other]);
    expect(separate[1].source).toBe("The Guardian");
    expect(separate[0].urlStatus).toBe("google-news-unresolvable");
  });

  test("直连优先轮换来源，保留第五名后匹配的真实链接，陈旧来源排后",()=>{
    const rows=Array.from({length:6},(_,j)=>googleItem("Discovery "+j,"BBC"));
    const pool=["a","b","c","d"].flatMap(label=>Array.from({length:8},(_,j)=>({
      ...candidate(label==="a"&&j===0?"Discovery 5":"News "+label+" "+j,
        "https://www.bbc.com/"+label+"/"+j,"BBC",label),staleFeed:label==="d",
    })));
    const out=mergeSupplements(rows,pool,{directFirst:true});
    expect(out.slice(5,8).map(i=>i.url)).toEqual(["https://www.bbc.com/a/0","https://www.bbc.com/b/0","https://www.bbc.com/c/0"]);
    expect(out.some(i=>i.url.includes("/d/"))).toBe(false);
    expect(out).toHaveLength(17);
  });

  test("标题完全相同补链成功：只填原文链接，其余字段不动", () => {
    const g = googleItem("坚定信心、攻坚克难 推动经济持续向新向优向好发展");
    const c = candidate(
      "坚定信心、攻坚克难 推动经济持续向新向优向好发展",
      "https://news.cctv.com/2026/12/10/ARTIJ5YrOSjVOmLOMdXqe63a261210.shtml",
    );
    const [out] = mergeSupplements([g], [c]);
    expect(out.readable).toBe(true);
    expect(out.readerStatus).toBe("readable");
    expect(out.articleReadable).toBe(true);
    expect(out.urlStatus).toBe("title-matched");
    expect(out.urlResolveStatus).toBeUndefined();
    expect(out.sourceDomain).toBe("news.cctv.com");
    expect(out.originalUrl).toBe(c.item.url);
    expect(out.canonicalUrl).toBe(c.item.url);
    expect(out.rank).toBe(1);
    expect(out.title).toBe(g.title);
    expect(out.source).toBe(g.source);
    expect(out.publishedAt).toBe(g.publishedAt);
    expect(out.url).toBe(g.url);
    expect(out.id).toBe(g.id);
  });

  test("标点不同但归一化后相同补链成功", () => {
    const g = googleItem("川渝构筑“十五五”生态环境协同共治框架体系","中国新闻网");
    const c = candidate(
      "川渝构筑十五五生态环境协同共治框架体系",
      "https://www.chinanews.com.cn/gn/2026/12-10/10746437.shtml",
      "中国新闻网",
      "chinanews-rss/china",
    );
    expect(matchDirectLink(g, [c])?.kind).toBe("exact");
    expect(mergeSupplements([g], [c])[0].readable).toBe(true);
  });

  test("标题不同不补链", () => {
    const g = googleItem("普京：俄罗斯将加强在加里宁格勒的军事部署", "新华网");
    const c = candidate(
      "普京高度评价对华合作",
      "https://www.xinhuanet.com/20261210/04ffa18ca1614867a9ce785cf5793911/c.html",
      "新华网",
      "xinhua-home",
    );
    expect(matchDirectLink(g, [c])).toBeNull();
    const out = mergeSupplements([g], [c]);
    expect(out[0].readable).toBe(false);
    expect(out[0].urlStatus).toBe("google-news-unresolvable");
  });

  test("已匹配的补充不再单独追加，没匹配上的照旧追加", () => {
    const g1 = googleItem("标题甲一二三四五六七八九十");
    const g2 = googleItem("标题乙一二三四五六七八九十", "新华网");
    const matched = candidate(
      "标题甲一二三四五六七八九十",
      "https://news.cctv.com/2026/12/10/ARTIaaaa.shtml",
    );
    const extra = candidate(
      "另一篇没有匹配的文章标题内容",
      "https://www.xinhuanet.com/20261210/04ffa18ca1614867a9ce785cf5793911/c.html",
      "新华网",
      "xinhua-home",
    );
    const out = mergeSupplements([g1, g2], [matched, extra]);
    expect(out).toHaveLength(3);
    expect(out[0].urlStatus).toBe("title-matched");
    expect(out[1].urlStatus).toBe("google-news-unresolvable");
    expect(out[2].title).toBe("另一篇没有匹配的文章标题内容");
    expect(out[2].rank).toBe(3);
    expect(out[2].urlStatus).toBe("direct");
    expect(out.filter((i) => i.url === matched.item.url)).toHaveLength(0);
  });

  test("非 Google 条目不动：直连条目和 GDELT 条目即使标题相同也不补链", () => {
    const direct: NewsItem = {
      rank: 1,
      title: "标题甲一二三四五六七八九十",
      url: "https://www.bbc.co.uk/news/articles/abc",
      source: "BBC",
      publishedAt: "2026-12-10T12:00:00.000Z",
      urlSource: "bbc-rss",
      urlStatus: "direct",
      readable: true,
      readerStatus: "readable",
      articleReadable: true,
    };
    const gdelt: NewsItem = {
      rank: 1,
      title: "标题甲一二三四五六七八九十",
      url: "https://example.com/a",
      source: "example.com",
      publishedAt: "2026-12-10T12:00:00.000Z",
      originalUrl: "https://example.com/a",
      urlSource: "gdelt",
      urlStatus: "direct",
      readable: false,
      readerStatus: "unknown",
      articleReadable: false,
    };
    const c = candidate(
      "标题甲一二三四五六七八九十",
      "https://news.cctv.com/2026/12/10/ARTIaaaa.shtml",
    );
    expect(matchDirectLink(direct, [c])).toBeNull();
    expect(matchDirectLink(gdelt, [c])).toBeNull();
    const out = mergeSupplements([direct, gdelt], [c]);
    expect(out[0].urlStatus).toBe("direct");
    expect(out[1].urlStatus).toBe("direct");
    expect(out[1].readable).toBe(false);
  });

  test("前缀档：同源且较短方≥20 字才补，不同源/太短/歧义都不补", () => {
    const g = googleItem(
      "Eritrean nationals blocked from visiting UK",
      "BBC",
    );
    const longer = candidate(
      "Eritrean nationals blocked from visiting UK after row over migrant returns",
      "https://www.bbc.co.uk/news/articles/cw772ynrdl03o",
      "BBC",
      "bbc-rss/top",
    );
    expect(matchDirectLink(g, [longer])?.kind).toBe("prefix");
    expect(mergeSupplements([g], [longer])[0].urlStatus).toBe("title-matched");
    // 不同源不补
    const otherSource = candidate(
      "Eritrean nationals blocked from visiting UK after row over migrant returns",
      "https://www.bbc.co.uk/news/articles/cw772ynrdl03o",
      "Reuters",
      "bbc-rss/top",
    );
    expect(matchDirectLink(g, [otherSource])).toBeNull();
    // 太短不补
    const short = googleItem("普京：俄罗斯将加强", "新华网");
    const shortLonger = candidate(
      "普京：俄罗斯将加强在加里宁格勒的军事部署",
      "https://www.xinhuanet.com/20261210/aaaa/c.html",
      "新华网",
      "xinhua-home",
    );
    expect(matchDirectLink(short, [shortLonger])).toBeNull();
    // 歧义不补
    const alt = candidate(
      "Eritrean nationals blocked from visiting UK after court ruling today",
      "https://www.bbc.co.uk/news/articles/other123",
      "BBC",
      "bbc-rss/world",
    );
    expect(matchDirectLink(g, [longer, alt])).toBeNull();
  });

  test("追加封顶：每源 5 条、频道总共 22 条", () => {
    const items = Array.from({ length: 10 }, (_, i) =>
      googleItem(`谷歌标题第${i}号一二三四五六七八九`, "新华网", `https://news.google.com/rss/articles/CBMiTest${i}`),
    );
    const cands = Array.from({ length: 8 }, (_, i) =>
      candidate(
        `补充标题第${i}号一二三四五六七八九`,
        `https://www.xinhuanet.com/20261210/0000000000000000000000000000000${i}/c.html`,
        "新华网",
        "xinhua-home",
      ),
    );
    const out = mergeSupplements(items, cands);
    expect(out).toHaveLength(15); // 10 + 5（同源封顶）
    expect(out[14].rank).toBe(15);
  });
});

describe("refreshNews 互斥锁（R-02）", () => {
  test(
    "并发两次刷新只跑一次，第二次复用同一结果（shared:true）",
    async () => {
      const real = globalThis.fetch, proxy = process.env.RSS_PROXY_URL;
      const fixture = `<rss version="2.0"><channel><title>Fixture</title><item>
        <title>Local regression sample for concurrent news refresh</title>
        <link>https://example.org/fixture</link><pubDate>${new Date().toUTCString()}</pubDate>
        </item></channel></rss>`;
      try {
        process.env.RSS_PROXY_URL = "";
        globalThis.fetch = (async () => new Response(fixture, {
          headers: { "content-type": "application/rss+xml" },
        })) as unknown as typeof fetch;
        const [a, b] = await Promise.all([refreshNews(), refreshNews()]);
        expect(a.updated).toHaveLength(CHANNELS.length);
        expect(a.version).toBe(b.version);
        expect(a.updated).toEqual(b.updated);
        expect(a.shared || b.shared).toBe(true);
        expect(a.shared && b.shared).toBe(false);
          const retry = await Promise.all(Array.from({length:20},()=>refreshNews(new Set(["ke"]))));
          expect(retry.filter(r=>!r.shared)).toHaveLength(1);
          expect(retry.every(r=>r.updated.join()==="ke" && !r.failed.length)).toBe(true);
      } finally {
        globalThis.fetch = real;
        if (proxy === undefined) delete process.env.RSS_PROXY_URL;
        else process.env.RSS_PROXY_URL = proxy;
      }
    },
    120_000,
  );
});

describe("首访刷新节流 shouldEntryRefresh（2026-12-17 取消周期自动刷新）", () => {
  const now = 1_800_000_000_000;
  const min = ENTRY_REFRESH_MIN_INTERVAL_MS;
  test("快照过期且无刷新在进行 → 触发", () => {
    expect(shouldEntryRefresh({ maxFetchedAt: now - min - 1, lastEntryStartedAt: 0, refreshing: false, now })).toBe(true);
    expect(shouldEntryRefresh({ maxFetchedAt: 0, lastEntryStartedAt: 0, refreshing: false, now })).toBe(true);
  });
  test("快照在节流间隔内 → 不重复抓取", () => {
    expect(shouldEntryRefresh({ maxFetchedAt: now - 60_000, lastEntryStartedAt: 0, refreshing: false, now })).toBe(false);
  });
  test("上次首访触发在间隔内（全失败 fetchedAt 不更新）→ 不重复触发", () => {
    expect(shouldEntryRefresh({ maxFetchedAt: 0, lastEntryStartedAt: now - 60_000, refreshing: false, now })).toBe(false);
  });
  test("已有刷新在进行 → 不另起（singleflight 兜底之外先挡）", () => {
    expect(shouldEntryRefresh({ maxFetchedAt: 0, lastEntryStartedAt: 0, refreshing: true, now })).toBe(false);
  });
});

describe("近空保护（2026-12-18 列表无数据事故）", () => {
  test("partial refresh retains distinct links without extending their original lease",()=>{
    const now=Date.now(), hour=3600000;
    const rows=Array.from({length:12},(_,i)=>({title:"Unique report "+i,rank:i+1,source:"BBC",
      url:"https://www.bbc.com/news/articles/test"+i,publishedAt:null}));
    const fresh=rows.slice(0,4);
    const first=retainRecentLinks(fresh,rows,now,now+hour);
    expect(first).toHaveLength(12);
    expect(first.slice(0,4)).toEqual(fresh);
    const second=retainRecentLinks(fresh,first,now+hour,now+48*hour);
    expect(second[4].lastSeenAt).toBe(new Date(now).toISOString());
    expect(retainRecentLinks(fresh,second,now+48*hour,now+72*hour)).toEqual(fresh);
    expect(retainRecentLinks(rows.slice(0,9),first,now,now+hour)).toHaveLength(9);
  });
  test("only failed channels are retried, with a bounded backoff",()=>{
    const failed=[{id:"ke"},{id:"ke"},{id:"unknown"}];
    expect([...recoveryPlan(failed,0)!.ids]).toEqual(["ke"]);
    expect([0,1,2].map(i=>recoveryPlan(failed,i)?.delayMs)).toEqual([120000,480000,1200000]);
    expect(recoveryPlan(failed,3)).toBeNull();
    expect(recoveryPlan([],1)).toBeNull();
  });
  test("刷新结果骤降 → 保留旧快照", () => {
    expect(shouldKeepOldSnapshot(22, 2)).toBe(true);
    expect(shouldKeepOldSnapshot(22, 15)).toBe(false);
    expect(shouldKeepOldSnapshot(5, 1)).toBe(false);
    expect(shouldKeepOldSnapshot(5, 0)).toBe(true);
  });
});

test("AU refresh and fallback share the conservative channel scope correction",async()=>{
  const ch=CHANNELS.find(c=>c.id==="au")!;
  const bad:NewsItem={rank:1,title:"Tommy Tuberville votes to sustain Donald Trump’s veto of Epstein files bill",source:"Alabama Reflector",
    url:"https://news.google.com/rss/articles/sample",publishedAt:"2026-12-10T12:00:00.000Z",canonicalUrl:"https://alabamareflector.com/us-senate",claimedPublisherUrl:"https://alabamareflector.com"};
  const good={...bad,title:"Australia expands Alabama university exchange",url:"https://news.google.com/rss/articles/good",canonicalUrl:"https://alabamareflector.com/exchange"};
  const other={...bad,title:"Live from Sydney: elections and regional cooperation",source:"BBC",url:"https://news.google.com/rss/articles/other",canonicalUrl:"https://www.bbc.com/news/example"};
  let invoked=0;
  const pool=await fetchChannelPool(ch,Date.now()+5000,{fetchPrimary:async()=>[bad,good,other],fetchDirect:async()=>{invoked++;return [];}});
  expect(pool.items.map(i=>i.title)).toEqual([good.title,other.title]);
  const now=Date.now();
  expect(retainRecentLinks([], [bad,good],now,now+1000,10,"au").map(i=>i.title)).toEqual([good.title]);
  expect(invoked).toBe(1);
});
