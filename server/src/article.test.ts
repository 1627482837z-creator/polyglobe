import { describe, expect, test} from "bun:test";
import { hasRestrictedArticleBody, cleanTextParagraphs, extractArticleRegex, extractStructuredBody, isCodeJunk} from "./article";

// 2026-12-11 乱码杂质回归：线上实测央视混播放器 JS、中新网混畅言
// 评论 JS、BBC 混图片说明样板。修法是正文出口统一过滤，见 article.ts。

const BODY =
"这是正文第一段，内容足够长用来通过段落长度过滤，讲述事件的来龙去脉和各方反应，记者在现场发回报道。";
const BODY2 =
"这是正文第二段，继续补充背景信息和后续安排，相关部门表示将进一步跟进处理，并及时公布最新进展情况。";

describe("正文杂质过滤（2026-12-11）", () => {
test("央视播放器 JS 段落被丢弃，正文保留", () => {
const playerJs =
'var isHttps = location.href.indexOf("https") > -1; var playerParas = {divId: "myFlash", w: "100%", h: "100%"}; window.player = createPlayer(playerParas);';
const out = cleanTextParagraphs([BODY, playerJs, BODY2]);
expect(out).toEqual([BODY, BODY2]);
});

test("中新网畅言评论 JS：发表评论处截断，其后全丢", () => {
const commentJs =
"发表评论 var _config = {categoryId: 'gj'}; window.changyan.api.config({appid: 'x'});";
const out = cleanTextParagraphs([BODY, BODY2, commentJs, "评论区后面的杂质段落内容足够长也不该出现在这里啊。"]);
expect(out).toEqual([BODY, BODY2]);
});

test("【编辑: 署名处截断，署名前正文保留", () => {
const out = cleanTextParagraphs([BODY, BODY2 + "\u3010\u7f16\u8f91:\u5f20\u4e09\u3011", "责任编辑后续的页脚杂质段落，长度足够也不该被收进正文里来。"]);
expect(out).toEqual([BODY, BODY2]);
});

test("BBC 图片说明/视频样板被丢弃", () => {
const out = cleanTextParagraphs([
"Image source, Reuters Image caption, A crowd gathered outside the building on Tuesday morning.",
"To play this video you need to enable JavaScript in your browser and consider upgrading.",
BODY,
BODY2,
]);
expect(out).toEqual([BODY, BODY2]);
});

test("CSS 规则段落被丢弃", () => {
const css = ".cf_tit h1 a:link{color:#212121;text-decoration:none}.cf_tit h1 a:hover{color:#c00}";
const out = cleanTextParagraphs([BODY, css, BODY2]);
expect(out).toEqual([BODY, BODY2]);
});

test("科技正文讨论代码不误杀（单特征）", () => {
const tech =
"工程师解释说，浏览器里的 window 对象是全局入口，这次故障正是因为旧代码直接改了它，导致页面在部分机型上白屏，修复版已经推送。";
expect(isCodeJunk(tech)).toBe(false);
expect(cleanTextParagraphs([tech, BODY])).toEqual([tech, BODY]);
});

test("extractArticleRegex：script 字符串正文保留、播放器段落不混入", () => {
const html = `<html><head><title>测试标题 - 央视网</title></head><body>
<script>var html = "<p>${BODY}${BODY}</p><p>${BODY2}${BODY2}</p>";</script>
<p>var isHttps = location.href; var playerParas = {divId: "myFlash"}; window.x = playerParas;</p>
</body></html>`;
const { paragraphs} = extractArticleRegex(html, "测试标题");
expect(paragraphs.join("")).toContain("正文第一段");
expect(paragraphs.join("")).not.toContain("playerParas");
});

test("Readability 路径同款清洗：实体解码 + 杂质过滤", () => {
const out = cleanTextParagraphs([
"&ldquo;引号段落&rdquo;内容足够长，这是用来验证实体解码在清洗出口生效的测试段落文本。",
"Image caption, Something happened somewhere in the world today according to officials.",
]);
expect(out).toHaveLength(1);
expect(out[0]).toContain("\u201c引号段落\u201d");
});
});

describe("订阅推荐/分享页脚样板过滤（2026-12-13 NBC）", () => {
const nbcJunk =
"Subscribers FOR SUBSCRIBERS 21-year-old volunteer hailed for saving countless lives during deadly mosque attack FOR SUBSCRIBERS Authorities investigating white nationalist note attributed to mosque shooter FOR SUBSCRIBERS Two runoffs in deep-red Louisiana districts cap off the 2026 elections";
const nbcFooter =
"Elections Congress See your feed › Share Add NBC News to Google Ben Kamisar Ben Kamisar is a national political reporter for NBC News";
const nbcBody =
"Miguez will replace Democratic Rep. Cleo Fields, who decided not to seek re-election after redistricting, while Firment will replace GOP Rep. Julia Letlow, who won her Senate bid in November.";

test("FOR SUBSCRIBERS 推荐列表与分享页脚被丢弃，正文保留", () => {
expect(cleanTextParagraphs([nbcJunk, nbcBody, nbcFooter])).toEqual([nbcBody]);
});

test("页脚标记嵌在正文段尾时截断，正文保留", () => {
expect(cleanTextParagraphs([nbcBody + " See your feed › Share"])).toEqual([nbcBody]);
});

test("正文偶然提一次 subscribers / Google 不误删", () => {
const normal =
"The streaming service said subscribers grew last quarter, and the company will add the channel to Google TV next month, executives told reporters on Tuesday.";
expect(cleanTextParagraphs([normal, BODY])).toEqual([normal, BODY]);
});
});

describe("结构化正文兜底（RIA 类 div/JSON-LD）", () => {
test("div.article__text 段落块可提取（无 <p>）", () => {
const html = `<html><body><div class="article__text">Это первый абзац новости, достаточно длинный для прохождения фильтра длины абзаца в извлечении.</div><div class="article__text">Это второй абзац с подробностями события и комментариями официальных лиц и очевидцев происшествия.</div></body></html>`;
const out = extractStructuredBody(html);
expect(out).toHaveLength(2);
expect(out[0]).toContain("первый абзац");
});
test("JSON-LD articleBody 可提取", () => {
const body = "First paragraph of the structured article body with enough detail about the event and reactions.\\nSecond paragraph continues with background information and what happens next according to officials.";
const html = `<html><head><script type="application/ld+json">${JSON.stringify({"@type":"NewsArticle",articleBody:body.replace(/\\n/g,"\n")})}</script></head><body></body></html>`;
const out = extractStructuredBody(html);
expect(out.join("")).toContain("First paragraph");
});
test("flat publisher JSON-LD body retains sentences beyond 2,000 chars", () => {
  const body = Array.from({length: 48}, (_, i) =>
    `Section ${i+1} reports the outcome in detail, including the comments from local officials and the next steps for the community.`
  ).join(" ");
  const html = `<script type="application/ld+json">${JSON.stringify({articleBody:body})}</script>`;
  const out = extractStructuredBody(html);
  expect(out.length).toBeGreaterThan(2);
  expect(out.every(p => p.length <= 2000)).toBe(true);
  expect(out.join(" ")).toBe(body);
});
test("explicit premium JSON-LD is never expanded by the long-body repair", () => {
  const body = Array.from({length: 48}, (_, i) =>
    `Section ${i+1} provides additional details about the event and reactions by local officials.`
  ).join(" ");
  const html = `<script type="application/ld+json">${JSON.stringify({isAccessibleForFree:false,articleBody:body})}</script>`;
  expect(extractStructuredBody(html)).toEqual([]);
});
test("only article-level explicit restriction with body is treated as paywall", () => {
  const html = (node: unknown) => `<script type="application/ld+json">${JSON.stringify(node)}</script>`;
  expect(hasRestrictedArticleBody(html({articleBody:"preview",isAccessibleForFree:false}))).toBe(true);
  expect(hasRestrictedArticleBody(html({"@graph":[{articleBody:"preview",isAccessibleForFree:"false"}]}))).toBe(true);
  expect(hasRestrictedArticleBody(html({articleBody:"preview",isAccessibleForFree:"False"}))).toBe(true);
  expect(hasRestrictedArticleBody(html({articleBody:"free",isAccessibleForFree:true}))).toBe(false);
  expect(hasRestrictedArticleBody(html({isAccessibleForFree:false,name:"optional subscription"}))).toBe(false);
});
test("oversized unsplittable structured blob is not promoted as an article", () => {
  const body = "unstructured ".repeat(250);
  const html = `<script type="application/ld+json">${JSON.stringify({articleBody:body})}</script>`;
  expect(extractStructuredBody(html)).toEqual([]);
});
test("无结构化正文返回空数组不编造", () => {
expect(extractStructuredBody("<html><body><p>短</p></body></html>")).toEqual([]);
});
});

import { ARTICLE_PARSER_VERSION, assessPollution, extractDomContainer } from "./article";
describe("阶段1 DOM预清理+容器评分（2026-12-13）", () => {
const P1 = "中新网正文第一段，讲述事件经过和各方反应，记者从现场发回详细报道，内容足够长通过过滤。";
const P2 = "正文第二段继续补充背景与后续安排，相关部门表示将跟进处理并及时公布进展，群众对此表示关注。";
test("中新网：正文后推荐列表/广告/侧栏不混入", () => {
const html = `<html><body><header><p>导航标题不应进入正文内容区域啊啊啊</p></header>
<div class="left_zw"><p>${P1}</p><h3>现场情况</h3><p>${P2}</p><blockquote>目击者说当时情况很紧急。</blockquote>
<div class="related-news"><p>完全无关的推荐新闻标题一二三四五六七八九十</p><p>另一条热门新闻标题也不该出现在这里啊</p></div>
<div class="advertisement"><p>广告推广文字买买买优惠大酬宾活动进行中</p></div></div>
<aside class="sidebar"><p>侧栏热门排行标题列表不该进入正文区域</p></aside>
<footer><p>页脚链接和版权信息不该进入正文区域啊</p></footer></body></html>`;
const out = extractDomContainer(html, "https://www.chinanews.com.cn/gn/2026/12-13/1.shtml", "测试");
expect(out.paragraphs.join("")).toContain("正文第一段");
expect(out.paragraphs.join("")).toContain("现场情况");
expect(out.paragraphs.join("")).toContain("目击者说");
expect(out.paragraphs.join("")).not.toContain("推荐新闻标题");
expect(out.paragraphs.join("")).not.toContain("广告推广");
expect(out.paragraphs.join("")).not.toContain("侧栏热门");
expect(assessPollution(out.paragraphs)).toBe(0);
});
test("保护小标题/列表/短段/链接文本", () => {
const html = `<html><body><article><p>${P1}</p><h2>关键细节</h2><ul><li>第一点说明</li><li>第二点说明</li></ul><p>短段。</p><p>正文含<a href="/x">正常链接文本</a>继续叙述事件后续发展和官方回应内容，长度足够。</p></article></body></html>`;
const out = extractDomContainer(html, "https://example.com/a", "");
expect(out.paragraphs).toContain("关键细节");
expect(out.paragraphs).toContain("第一点说明");
expect(out.paragraphs.join("")).toContain("正常链接文本");
});
test("无可信容器禁止整body：只有推荐区返回空", () => {
const html = `<html><body><div class="recommend"><p>${P1}</p><p>${P2}</p></div></body></html>`;
expect(extractDomContainer(html, "https://example.com/a", "").paragraphs).toEqual([]);
expect(() => extractArticleRegex(`<html><head><title>t</title></head><body><p>${P1}</p><p>${P2}</p></body></html>`, "t")).toThrow();
});
test("相关阅读标题后截断", () => {
expect(cleanTextParagraphs([P1, P2, "相关阅读", "无关标题段落内容足够长也不该被收进正文里面来啊"])).toEqual([P1, P2]);
});
test("央视新闻联播模板：隐藏 text_area 正文可提取", () => {
const html = `<html><body><div class="text_area" id="text_area" style="display:none"><p>${P1}</p><p>${P2}</p><p>第三段继续报道政策落实情况，各地结合实际推进工作，确保群众得到实实在在的好处和便利。</p></div></body></html>`;
const out = extractDomContainer(html, "https://news.cctv.com/2026/12/19/ARTItest.shtml", "测试");
expect(out.paragraphs.length).toBeGreaterThanOrEqual(3);
expect(out.paragraphs.join("")).toContain("正文第一段");
});
test("Kompas read__content / ReliefWeb rw-article__content 容器可提取", () => {
const k = extractDomContainer(`<html><body><div class="read__content"><p>${P1}</p><p>${P2}</p><p>Ketiga paragraf lanjutan laporan dari Jakarta mengenai perkembangan kasus tersebut hari ini.</p></div></body></html>`, "https://nasional.kompas.com/read/x", "t");
expect(k.paragraphs.length).toBeGreaterThanOrEqual(3);
const r = extractDomContainer(`<html><body><div class="rw-article__content"><p>${P1}</p><p>${P2}</p><p>Third paragraph of the humanitarian update describing displaced people and response efforts.</p></div></body></html>`, "https://reliefweb.int/report/x", "t");
expect(r.paragraphs.length).toBeGreaterThanOrEqual(3);
});
test("解析器版本已递增", () => { expect(ARTICLE_PARSER_VERSION).toBeGreaterThanOrEqual(2); });
});

test("BBC 链接卡在 article 内也不混入正文，保留链接卡之后的真正末段", () => {
  const bbc = "https://www.bbc.com/news/articles/cstory";
  const first = "Regional authorities have outlined the new emergency plan, including staffing arrangements for remote towns and additional funds to repair roads.";
  const inline = "The council referred readers to its public report when explaining what residents could expect over the next several months.";
  const final = "The council’s next meeting is due in February.";
  const related = "An astonishing moment: a different story about a new parliamentary vote";
  const html = `<html><body><article><div data-component="text-block"><p>${first}</p></div>
<div data-component="text-block"><p>${inline.replace("public report", '<a href="/news/articles/other-report">public report</a>')}</p></div>
<div data-component="links-block"><a href="/news/articles/crelated"><div><h3>${related}</h3></div></a></div>
<p>${final}</p></article></body></html>`;
  expect(extractDomContainer(html, bbc).paragraphs).toEqual([first, inline, final]);
  expect(extractDomContainer(html.replace('data-component="links-block"', ''), bbc).paragraphs)
    .toContain(related);
  const mixed = html.replace("</h3></div></a></div>", `</h3></div></a><p>${first} Officials will publish the documents shortly.</p></div>`);
  expect(extractDomContainer(mixed, bbc).paragraphs)
    .toContain(first + " Officials will publish the documents shortly.");
});

import { contentStatusForCategory, extractAlternateUrls, registeredAlternateUrls } from "./article";
describe("阶段2 AMP替代入口与状态映射", () => {
test("只取页面声明的同站 amphtml，不猜URL", () => {
const html = `<link rel="amphtml" href="https://www.example.com/a/amp"><link rel="alternate" media="handheld" href="/a/mobile"><link rel="amphtml" href="https://evil.com/a/amp">`;
expect(extractAlternateUrls(html, "https://www.example.com/a")).toEqual([
"https://www.example.com/a/amp", "https://www.example.com/a/mobile"]);
});
test("无声明返回空", () => {
expect(extractAlternateUrls("<html></html>", "https://example.com/a")).toEqual([]);
});
test("十状态映射", () => {
expect(contentStatusForCategory("timeout")).toBe("TIMEOUT");
expect(contentStatusForCategory("blocked")).toBe("BOT_BLOCKED");
expect(contentStatusForCategory("paywall")).toBe("PAYWALL");
expect(contentStatusForCategory("no-content")).toBe("EMPTY_BODY");
expect(contentStatusForCategory("network")).toBe("SOURCE_UNAVAILABLE");
});
});

import { shouldRetryFetch, retryBackoffMs, resolveArticleUrl, validateArticleUrl } from "./resolveUrl";
import { decodeChunked } from "./proxyFetch";

test("article transport rejects premature chunk endings and malformed lengths",()=>{
  expect(decodeChunked(Buffer.from("3;test=1\r\nabc\r\n0\r\n\r\n")).toString()).toBe("abc");
  for(const data of ["4\r\nabc","3\r\nabc\r\n","3\r\nabc\r\n0\r\n","3z\r\nabc\r\n0\r\n\r\n"])
    expect(()=>decodeChunked(Buffer.from(data))).toThrow();
  expect(decodeChunked(Buffer.from("6\r\nabc"),true).toString()).toBe("abc");
});

test("article redirects retain the final path, respect Retry-After and reject embedded credentials",async()=>{
  const original=globalThis.fetch;
  const url="http://paper.example.org/old";
  let calls=0;
  try {
    globalThis.fetch=(async (u:unknown)=>{
      calls++;
      return String(u)===url ? new Response(null,{status:301,headers:{location:"/new"}})
        :new Response("<html><title>Report</title></html>",{headers:{"content-type":"text/html"}});
    }) as typeof fetch;
    const result=await resolveArticleUrl(url);
    expect(result.status==="ok" && result.finalUrl).toBe("http://paper.example.org/new");
    expect(calls).toBe(2);
    expect(()=>validateArticleUrl("https://name:secret@paper.example.org/")).toThrow();
    globalThis.fetch=(async ()=>{calls++;return new Response(null,{status:408,headers:{"Retry-After":"30"}})}) as unknown as typeof fetch;
    const failed=await resolveArticleUrl(url);
    expect(failed.status==="failed" && failed.failureCode).toBe("timeout");
    expect(failed.status==="failed" && failed.retryAfterMs).toBe(30000);
    expect(calls).toBe(3);
  } finally {globalThis.fetch=original}
});
import { describe as d2, expect as e2, test as t2 } from "bun:test";
d2("阶段3 重试策略", () => {
t2("仅timeout/network/5xx且快速失败才重试，403/429永不", () => {
e2(shouldRetryFetch("network",1,1000)).toBe(true);
e2(shouldRetryFetch("server-error",1,1000)).toBe(true);
e2(shouldRetryFetch("timeout",1,15000)).toBe(false);
e2(shouldRetryFetch("blocked",1,100)).toBe(false);
e2(shouldRetryFetch("rate-limited",1,100)).toBe(false);
e2(shouldRetryFetch("network",2,100)).toBe(false);
e2(retryBackoffMs(1)).toBe(600);
});
});

describe("P0.1 公开替代入口登记表", () => {
  test("登记域名生成公开入口，未登记不猜", () => {
    expect(registeredAlternateUrls("https://www.standardmedia.co.ke/article/1/x"))
      .toEqual(["https://www.standardmedia.co.ke/article/1/x?output=1"]);
    expect(registeredAlternateUrls("https://www.theguardian.com/world/2026/dec/14/x"))
      .toEqual(["https://amp.theguardian.com/world/2026/dec/14/x"]);
    // La Jornada/Reuters 实测替代仍 403 或 robots 禁止，不登记不硬撞
    expect(registeredAlternateUrls("https://www.jornada.com.mx/noticia/2026/12/13/x")).toEqual([]);
    expect(registeredAlternateUrls("https://www.reuters.com/world/x")).toEqual([]);
    expect(registeredAlternateUrls("not-a-url")).toEqual([]);
  });
});

import { fetchArticle } from "./article";
import { db, runMigrations } from "./db";
import { feedBodies } from "./schema";
import { normalizeUrl } from "./rss";

// P0.1 关键路径（部署前补证据）：mock fetch + 隔离库，验证
// 404 后替代入口、未登记不尝试、标题不匹配拒绝、摘要标记与全文优先。
describe("P0.1 关键路径：替代入口与摘要降级", () => {
  runMigrations();
  const TITLE = "Kenya hospital patients flee after ward incident report";
  const FULL_HTML = `<html><head><title>${TITLE}</title></head><body><article>
<p>Four patients fled from the hospital ward on Monday morning, officials confirmed, prompting a search by police and hospital security staff across the surrounding neighbourhood.</p>
<p>The hospital management said an internal review had begun and that families of the patients had been notified, while county health officials promised a full statement later in the day.</p>
</article></body></html>`;
  const SUMMARY = "Officials confirmed four patients left the ward on Monday and a search is under way, with families notified and a review announced by hospital management.";

  function mockFetch(handler: (url: string) => Response) {
    const calls: string[] = [];
    const real = globalThis.fetch;
    process.env.RSS_PROXY_URL = ""; // 禁用代理探测，走直连 mock
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      return handler(url);
    }) as typeof fetch;
    return { calls, restore: () => { globalThis.fetch = real; } };
  }
  const html200 = (html: string) =>
    new Response(html, { status: 200, headers: { "content-type": "text/html" } });

  test("BBC 阅读入口不会让 JSON-LD 或正则候选重新引入有结构证据的推荐标题", async () => {
    const url = "https://www.bbc.co.uk/news/articles/ctailfixture";
    const title = "Council confirms the long-term emergency housing plan";
    const body = [
      "Regional authorities have outlined the new emergency housing plan, including staffing arrangements for remote towns and additional funds to repair roads after the floods.",
      "Residents said they welcomed the additional assistance and asked the council to publish more details on eligibility once the emergency shelter moves to another building.",
      "The next meeting is due in February.",
    ];
    const related = "More public housing developments and updates from three nearby councils";
    const ld = JSON.stringify({ articleBody: [...body, related].join("\n") });
    const html = `<html><head><title>${title}</title><script type="application/ld+json">${ld}</script></head>
      <body><article><p>${body[0]}</p><p>${body[1]}</p><p>${body[2]}</p>
      <div data-component="links-block"><a href="/news/articles/cother"><p>${related}</p></a></div></article></body></html>`;
    const m = mockFetch(() => html200(html));
    try {
      const result = await fetchArticle(url, { title, source: "BBC" }, { force: true });
      expect(m.calls).toEqual([url]);
      expect(result.contentStatus).toBe("SUCCESS_FULL");
      expect(result.paragraphs.join(" ")).toBe(body.join(" "));
    } finally { m.restore(); }
  });

  test("原文 404 后确实尝试已登记替代入口并取回全文", async () => {
    const url = "https://www.standardmedia.co.ke/article/2001/p01-ward";
    const m = mockFetch((u) =>
      u.includes("output=1") ? html200(FULL_HTML) : new Response("missing", { status: 404 }));
    try {
      const r = await fetchArticle(url, { title: TITLE, source: "The Standard" }, { force: true });
      expect(m.calls).toEqual([url, `${url}?output=1`]);
      expect(r.contentStatus).toBe("SUCCESS_FULL");
      expect(r.summaryOnly).toBeUndefined();
      expect(r.fetchAttempts).toContain("alternate:standardmedia.co.ke");
      expect(r.paragraphs.join(" ")).toContain("Four patients fled");
    } finally { m.restore(); }
  });

  test("未登记域名 403 绝不尝试任何替代模式", async () => {
    const url = "https://www.jornada.com.mx/noticia/2026/12/14/p01-test";
    const m = mockFetch(() => new Response("blocked", { status: 403 }));
    try {
      await expect(
        fetchArticle(url, { title: "Titulo de prueba jornada", source: "La Jornada" }, { force: true }),
      ).rejects.toThrow();
      expect(m.calls).toEqual([url]);
    } finally { m.restore(); }
  });

  test("替代入口标题不匹配时拒绝正文，不张冠李戴", async () => {
    const url = "https://www.standardmedia.co.ke/article/2002/p01-other";
    const wrong = FULL_HTML.replaceAll(TITLE, "Completely different story about football results");
    const m = mockFetch((u) =>
      u.includes("output=1") ? html200(wrong) : new Response("missing", { status: 404 }));
    try {
      await expect(
        fetchArticle(url, { title: TITLE, source: "The Standard" }, { force: true }),
      ).rejects.toThrow();
      expect(m.calls).toEqual([url, `${url}?output=1`]);
    } finally { m.restore(); }
  });

  test("RSS 只有摘要且全文 403 时标记 summary-only，不冒充全文", async () => {
    const url = "https://www.jornada.com.mx/noticia/2026/12/14/p01-summary";
    const title = "Canciller pide cooperacion contra reclutamiento de mexicanos";
    await db.insert(feedBodies).values({
      urlKey: normalizeUrl(url), title, source: "La Jornada",
      paragraphsJson: JSON.stringify([SUMMARY]), imagesJson: "[]",
      fetchedAt: Date.now(), summaryKind: "rss-description",
    }).onConflictDoUpdate({
      target: feedBodies.urlKey,
      set: { title, source: "La Jornada", paragraphsJson: JSON.stringify([SUMMARY]) },
    });
    const m = mockFetch(() => new Response("blocked", { status: 403 }));
    try {
      const r = await fetchArticle(url, { title, source: "La Jornada" }, { force: true });
      expect(r.contentStatus).toBe("SUCCESS_SUMMARY");
      expect(r.summaryOnly).toBe(true);
      expect(r.summaryKind).toBe("rss-description");
      expect(r.paragraphs).toEqual([SUMMARY]);
      expect(r.fullTextFailure).toBeTruthy();
    } finally { m.restore(); }
  });

  test("已有摘要时仍优先尝试真实全文，成功不降级摘要", async () => {
    const url = "https://www.standardmedia.co.ke/article/2003/p01-full-first";
    await db.insert(feedBodies).values({
      urlKey: normalizeUrl(url), title: TITLE, source: "The Standard",
      paragraphsJson: JSON.stringify([SUMMARY]), imagesJson: "[]",
      fetchedAt: Date.now(), summaryKind: "rss-description",
    }).onConflictDoUpdate({
      target: feedBodies.urlKey,
      set: { title: TITLE, source: "The Standard", paragraphsJson: JSON.stringify([SUMMARY]) },
    });
    const m = mockFetch(() => html200(FULL_HTML));
    try {
      const r = await fetchArticle(url, { title: TITLE, source: "The Standard" }, { force: true });
      expect(m.calls).toEqual([url]); // 先抓原文，未因摘要跳过
      expect(r.contentStatus).toBe("SUCCESS_FULL");
      expect(r.summaryOnly).toBeUndefined();
      expect(r.paragraphs.join(" ")).not.toContain(SUMMARY);
    } finally { m.restore(); }
  });
});

describe("ArticleError 对外状态码分类（2026-12-18 稳定性批）", () => {
  test("抓取失败不再一律 502，真上游问题保留 502", async () => {
    const { ArticleError, articleErrorStatus } = await import("./article");
    expect(new ArticleError(502, "x", "timeout").status).toBe(504);
    expect(new ArticleError(502, "x", "blocked").status).toBe(403);
    expect(new ArticleError(502, "x", "paywall").status).toBe(402);
    expect(new ArticleError(502, "x", "not-found").status).toBe(404);
    expect(new ArticleError(502, "x", "rate-limited").status).toBe(429);
    expect(new ArticleError(502, "x", "no-content").status).toBe(422);
    expect(new ArticleError(502, "x", "title-mismatch").status).toBe(422);
    expect(new ArticleError(502, "x", "server-error").status).toBe(502);
    expect(new ArticleError(502, "x", "network").status).toBe(502);
    expect(articleErrorStatus(409, "no-content")).toBe(409);
    expect(articleErrorStatus(422, "no-content")).toBe(422);
  });
});
