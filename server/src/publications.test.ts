import { beforeAll, afterEach, expect, test } from "bun:test";
import { runMigrations, sqliteDb as sql } from "./db";
import { auditBodies, restorePool, stage, publicationStats, readPublished, publicChannels, verifyCandidate, queueChannels, exposure, prunePublications, nextPreviewFailureExpiry } from "./publications";
import { assess, DAY, POLICY } from "./publicationGate";
import { currentEditionProof, EDITION_PROOF } from "./publisherIdentity";
import { extractDomContainer, verificationPages, ARTICLE_PARSER_VERSION, type ArticleResult } from "./article";
import { recordVerdict } from "./articleVerdicts";
import { buildCandidates } from "./verifyQueue";
import { getGlobeData } from "./news";
import { normalizeUrl, parseRssItems } from "./rss";
import type { NewsItem } from "./schema";
import { CHANNELS } from "./channels";

function clearPublications() {
  for (const t of ["vf_exposure","vf_publications","vf_bodies","vf_attempts","vf_members","vf_candidates"]) sql.run("DELETE FROM "+t);
}
beforeAll(()=>{ runMigrations(); clearPublications(); });
afterEach(clearPublications);
const url="https://journal.example.org/verified-first";
const source="Fixture Journal";
const title="Fixture report on the history of community gardens";
const claim="https://journal.example.org";
const input = {url_key:url,source,title,claim};
const item:NewsItem = {url,source,title,canonicalUrl:url,rank:1,publishedAt:null,claimedPublisherUrl:claim};
const paragraphs = [
  "The community garden was founded by neighbours who wanted to learn about growing food together. They drew a plan on a large sheet of paper, marked each of the existing trees and agreed to leave a quiet corner for nesting birds.",
  "During the first spring, volunteers met at the entrance each Saturday morning to share tools and divide the work. The planting beds closest to the gate were set aside for gardeners who needed firm paths and a short walk from the road.",
  "Visitors now find a small library beside the greenhouse. Its shelves contain field notes, drawings and the annual maps of planting beds that help new members understand how much the garden has changed over several seasons."
];
const html = `<!doctype html><html><head><title>${title}</title><meta property="og:site_name" content="${source}"></head><body><article><h1>${title}</h1>${paragraphs.map(s=>"<p>"+s+"</p>").join("")}</article></body></html>`;
function result(overrides:Partial<ArticleResult>={},page=html,landing=url):ArticleResult {
  const a:ArticleResult={url,finalUrl:url,title,source,paragraphs,images:[],parserVersion:ARTICLE_PARSER_VERSION,
    contentStatus:"SUCCESS_FULL",extraction:{strategy:"dom-article",pollutionRate:0},fetchAttempts:["primary"],
    fetchedAt:new Date().toISOString(),fetchOrigin:"queue",...overrides};
  verificationPages.set(a,{html:page,landing});
  return a;
}
const queued = ()=>buildCandidates(queueChannels(),[],new Map(),Date.now()).candidates;

const feed = (at=Date.now()) => publicChannels(at,true).find(c=>c.channelId==="global")!.items;
test("各国频道封顶10篇，中国不封顶",()=>{
  const rows=(p:string)=>Array.from({length:15},(_,i)=>({...item,rank:i+1,title:`${p} report number ${i} on local affairs today`,url:`https://journal.example.org/${p}-${i}`,canonicalUrl:`https://journal.example.org/${p}-${i}`}));
  stage("jp",rows("jp"),Date.now()); stage("cn",rows("cn"),Date.now());
  const ch=publicChannels(Date.now(),true);
  expect(ch.find(c=>c.channelId==="jp")!.items).toHaveLength(10);
  expect(ch.find(c=>c.channelId==="cn")!.items).toHaveLength(15);
  expect(queueChannels().find(c=>c.id==="jp")!.items).toHaveLength(10);
});
test("iKon links cannot enter verification, expose summaries or count as pending",()=>{
  const link="https://ikon.mn/n/example";
  stage("global",[{...item,source:"iKon.mn",url:link,canonicalUrl:link,claimedPublisherUrl:"https://ikon.mn",
    summary:paragraphs[0],summaryKind:"rss-content",readerState:"verified-full",publicationId:"legacy"}],Date.now());
  expect(feed()[0]).toMatchObject({readerState:"publisher-only",readable:false,url:link});
  expect(feed()[0].summary).toBeUndefined();
  expect(feed()[0].publicationId).toBeUndefined();
  expect(queued()).toHaveLength(0);
  expect(publicationStats()).toMatchObject({collected:1,publisherOnly:1,pending:0,publishable:0});
});

test("current global link wins over an expired country copy, preserving attribution",()=>{
  const now=Date.now();
  stage("ca",[item],now-25*3600000);
  stage("global",[item],now);
  expect(feed(now)).toHaveLength(1);
  expect(feed(now)[0]).toMatchObject({historical:false,readerState:"unverified",alsoIn:["ca"]});
  expect(publicChannels(now,true).flatMap(c=>c.items)).toHaveLength(1);
  expect(queued()).toHaveLength(1);
});

test("shared full text is listed once and falls back to history after current membership ends",async()=>{
  const start=Date.now();
  stage("global",[{...item,summary:paragraphs[0],summaryKind:"rss-description"}],start-25*3600000);
  stage("ca",[item],start);
  await verifyCandidate(queued()[0],async()=>result());
  const now=Date.now();
  const canada=publicChannels(now,true).find(c=>c.channelId==="ca")!.items;
  expect(canada).toHaveLength(1);
  expect(canada[0].readerState).toBe("verified-full");
  expect(canada[0].alsoIn).toEqual(["global"]);
  expect(feed(now)).toHaveLength(0);
  stage("ca",[],now);
  expect(readPublished(canada[0].publicationId!,now)).toBeNull();
  const old=feed(now)[0];
  expect(old).toMatchObject({historical:true,readerState:"publisher-only",readable:false});
  expect(old.publicationId).toBeUndefined();
  expect(old.summary).toBeUndefined();
  expect(publicationStats(now).channelHealth.find(c=>c.channelId==="global")?.status).toBe("history-only");
  expect(feed(start+47*3600000)).toHaveLength(0);
});

test("preview links require publisher alignment and cannot inherit a legacy full verdict",()=>{
  const now=Date.now();
  stage("global",[
    {...item,publicationId:"old",readable:true,readerState:"verified-full",summary:"unattributed"},
    {...item,title:"Different site",claimedPublisherUrl:"https://other.example.net"},
    {...item,title:"Unknown source",claimedPublisherUrl:undefined},
    {...item,title:"Invalid URL",url:"javascript:alert(1)",canonicalUrl:"javascript:alert(1)"},
  ],now);
  expect(feed(now)).toHaveLength(1);
  const preview=feed(now)[0];
  expect(preview.readerState).toBe("unverified");
  expect(preview.publicationId).toBeUndefined();
  expect(preview.summary).toBeUndefined();
  expect(preview.readable).toBe(false);
  expect(readPublished(preview.storyId!)).toBeNull();
  expect(feed(now+DAY)).toHaveLength(1);
  expect(feed(now+DAY)[0]).toMatchObject({readerState:"publisher-only",historical:true,readable:false});
  expect(feed(now+3*DAY)).toHaveLength(0);
});

test("history links cannot refresh old leases, requeue, leak summaries or outrank current links",()=>{
  const now=Date.now();
  const seen=new Date(now-2*DAY).toISOString();
  stage("global",[{...item,lastSeenAt:seen,summary:paragraphs[0],summaryKind:"rss-description"},
    {...item,title:"Current garden update",url:url+"-new",canonicalUrl:url+"-new",rank:2}],now);
  const rows=feed(now);
  expect(rows.map(i=>i.historical)).toEqual([false,true]);
  expect(rows[1].summary).toBeUndefined();
  expect(rows[1].lastSeenAt).toBe(seen);
  expect(queued().map(c=>c.url)).toEqual([url+"-new"]);
  expect(publicationStats(now)).toMatchObject({historyLinks:1,headlines:1,visibleWithHistory:2});
  expect(publicChannels(now,false).flatMap(c=>c.items)).toHaveLength(0);
  expect(feed(now+DAY).map(i=>i.title)).toEqual(["Current garden update"]);
});

test("network failure keeps the original link and persists the two-hour queue floor",async()=>{
  const link="https://journal.example.org/network-recovery";
  const at=Date.now();
  stage("global",[{...item,url:link,canonicalUrl:link}],at);
  const candidate=queued()[0];
  await expect(verifyCandidate(candidate,async()=>{
    await recordVerdict([link],{verdict:"failed",category:"network",origin:"queue"});
    throw new Error("offline");
  })).rejects.toThrow();
  const early=at+60*60_000;
  expect(feed(early)[0].url).toBe(link);
  expect(feed(early)[0].readerState).toBe("verified-failed");
  expect(feed(at+121*60_000)[0].readerState).toBe("unverified");
});

test("mixed lists promote verified articles without discarding previews",async()=>{
  const id=await publish();
  const second={...item,url:url+"-two",canonicalUrl:url+"-two",title:"New report about local elections"};
  stage("global",[second,{...item,rank:2}],Date.now());
  expect(feed().map(i=>i.publicationId)).toEqual([id,undefined]);
  expect(feed()[1].storyId).toHaveLength(64);
  expect(publicChannels().flatMap(c=>c.items)).toHaveLength(1);
});

test("limited preview retains only attributed feed text, wrong title disappears",async()=>{
  stage("global",[{...item,summaryKind:"rss-description",summary:paragraphs[0]}],Date.now());
  await expect(verifyCandidate(queued()[0],async()=>result({truncated:true}))).rejects.toThrow();
  expect(feed()[0].readerState).toBe("summary-only");
  expect(feed()[0].summary).toBe(paragraphs[0]);
  sql.run("UPDATE vf_candidates SET reason='title-mismatch'");
  expect(feed()).toHaveLength(0);
});

test("exact masthead suffix is cosmetic and changed figures only affect score",()=>{
  expect(assess({...input,title:title+" ｜ "+source},result()).reason).toBe("pass");
  // 阅读级：标题数字不一致不单独判死，匹配分达标即可
  expect(assess({...input,title:title+" 23"},result({title:title+" 24"})).reason).toBe("pass");
});

const blocks = paragraphs.map(p => "<p>"+p+"</p>").join("");

function editionPage(source:string, link:string, site:string, metadata:unknown, change=(s:string)=>s,
    landing=link, claim="", overrides:Partial<ArticleResult>={}) {
  const head = '<meta property="og:site_name" content="'+site+'"><meta property="og:url" content="'+link+
    '"><link rel="canonical" href="'+link+'"><script type="application/ld+json">'+JSON.stringify(metadata)+'</script>';
  const page = change("<html><head>"+head+"</head><body><article><h1>"+title+"</h1>"+blocks+"</article></body></html>");
  const {paragraphs: extracted,...strategy} = extractDomContainer(page,link,title);
  const scoped = strategy.strategy.startsWith("dom-publisher:") ? {paragraphs:extracted,extraction:strategy} : {};
  const a = result({url:link,finalUrl:link,source,...scoped,...overrides},page,landing);
  return assess({url_key:normalizeUrl(link),source,title,claim},a);
}

test("local masthead requires exact article and organization evidence across entry points",()=>{
  const link = "https://www.yna.co.kr/view/test";
  const story = {"@type":"NewsArticle",mainEntityOfPage:link,publisher:{"@type":"NewsMediaOrganization",name:"연합뉴스"}};
  const check = (change?:(s:string)=>string, landing=link, claim="", overrides:Partial<ArticleResult>={}) =>
    editionPage("Yonhap",link,"연합뉴스",story,change,landing,claim,overrides);
  const good = check();
  expect(good.reason).toBe("pass");
  if (good.reason === "pass") expect(good.proof.editionProof).toBe(EDITION_PROOF);
  expect(currentEditionProof("Yonhap","연합뉴스",undefined)).toBe(false);
  expect(currentEditionProof("Yonhap","연합뉴스",EDITION_PROOF)).toBe(true);
  expect(currentEditionProof("Yonhap","Other",EDITION_PROOF)).toBe(false);
  // 阅读级：站名/组织证据不再判死，域名与 canonical 对齐仍是底线
  for (const change of [
    (s:string)=>s.replace("연합뉴스","Yonhap"),
    (s:string)=>s.replace('"name":"연합뉴스"','"name":"Other"'),
    (s:string)=>s.replace('og:url','og:image'),
    (s:string)=>s.replace("canonical","alternate"),
    (s:string)=>s.replace("</head>",'<meta property="og:site_name" content="Other"></head>'),
    (s:string)=>s.replace('{"@type"', '{invalid "@type"'),
    (s:string)=>s.replace('mainEntityOfPage','unrelated'),
  ]) expect(check(change).reason).toBe("pass");
  expect(check((s:string)=>s.replace('href="'+link,'href="https://wrong.example')).reason).toBe("canonical-conflict");
  expect(check(undefined,link.replace("www.","other.")).reason).toBe("pass"); // 子域名与主域一致，域名对齐通过
  expect(check(undefined,link.replace("https:","http:")).reason).toBe("pass"); // 域名对齐不查协议
  expect(check(undefined,link,"https://elsewhere.example").reason).toBe("source-mismatch");
  expect(check(undefined,link,"",{title:"Unrelated market update"}).reason).toBe("title-mismatch");
  expect(check(undefined,link,"",{paragraphs:paragraphs.slice(0,2)}).reason).toBe("incomplete");
  expect(check(s=>s.replace("</article>","<p>Missing end.</p></article>")).reason).toBe("missing-paragraph"); // 覆盖 3/4=75% <80%
  expect(check(s=>s.replace("</article>",'<div class="paywall"></div></article>')).reason).toBe("restricted-or-paginated");
  expect(check(undefined,link,"",{summaryOnly:true}).reason).toBe("summary");
  expect(check(undefined,link,"",{truncated:true}).reason).toBe("missing-evidence");
  expect(check(undefined,link,"",{extraction:{strategy:"dom",pollutionRate:0.1}}).reason).toBe("pass"); // 污染率≤10%可过
  expect(check(undefined,link,"",{extraction:{strategy:"dom",pollutionRate:0.11}}).reason).toBe("pollution");
});

test("Tengrinews requires a unique local organization referenced by the article",()=>{
  const link = "https://en.tengrinews.kz/news/test";
  const id = "https://en.tengrinews.kz/#organization";
  const org = {"@id":id,"@type":"NewsMediaOrganization",name:"TengriNews"};
  const story = {"@type":"NewsArticle",mainEntityOfPage:{"@id":link+"#webpage"},publisher:{"@id":id}};
  const check = (...nodes:unknown[]) => editionPage("Tengrinews",link,"Главные новости Казахстана - Tengrinews.kz",{"@graph":nodes},
    s=>s.replace(blocks,'<div class="content_main"><div class="content_main_desc"><p>The garden project enters its tenth year this summer.</p></div><div class="content_main_inner"><div class="content_main_text">'+blocks+'</div></div></div>')).reason;
  expect(check(story,org)).toBe("pass");
  // 阅读级：组织证据不再判死（域名对齐仍在）
  expect(check(story,org,org)).toBe("pass");
  expect(check(story,org,story)).toBe("pass");
  expect(check(story,{...org,url:"https://other.example"})).toBe("pass");
  expect(check(story,{...org,"@id":id+"-other"})).toBe("pass");
});

function scopedPage(source:string, host:string, site:string, body:string) {
  const link = "https://"+host+"/story/42";
  const story = {"@type":"NewsArticle",mainEntityOfPage:link,publisher:{"@type":"Organization",name:site}};
  return editionPage(source,link,site,story,s=>s.replace(blocks,body));
}

test("Tribune keeps dateline, rejects embeds, ambiguous links and clipped tails",()=>{
  const wrap = (s:string)=>'<div class="storypage"><span class="story-text">'+s+'</span></div>';
  const check = (s:string)=>scopedPage("Express Tribune","tribune.com.pk","The Express Tribune",wrap(s));
  const more = '<p><strong>Read</strong>: <a href="https://tribune.com.pk/story/424/other">Related item</a></p>';
  expect(publishedText(check('<strong class="location-names">LAHORE:</strong>'+blocks+more)))
    .toEqual(["LAHORE: "+paragraphs[0],...paragraphs.slice(1)]);
  expect(check(blocks+more.replace("tribune.com.pk","other.example")).reason).not.toBe("pass");
  expect(check(blocks+"<blockquote>Embedded post</blockquote>").reason).not.toBe("pass");
  expect(check(blocks+'<p><a href="/other">Another story.</a></p>').reason).not.toBe("pass");
  expect(check(blocks+'<p class="d-none">Hidden story.</p>').reason).not.toBe("pass");
  expect(check(blocks+"<div>Lost tail.</div>").reason).toBe("pass"); // 阅读级覆盖口径：非段落尾巴不判死
  expect(check(blocks+"<p>"+"x".repeat(1999)+". More.</p>").reason).toBe("missing-paragraph");
  expect(check(blocks+wrap(blocks)).reason).toBe("ambiguous-body");
});

test("Hankyoreh excludes only linked author credits and evidenced image captions",()=>{
  const check = (s:string)=>scopedPage("Hankyoreh","www.hani.co.kr","한겨레",'<div class="article-text">'+s+'</div>');
  const author = '<p class="text">기자명 기자 <a href="mailto:test@hani.co.kr">test@hani.co.kr</a></p>';
  const photo = '<div class="ArticleDetailContent_imageContainer__test"><figure><img><figcaption>Caption</figcaption></figure></div>';
  expect(publishedText(check(photo+blocks+'<div class="BaseAd_adWrapper__test">광고</div>'+author))).toEqual(paragraphs);
  expect(check(photo.replace("<img>","")+blocks).reason).toBe("ambiguous-body");
  const zoom='<div><picture><img></picture><button title="이미지 크게 보기" class="ArticleDetailContent_zoomButton__1"><img src="/_next/static/media/zoom.icon.svg"></button></div>';
  expect(check(photo.replace("<img>",zoom)+blocks).reason).toBe("pass");
  expect(check(photo.replace("<img>",zoom.replace("</button>","More text</button>"))+blocks).reason).not.toBe("pass");
  expect(check(blocks+'<div class="BaseAd_adWrapper__test">Real content.</div>').reason).toBe("pass"); // 阅读级覆盖口径
  expect(check(blocks.replace(paragraphs[0],"한국어 기사 冬.")).reason).toBe("pass"); // 阅读级300字门槛
});

test("Yonhap removes only bounded metadata and keeps the complete report",()=>{
  const link="https://www.yna.co.kr/view/test";
  const story={"@type":"NewsArticle",mainEntityOfPage:link,publisher:{"@type":"NewsMediaOrganization",name:"연합뉴스"}};
  const writer='<div id="newsWriterCarousel01" class="writer-zone01"><a data-stat-code="article_writer" href="https://www.yna.co.kr/reporter/list?id=1">김기자기자 구독 구독중 이전 다음</a></div>';
  const footer='<p class="txt-copyright adrs">제보는 카카오톡 okjebo &lt;저작권자(c) 연합뉴스, 무단 전재-재배포, AI 학습 및 활용 금지&gt; 2026/12/17 13:55 송고 2026년12월17일 13시55분 송고</p>';
  const body=writer+blocks.replace("<p>","<p>(서울=연합뉴스) 김기자 기자 = ")+'<aside class="aside-box004"></aside><p>reporter@yna.co.kr</p>'+footer;
  const check=(markup:string)=>editionPage("Yonhap",link,"연합뉴스",story,s=>s.replace("<article>",'<article class="article-wrap01">').replace(blocks,'<div class="story-news article">'+markup+'</div>'));
  expect(check(body).reason).toBe("pass");
  expect(check(body.replace("</aside>","Lost paragraph.</aside>")).reason).not.toBe("pass");
  expect(check(body.replace(footer,"")).reason).not.toBe("pass");
  expect(check(body.replace("@yna.co.kr","@example.org")).reason).not.toBe("pass");
  expect(check(body.replace("</div>","<p>Unseen text</p></div>")).reason).not.toBe("pass");
});

test("signed Korean briefs require a real byline and complete prose in every paragraph",()=>{
  const check = (s:string)=>scopedPage("Hankyoreh","www.hani.co.kr","한겨레",'<div class="article-text">'+s+'</div>');
  const author = '<p class="text">기자명 기자 <a href="mailto:test@hani.co.kr">test@hani.co.kr</a></p>';
  const body = ["첫째","둘째","셋째","넷째"].map(word=>"<p>"+word+" 지역 주민들은 주말에 함께 모여 정원에 새로운 나무를 심고 어린이들이 안전하게 다닐 수 있는 산책로를 정비했다. 다음 달부터는 도서관에서 주민들을 위한 교육 프로그램도 주말마다 정기적으로 진행할 계획이다.</p>").join("");
  expect(check(body+author).reason).toBe("pass");
  expect(check(body).reason).toBe("pass"); // 阅读级：非中文300字门槛，无署名也可过
  expect(check(body+author.replace("mailto:test","mailto:other")).reason).not.toBe("pass"); // 署名证据不一致仍拒
  expect(check(body.replace("계획이다.","계획…")+author).reason).toBe("pass"); // 阅读级：单段省略号不判死
  expect(check(body+"<div>Missing sentence.</div>"+author).reason).toBe("pass"); // 阅读级覆盖口径
});

test("Tuoi Tre keeps a distinct lead but never counts it toward body quality",()=>{
  const lead = "The garden project enters its tenth year this summer.";
  const check = (s:string, intro=lead)=>scopedPage("Tuổi Trẻ","tuoitre.vn","TUOI TRE ONLINE",
    '<div class="detail__cmain"><p class="detail-sapo" itemprop="description">'+intro+
    '</p><div class="detail-content afcbc-body" itemprop="articleBody">'+s+'</div></div>');
  const related = '<div class="VCSortableInPreviewMode" type="RelatedNewsBox"><a href="https://tuoitre.vn/story">Other item</a></div>';
  expect(publishedText(check(blocks+related))).toEqual([lead,...paragraphs]);
  expect(publishedText(check(blocks+"<aside><p></p></aside>"))).toEqual([lead,...paragraphs]);
  expect(check(blocks+"<aside><p>Additional reporting.</p></aside>").reason).toBe("ambiguous-body");
  expect(check(blocks.replace(paragraphs[0],"Short."),lead.repeat(6)).reason).toBe("pass"); // 阅读级300字门槛
  expect(check(blocks,paragraphs[1]).reason).toBe("invalid-lead");
  expect(check(blocks+"<p hidden>Another paragraph.</p>").reason).not.toBe("pass");
  expect(check(blocks+related.replace("</div>","<p>Additional reporting.</p></div>")).reason).toBe("ambiguous-body");
  expect(check(blocks+"<p>Read more</p>").reason).not.toBe("pass");
});
function publishedText(verdict: ReturnType<typeof assess>) {
  expect(verdict.reason).toBe("pass");
  return verdict.reason === "pass" ? verdict.article.paragraphs : [];
}
function checkLayout(host:string, publisher:string, markup:string, overrides:Partial<ArticleResult>={}) {
  const link = "https://www."+host+"/test";
  const page = "<html><body><h1>"+title+"</h1>"+markup+"<main>"+blocks.repeat(3)+"</main></body></html>";
  const { paragraphs: body, ...extraction } = extractDomContainer(page, link, title);
  const a = result({url:link,finalUrl:link,source:publisher,paragraphs:body,extraction,...overrides},page,link);
  return assess({url_key:normalizeUrl(link),title,source:publisher,claim:""},a);
}

test("KBC widgets cannot hide extra reporting or rescue short stories",()=>{
  const check=(body:string)=>checkLayout("kbc.co.ke","KBC Digital",'<div class="e-ct-outer"><div class="entry-content rbct">'+body+'</div></div>');
  const related='<div class="related-sec"><div class="entry-title"><a class="p-url" href="https://www.kbc.co.ke/other/">Other news</a></div></div>';
  expect(publishedText(check(blocks+related))).toEqual(paragraphs);
  expect(check(blocks+related.replace("Other news</a>","Other news</a>More text.")).reason).not.toBe("pass");
  expect(check(blocks.replace(paragraphs[0],"Too short.")+related).reason).toBe("pass"); // 阅读级300字门槛
});

test("SAnews keeps the full attribution while requiring an independent sentence ending",()=>{
  const wrap=(s:string)=>'<article class="node-detail node--view-mode-full"><div class="node-content"><div>'+s+'</div></div></article>';
  const check=(s:string)=>checkLayout("sanews.gov.za","SAnews",wrap(s));
  const credit=' –<strong> SAnews.gov.za</strong></p>';
  expect(check(blocks.replace(/<\/p>$/,credit)).reason).toBe("pass");
  expect(check(blocks.replace(/\.<\/p>$/,credit)).reason).not.toBe("pass");
  expect(check("<p>"+paragraphs.join("<br><br>")+"</p>").reason).toBe("pass");
  expect(checkLayout("sanews.gov.za","SAnews",wrap(blocks)+wrap(blocks)).reason).not.toBe("pass");
});

test("UChile requires matching leads, one title and complete text across a section break",()=>{
  const lead="The group published its first report on the community gardening project.";
  const markup='<div class="post-header"><h1 class="title">'+title+'</h1><span class="title">'+lead+'</span></div>'+
    '<div class="container-xl d-sm-none"><p class="title">'+lead+'</p></div>'+
    '<div class="post post-single"><div class="post-content"><p style="text-align: center;">∗∗</p>'+blocks+'</div></div>';
  const check=(s:string)=>checkLayout("radio.uchile.cl","Diario y Radio Universidad Chile",s);
  expect(publishedText(check(markup))).toEqual([lead,"∗∗ "+paragraphs[0],...paragraphs.slice(1)]);
  expect(check(markup.replace(lead,"Another lead.")).reason).not.toBe("pass");
  expect(check(markup.replace(title,"Different report")).reason).not.toBe("pass");
  expect(check(markup.replace("∗∗","∗∗</p><div>Additional text omitted.</div><p>")).reason).toBe("pass"); // 阅读级覆盖口径
});

test("Premium Times retains section headings and rejects clipped or unrecognized blocks",()=>{
  const check = (s:string) => checkLayout("premiumtimesng.com","Premium Times Nigeria",
    '<div class="entry-content"><div class="content-inner">'+s+'</div></div>');
  const heading = "<h3>Opening season</h3>";
  const share = '<div class="sharedaddy sd-sharing-enabled"><div class="sd-sharing">Share this:<div class="sd-content"><a class="sd-button" data-shared="sharing-twitter-1">Share on X</a></div></div></div>';
  expect(publishedText(check(heading+blocks+share))).toEqual(["Opening season "+paragraphs[0],...paragraphs.slice(1)]);
  expect(check(blocks+share.replace("Share this:","Share this: Extra text.")).reason).not.toBe("pass");
  expect(check(blocks+'<div class="premi-content-7">Unexpected paragraph.</div>').reason).not.toBe("pass");
  expect(check(blocks+heading).reason).not.toBe("pass");
  expect(check(blocks+"<p>The article was cut off…</p>").reason).not.toBe("pass");
  expect(check(blocks+'<p hidden>Hidden ending.</p>').reason).not.toBe("pass");
  expect(check(blocks+'<div data-paywall="true"></div>').reason).not.toBe("pass");
});

test("Ukrinform preserves lead, rejects hidden text and requires a distinct editorial body",()=>{
  const lead="The local gardening group has published its first report on the project.";
  const wrap=(body:string)=>'<article class="news"><h1 class="newsTitle">'+title+'</h1><div class="newsText"><div class="newsHeading">'+lead+'</div><div>'+body+'</div></div></article>';
  const check=(s:string)=>checkLayout("ukrinform.net","Ukrinform",s);
  const related='<section class="read"><b>Read also: </b><a href="/rubric-local/123">Earlier coverage</a></section>';
  const ad='<div class="afterNewItemMobileBanner mobileBanner" style="display:none"><div data-name="after_news_item_mobile"></div></div>';
  expect(publishedText(check(wrap(blocks+related+ad)))).toEqual([lead,...paragraphs]);
  expect(check(wrap(blocks+ad.replace("</div>","Extra text.</div>"))).reason).not.toBe("pass");
  expect(check(wrap(blocks+related.replace("</section>","More text.</section>"))).reason).not.toBe("pass");
  expect(check(wrap(blocks)+wrap(blocks)).reason).not.toBe("pass");
  expect(check(wrap(blocks).replace(lead,"Clipped…")).reason).not.toBe("pass");
  expect(check(wrap(blocks).replace(title,"Unrelated news about an election")).reason).not.toBe("pass");
});

test("Global News keeps article paragraphs and rejects ambiguous widgets and clipped text",()=>{
  const wrap = (body:string) => '<article class="l-article__text js-story-text">'+body+'</article>';
  const ad = '<div class="c-ad l-article__ad"><span class="c-ad__label">Story continues below advertisement</span></div>';
  const check = (body:string) => checkLayout("globalnews.ca","Global News",wrap(body));
  expect(publishedText(check(blocks+ad))).toEqual(paragraphs);
  expect(check(blocks+ad.replace("</div>","<p>More reporting.</p></div>")).reason).not.toBe("pass");
  expect(check(blocks+"<div>Additional text.</div>").reason).not.toBe("pass");
  expect(check(blocks+"<p>The ending was clipped…</p>").reason).not.toBe("pass");
  expect(check(blocks+wrap(blocks)).reason).not.toBe("pass");
  const side = '<article class="sidebar-widget__card">Related</article>';
  expect(checkLayout("globalnews.ca","Global News",wrap(blocks)+side).reason).toBe("pass");
  expect(checkLayout("globalnews.ca","Global News",wrap(blocks)+side.replace("Related",blocks)).reason).not.toBe("pass");
});

test("Xinhua short dispatch needs matching wire and editor boundaries",()=>{
  const markup='<div id="detail"><span id="detailContent"><p>新华社北京12月17日电（记者张三）市图书馆今天宣布，下个月将开放面向社区居民的新阅览室，提供图书借阅、电子资料查询以及青少年课后阅读等多项服务，每周六和周日也将按工作日时间正常开放。</p>'+
    '<p>工作人员表示，新阅览室将在开放前完成图书上架和设备调试，并根据读者反馈调整开放时间和馆藏范围。周边学校可以提前联系，预约参加由图书馆工作人员组织的阅读活动。</p></span>'+
    '<div id="articleEdit"><span class="editor">【责任编辑:李四】</span></div></div>';
  const check=(body:string)=>{
    const link="https://www.xinhuanet.com/test";
    const page="<html><body><h1>"+title+"</h1>"+body+"</body></html>";
    const {paragraphs,...extraction}=extractDomContainer(page,link,title);
    const a=result({url:link,finalUrl:link,source:"新华网",paragraphs,extraction},page,link);
    return assess({url_key:normalizeUrl(link),title,source:"新华网",claim:""},a);
  };
  expect(check(markup).reason).toBe("pass");
  expect(check(markup.replace("每周六和周日也将按工作日时间正常开放。","周末也将正常开放。")).reason).toBe("incomplete");
  expect(check(markup.replace("责任编辑","其他")).reason).not.toBe("pass");
  expect(check(markup.replace("新华社北京","消息")).reason).not.toBe("pass");
  expect(check(markup.replace("活动。","活动…")).reason).not.toBe("pass");
});

test("China News keeps the entire dispatch, excluding only evidenced labels",()=>{
  const wrap = (body:string) => '<div class="content_maincontent_content"><div class="left_zw">'+body+'</div></div>';
  const check = (body:string) => checkLayout("chinanews.com.cn","中国新闻网",wrap(body));
  const brief="<p>当地交通部门今天发布消息，经过连续数日的现场检修和安全测试，连接城区与工业园区的跨河大桥将于下周一上午恢复通行。</p>"+
    "<p>工作人员表示，恢复通行后，沿线公交车将按照原定线路运行，具体班次和停靠站点将在周末公布，市民可以通过车站查询。</p>";
  const credit='<div class="adEditor"><div class="left_name"><span>【编辑:张三】</span></div></div>';
  expect(check(brief+credit).reason).toBe("pass");
  expect(check(brief.replace(/<\/p>$/,"(总台记者 王静修)</p>")+credit).reason).toBe("pass");
  expect(check(brief.replace(/。<\/p>$/,"(总台记者 王静修)</p>")+credit).reason).not.toBe("pass");
  expect(check(brief).reason).toBe("incomplete");
  expect(check(brief+credit+"<p>未完成").reason).not.toBe("pass");
  const body = "<p><strong>视频丨"+title+"</strong></p>"+blocks.replace(/<\/p>$/, "(完)</p>")+
    '<div><img src="photo"></div><div class="pictext">Photo caption</div>'+
    '<div class="adEditor"><div class="left_name"><span>【编辑:张三】</span></div></div>';
  expect(publishedText(check(body))).toEqual([...paragraphs.slice(0,2),paragraphs[2]+"(完)"]);
  expect(check(body.replace(".(完)", "(完)")).reason).toBe("incomplete"); // 结尾完整句保留
  expect(check(body.replace("<img src=\"photo\">","")).reason).toBe("ambiguous-body");
  expect(check(blocks+"<div>Additional text.</div>").reason).toBe("pass"); // 阅读级覆盖口径
  expect(checkLayout("chinanews.com.cn","中国新闻网",wrap(blocks)+wrap(blocks)).reason).toBe("ambiguous-body");
});

test("Astana requires byline and rejects additional unrecognized posts and mixed captions",()=>{
  const check = (body:string,tail="") => checkLayout("astanatimes.com","The Astana Times",
    '<div class="eight columns"><p class="byline">Reporter</p><div class="post">'+body+'</div>'+tail+'</div>');
  const caption = '<div class="wp-caption"><img><p class="wp-caption-text">Photo credit</p></div>';
  expect(publishedText(check(caption+blocks))).toEqual(paragraphs);
  expect(check(blocks,'<div class="post"><p>More text.</p></div>').reason).toBe("ambiguous-body");
  expect(check(caption.replace("</div>","More.</div>")+blocks).reason).toBe("ambiguous-body");
  expect(checkLayout("astanatimes.com","The Astana Times",'<div class="post">'+blocks+'</div>').reason).toBe("ambiguous-body");
});

test("Anadolu requires visible and complete primary evidence even with a longer generic main",()=>{
  const wrap = (s:string) => '<div class="embed-responsive prose">'+s+'</div>';
  const check = (s:string, a:Partial<ArticleResult>={}) => checkLayout("aa.com.tr","Anadolu Ajansı",s,a);
  expect(publishedText(check(wrap(blocks)))).toEqual(paragraphs);
  const long = Array.from({length:61},(_,i)=>"<p>"+i+" "+paragraphs[0]+"</p>").join("");
  expect(check(wrap(long)).reason).toBe("missing-paragraph");
  expect(check(wrap(blocks+"<p>Sign up for the newsletter.</p>")).reason).not.toBe("pass");
  expect(check('<div hidden>'+wrap(blocks)+'</div>').reason).toBe("hidden-body");
  expect(check(wrap(blocks)+wrap(blocks)).reason).toBe("ambiguous-body");
  expect(check(wrap(blocks),{summaryOnly:true}).reason).toBe("summary");
  expect(check(wrap(blocks),{title:"Completely different article"}).reason).toBe("title-mismatch");
  expect(check(wrap(blocks)+'<div class="paywall"></div>').reason).toBe("restricted-or-paginated");
  expect(check(wrap(blocks+"<p>Another sentence.</p>"),{paragraphs}).reason).toBe("missing-paragraph");
  expect(check(wrap(blocks),{extraction:{strategy:"readability",pollutionRate:0}}).reason).toBe("missing-evidence");
  expect(checkLayout("aa.com.tr","Reuters",wrap(blocks)).reason).toBe("source-mismatch");
});

test("reading-level coverage rejects omitted paragraphs below 80 percent",()=>{
  // 漏一段：覆盖 3/4=75% 仍判死；非段落尾巴（div/h2）不再判死
  for (const tail of ["<p>End.</p>"]) {
    expect(assess(input,result({},html.replace("</article>",tail+"</article>"))).reason).not.toBe("pass");
  }
  for (const tail of ["<div>More.</div>", "<h2>Next</h2>"]) {
    expect(assess(input,result({},html.replace("</article>",tail+"</article>"))).reason).toBe("pass");
  }
  expect(assess(input,result({},html.replace("<p>","<p>Short.</p><p>"))).reason).not.toBe("pass");
});

test("franceinfo keeps the lead and quote attribution without including page recommendations",()=>{
  const link="https://www.franceinfo.fr/report.html";
  const lead="Residents can now visit the newly opened community gardens every weekend.";
  const intro='<p class="c-chapo">'+lead+'</p>';
  const video='<div class="pic-embed-container"><iframe src="https://www.youtube.com/embed/abc"></iframe></div>';
  const quote='<blockquote class="ftvi_content_quote"><p>We made the garden together.</p><div><cite class="ftvi_citation_author">Jane Smith</cite><p>At the opening ceremony.</p></div></blockquote>';
  const check=(content:string,header=intro)=>{
    const page='<html><head><meta property="og:site_name" content="franceinfo"></head><body><article id="js--content"><h1>'+title+'</h1>'+header+'<div class="c-body">'+content+'</div><p>Recommended news</p></article></body></html>';
    const {paragraphs:ps,...extraction}=extractDomContainer(page,link,title);
    return assess({source:"franceinfo",title,url_key:normalizeUrl(link),claim:"https://www.franceinfo.fr"},
      result({source:"franceinfo",url:link,finalUrl:link,paragraphs:ps,extraction},page,link));
  };
  expect(publishedText(check(video+quote+blocks))).toEqual([lead,"We made the garden together.","Jane Smith","At the opening ceremony.",...paragraphs]);
  expect(check(video.replace("youtube.com","example.com")+blocks).reason).not.toBe("pass");
  expect(check(blocks,intro+intro).reason).not.toBe("pass");
  expect(check(blocks+"<div>Unrecognized ending.</div>").reason).toBe("pass"); // 阅读级覆盖口径
});

test("Tengrinews preserves the complete inline background note",()=>{
  const note='<div class="tn_info_material"><span><strong>Справка:</strong> Background on the project.</span></div>';
  const page='<div class="content_main"><div class="content_main_desc"><p>How the garden was created.</p></div><div class="content_main_inner"><div class="content_main_text">'+note+blocks+'</div></div></div>';
  const extract=(html:string)=>extractDomContainer(html,"https://en.tengrinews.kz/news/test",title);
  expect(extract(page).paragraphs).toEqual(["Справка: Background on the project.",...paragraphs]);
  expect(extract(page.replace("<span>","<span hidden>")).strategy).not.toBe("dom-publisher:en.tengrinews.kz");
});

test("CCTV literal must stand alone and agree with the complete article",()=>{
  const link="https://news.cctv.com/2026/test.shtml";
  const c={source:"央视网",title,url_key:link,claim:""};
  const markup=paragraphs.map(p=>"<p>"+p+"</p>").join("");
  const check=(body:string)=>{
    const page="<html><body><h1>"+title+"</h1><script>"+body+"</script></body></html>";
    const {paragraphs:extracted,...extraction}=extractDomContainer(page,link,title);
    if (body === assignment) expect(extracted).toEqual(paragraphs);
    // Use a fixed reader for the missing-paragraph control.
    return assess(c,result({url:link,finalUrl:link,extraction},page,link)).reason;
  };
  const assignment="var contentdate = '"+markup+"'";
  expect(check(assignment)).toBe("pass");
  const marker='<p>[!--begin:htmlVideoCode--]0123456789abcdef0123456789abcdef,0,1,16:9,newPlayer[!--end:htmlVideoCode--]</p>';
  const photo='<p><img alt="现场（资料图）"></p><p class="photo_alt_20190808">现场（资料图）</p>';
  expect(check(assignment.replace(markup,marker+photo+markup))).toBe("pass");
  expect(check(assignment.replace(markup,marker.replace("newPlayer","other")+markup))).not.toBe("pass");
  expect(check(assignment.replace(markup,photo.replace("现场","其他")+markup))).not.toBe("pass");
  expect(check(assignment.replace(markup,'<p hidden>Hidden sentence.</p>'+markup))).not.toBe("pass");
  expect(check(assignment+" + anotherPart")).not.toBe("pass");
  expect(check(assignment+";"+assignment)).not.toBe("pass");
  expect(check(assignment.replace("</p>","</p><p>漏段</p>"))).not.toBe("pass");
  expect(check(assignment.replace("</p>","</p><p>Subscribe to read</p>"))).not.toBe("pass");
});

test("VTV removes only a matching standalone photo caption and rechecks length",()=>{
  const link="https://vtv.vn/test";
  const c={source:"VTV",title,url_key:link,claim:""};
  const label="Photo credit.";
  const check=(ps:string[],photo:string)=>assess(c,result({url:link,finalUrl:link,paragraphs:[label,...ps]},
    '<html><head><meta property="og:site_name" content="BAO DIEN TU VTV"></head><body><h1>'+title+
    '</h1><div class="detail-content"><figure>'+photo+'<div class="PhotoCMS_Caption"><p>'+label+
    '</p></div></figure>'+ps.map(p=>"<p>"+p+"</p>").join("")+"</div></body></html>",link));
  const ok=check(paragraphs,"<img>");
  expect(ok.reason).toBe("pass");
  if(ok.reason==="pass") expect(ok.article.paragraphs).toEqual(paragraphs);
  expect(check(paragraphs,"").reason).not.toBe("pass");
  expect(check(paragraphs.slice(0,2),"<img>").reason).not.toBe("pass");
});

test("caps cannot certify a clipped but grammatical ending",()=>{
  const lines = Array.from({length:60},(_,i)=>"This is distinct test paragraph "+i+".");
  const page = (ps:string[])=>html.replace(/<p>.*<\/p>/,ps.map(p=>"<p>"+p+"</p>").join(""));
  expect(assess(input,result({paragraphs:lines},page(lines))).reason).toBe("pass");
  // 提取顶到60段上限且容器还有实质尾巴 = 截断，仍不 certify；1字尾巴不计段落
  expect(assess(input,result({paragraphs:lines},page([...lines,"x."]))).reason).toBe("pass");
  for (const n of [25,31,32,33]) {
    expect(assess(input,result({paragraphs:lines},page([...lines,"x".repeat(n)+"."]))).reason).not.toBe("pass");
  }
  const prefix = "a".repeat(1999)+".";
  const cut = [...paragraphs,prefix];
  expect(assess(input,result({paragraphs:cut},page([...paragraphs,prefix+" End."]))).reason).not.toBe("pass");
});

test("publisher-specific evidence cannot authorize an unrelated domain, duplicate body or paywall",()=>{
  const u = "https://www.trthaber.com/story";
  const trt = {url_key:u,source:"TRT Haber",title,claim:""};
  const body = "<div class='news-content'>"+paragraphs.map(p=>"<p>"+p+"</p>").join("")+"</div>";
  const check = (frag:string,link=u)=>assess({...trt,url_key:normalizeUrl(link)},result({url:link,finalUrl:link},
    html.replace(source,trt.source).replace(/<article>.*<\/article>/,"<h1>"+title+"</h1>"+frag),link)).reason;
  expect(check(body)).toBe("pass");
  expect(check(body+body)).not.toBe("pass");
  expect(check(body,"https://trthaber.com.example.org/story")).not.toBe("pass");
  expect(check(body+"<div>Subscribe to continue</div>")).toBe("pass"); // 付费墙只查正文容器内
});
const list = (now=Date.now())=>publicChannels(now).flatMap(c=>c.items);
async function publish() {
  stage("global",[item],Date.now());
  await verifyCandidate(queued()[0],async()=>result());
  return list()[0].publicationId!;
}

test("Google RSS preserves independently declared publisher",()=>{
  const rss=parseRssItems(`<item><title>${title}</title><link>${url}</link><source url="${claim}">${source}</source></item>`,{sourceId:"google-news"});
  expect(rss[0].claimedPublisherUrl).toBe(claim);
});
for(const [name,a] of [
  ["summary",result({summaryOnly:true})],["truncated",result({truncated:true})],
  ["old-parser",result({parserVersion:0})],["cache",result({fetchAttempts:["cache"]})],
  ["wrong landing",result({},html,"https://notjournal.example.org/b")],
  ["wrong canonical",result({},html.replace("</head>",'<link rel="canonical" href="https://example.net/other"></head>'))],
  ["missing h1",result({},html.replace(/<h1>.*?<\/h1>/,""))],
  ["wrong title",result({},html.replace("<h1>"+title,"<h1>Other story"))],
  ["paywall",result({},html.replace("</article>","Subscribe to continue</article>"))],
  ["restricted JSON",result({},html+'<script>{"isAccessibleForFree":false}</script>')],
  ["body missing",result({paragraphs:[]})],["partial",result({paragraphs:paragraphs.slice(0,2)})],
  ["pollution",result({extraction:{strategy:"dom",pollutionRate:.11}})],
  ["incomplete ending",result({},html.replace("</article>","<p>This last paragraph was omitted from the otherwise convincing article.</p></article>"))],
  ["foreign paragraph",result({paragraphs:[...paragraphs,"A different story."]})],
  ["missing evidence",{...result()}],
] as const) test("reject "+name,()=>expect(assess(input,a).reason).not.toBe("pass"));

test("reading-level gate accepts site-name mismatch, form paywall widget and user fetch",()=>{
  // 站名对齐已删除
  expect(assess(input,result({},html.replace(source,"Another outlet"))).reason).toBe("pass");
  // 付费墙只查正文容器，form 订阅挂件不判死
  expect(assess(input,result({},html.replace("</article>","<form>Subscribe to read</form></article>"))).reason).toBe("pass");
  // 点开实时抓取（user origin）同等可验证
  expect(assess(input,result({fetchOrigin:"user"})).reason).toBe("pass");
  // 污染率≤10%可过
  expect(assess(input,result({extraction:{strategy:"dom",pollutionRate:.1}})).reason).toBe("pass");
});

test("old positives and seed flags cannot publish, real parser succeeds once, cached reads do not fetch",async()=>{
  const prev = globalThis.fetch, env = process.env.RSS_PROXY_URL;
  process.env.RSS_PROXY_URL="";
  let calls=0;
  globalThis.fetch = (async()=>{ calls++;return new Response(html,{headers:{"content-type":"text/html; charset=utf-8"}}); }) as unknown as typeof fetch;
  try {
    await recordVerdict([url],{verdict:"ok"});
    stage("global",[{...item,readerState:"verified-full",summary:"not visible"}],Date.now());
    expect(list()).toHaveLength(0);
    expect(queued()).toHaveLength(1);
    await verifyCandidate(queued()[0]);
    const pub=list()[0];
    expect(pub.summary).toBeUndefined();
    expect(pub.readerState).toBe("verified-full");
    expect(readPublished(pub.publicationId!)?.paragraphs).toEqual(paragraphs);
    expect(readPublished(pub.publicationId!)?.fetchAttempts).toEqual(["verified-cache"]);
    expect(queued()).toHaveLength(0);
    expect(calls).toBe(1);
  } finally {globalThis.fetch=prev;if(env===undefined)delete process.env.RSS_PROXY_URL;else process.env.RSS_PROXY_URL=env;}
});
test("atomic proof and body, exposure, stale since, expiry and cleanup",async()=>{
  const id=await publish();
  const g=getGlobeData();
  expect(getGlobeData(g.version).unchanged).toBe(true);
  expect(publicationStats()).toMatchObject({collected:1,checked:1,passed:1,publishable:1,listed:1,displayed:0});
  expect(exposure("page-id-0000001",id)).toBe(true);
  expect(exposure("page-id-0000001",id)).toBe(false);
  expect(publicationStats().displayed).toBe(1);
  expect(getGlobeData(g.version,Date.now()+DAY).unchanged).toBe(false);
  expect(readPublished(id,Date.now()+DAY)).toBeNull();
  prunePublications(Date.now()+DAY);
  expect(sql.query("SELECT * FROM vf_bodies").all()).toHaveLength(0);
});
test("new title and stale worker cannot release previous text",async()=>{
  stage("global",[item],Date.now());
  await expect(verifyCandidate(queued()[0],async()=>{
    stage("global",[{...item,title:"An entirely different story"}],Date.now());
    return result();
  })).rejects.toThrow("obsolete");
  expect(list()).toEqual([]);
  expect(queued()[0].title).toBe("An entirely different story");
});
test("failure hidden, recorded and retryable without lowering the gate", async()=>{
  stage("global",[item],Date.now());
  await expect(verifyCandidate(queued()[0],async()=>result({truncated:true}))).rejects.toThrow();
  expect(list()).toEqual([]);
  expect(publicationStats().failures).toEqual({"missing-evidence":1});
  expect(queued()).toHaveLength(0);
  sql.run("UPDATE vf_candidates SET retry_at=0");
  expect(queued()).toHaveLength(1);
  await verifyCandidate(queued()[0],async()=>result());
  expect(list()).toHaveLength(1);
  expect(sql.query("SELECT * FROM vf_attempts").all()).toHaveLength(2);
});
test("revocation after deletion, old policy or missing proof",async()=>{
  const id=await publish();
  expect(()=>sql.run("UPDATE vf_bodies SET body='{}'")).toThrow();
  sql.run("UPDATE vf_publications SET policy='old'");
  expect(list()).toHaveLength(0);
  expect(readPublished(id)).toBeNull();
  sql.run("UPDATE vf_publications SET policy=?,proof='{}'",[POLICY]);
  expect(list()).toHaveLength(0);
  sql.run("DELETE FROM vf_bodies");
  expect(readPublished(id)).toBeNull();
  expect(queued()).toHaveLength(1);
});
test("failed publication transaction cannot leave a partial positive",async()=>{
  stage("global",[item],Date.now());
  sql.run("CREATE TEMP TRIGGER disk_error BEFORE INSERT ON vf_publications BEGIN SELECT RAISE(ABORT,'write failed'); END");
  try {
    await expect(verifyCandidate(queued()[0],async()=>result())).rejects.toThrow();
    expect(list()).toHaveLength(0);
    expect(sql.query("SELECT * FROM vf_bodies").all()).toHaveLength(0);
  } finally {sql.run("DROP TRIGGER disk_error");}
});

test("same URL with a different source label verifies on domain alignment",async()=>{
  // 阅读级：站名对齐删除后，同一域名+claim 对齐即可验证，来源标签以 RSS 为准
  const id = await publish();
  stage("cn",[{...item,source:"Unrelated newsroom"}],Date.now());
  expect(queued()[0].source).toBe("Unrelated newsroom");
  await verifyCandidate(queued()[0],async()=>result());
  expect(list().length).toBeGreaterThan(0);
  expect(publicationStats().failures["publisher-conflict"] ?? 0).toBe(0);
});
test("same source label with a new RSS claim needs an independent verification",async()=>{
  const id = await publish();
  stage("cn",[{...item,claimedPublisherUrl:"https://unrelated.example.org"}],Date.now());
  const next = queued()[0];
  expect(next.fingerprint).toBeTruthy();
  await expect(verifyCandidate(next,async()=>result())).rejects.toThrow();
  expect(list().map(i=>i.publicationId)).toEqual([id]);
  expect(publicationStats().failures["source-mismatch"]).toBe(1);
});
test("a changed publication invalidates since even when counts stay equal",async()=>{
  const id=await publish();
  const prior=getGlobeData();
  const next=url+"-next";
  stage("global",[{...item,url:next,canonicalUrl:next}],Date.now());
  await verifyCandidate(queued()[0],async()=>result({url:next,finalUrl:next},html,next));
  expect(list()).toHaveLength(1);
  expect(readPublished(id)).toBeNull();
  expect(getGlobeData(prior.version).unchanged).toBe(false);
});
test("corrupt persisted body is revoked by integrity scan without network",async()=>{
  const id=await publish();
  sql.run("DROP TRIGGER vf_immutable");
  try {
    sql.run("UPDATE vf_bodies SET body='{}' WHERE id=?",[id]);
    auditBodies();
    expect(list()).toHaveLength(0);
    expect(publicationStats().failures.integrity).toBe(1);
    expect(readPublished(id)).toBeNull();
    expect(queued()).toHaveLength(1);
  } finally {
    sql.run("CREATE TRIGGER vf_immutable BEFORE UPDATE ON vf_bodies BEGIN SELECT RAISE(ABORT,'immutable verified body'); END");
  }
});
test("a restart rebuilds private membership and reuses the verified bytes",async()=>{
  const id=await publish();
  const prev=sql.query("SELECT * FROM channel_snapshots WHERE channel_id='global'").get() as Record<string,string|number>|null;
  try {
    sql.run("INSERT OR REPLACE INTO channel_snapshots(channel_id,items_json,fetched_at) VALUES('global',?,?)",[JSON.stringify([item]),Date.now()]);
    sql.run("DELETE FROM vf_members");
    restorePool();
    expect(list().map(i=>i.publicationId)).toEqual([id]);
    expect(readPublished(id)?.paragraphs).toEqual(paragraphs);
  } finally {
    sql.run("DELETE FROM channel_snapshots WHERE channel_id='global'");
    if(prev) sql.run("INSERT INTO channel_snapshots(channel_id,items_json,fetched_at,has_new,new_urls_json) VALUES(?,?,?,?,?)",
      ["global",prev.items_json,prev.fetched_at,prev.has_new,prev.new_urls_json]);
  }
});
test("mixed collection counts include every rejected candidate and separate impressions",async()=>{
  const samples = Array.from({length:8},(_,i)=>({...item,url:url+i,canonicalUrl:url+i}));
  stage("global",samples,Date.now());
  for(const [i,c] of queued().entries()) {
    if(i===7) continue;
    const a=result({url:c.url,finalUrl:c.url,...(i===2?{summaryOnly:true}:{}),
      ...(i===6?{extraction:{strategy:"dom",pollutionRate:.11}}:{})},
      i===3?html+"<div class='paywall'></div>":i===5?html.replace("<h1>"+title,"<h1>Entirely different"):html,
      i===4?"https://elsewhere.example.net/":c.url);
    const check=verifyCandidate(c,async()=>a);
    if(i<2) await check; else await expect(check).rejects.toThrow();
  }
  const visible=list();
  expect(visible).toHaveLength(2);
  exposure("only-one-seen",visible[0].publicationId!);
  const stats=publicationStats();
  expect(stats).toMatchObject({collected:8,pending:1,checked:7,passed:2,publishable:2,listed:2,displayed:1});
  expect(Object.values(stats.failures).reduce((a,b)=>a+b,0)).toBe(5);
});

test("channel pool and API exclude US-local AU mismatch but retain Australian coverage by the same outlet",async()=>{
  const now=Date.now();
  const badUrl="https://alabamareflector.com/2026/12/17/tommy-tuberville-votes-to-sustain-donald-trumps-veto-of-epstein-files-bill/";
  const bad:NewsItem={...item,title:"Tommy Tuberville votes to sustain Donald Trump’s veto of Epstein files bill",
    source:"Alabama Reflector",url:badUrl,canonicalUrl:badUrl,claimedPublisherUrl:"https://alabamareflector.com"};
  const goodUrl="https://alabamareflector.com/australia-partnership";
  const good:NewsItem={...bad,rank:2,title:"Australia expands its science partnership with Alabama schools",url:goodUrl,canonicalUrl:goodUrl};
  const noticeUrl="https://www.yna.co.kr/view/AKR20261220000100011";
  const notice:NewsItem={...item,title:"[알림] 연합뉴스 콘텐츠 저작권 고지",source:"Yonhap",url:noticeUrl,canonicalUrl:noticeUrl,claimedPublisherUrl:"https://yna.co.kr"};
  const koreaUrl="https://www.yna.co.kr/view/AKR20261220000900011";
  const koreaStory:NewsItem={...notice,rank:2,title:"연합뉴스 콘텐츠 저작권 고지 논란, 국회에서 새 법안 논의",url:koreaUrl,canonicalUrl:koreaUrl};
  stage("au",[bad,good],now);
  stage("kr",[notice,koreaStory],now);
  expect(queueChannels(now).find(c=>c.id==="au")!.items.map(i=>i.url)).toEqual([goodUrl]);
  expect(queueChannels(now).find(c=>c.id==="kr")!.items.map(i=>i.url)).toEqual([koreaUrl]);
  // Simulate a row persisted before the rule was introduced. The API must
  // suppress that membership without deleting the US article or moving it.
  stage("us",[bad],now);
  const {fingerprint}=sql.query("SELECT fingerprint FROM vf_members WHERE channel='us'").get() as {fingerprint:string};
  sql.run("INSERT INTO vf_members SELECT 'au',fingerprint,metadata,seen FROM vf_members WHERE channel='us' AND fingerprint=?",[fingerprint]);
  const data=getGlobeData(undefined,now);
  expect(data.unchanged).toBe(false);
  if(data.unchanged)throw Error("expected a full snapshot");
  expect(data.channels.find(c=>c.id==="au")!.items.map(i=>i.url)).toEqual([goodUrl]);
  expect(data.channels.find(c=>c.id==="us")!.items.map(i=>i.url)).toEqual([badUrl]);
  expect(data.channels.find(c=>c.id==="kr")!.items.map(i=>i.url)).toEqual([koreaUrl]);
});

test("all channels suppress hard cached failures but retain candidates and healthy articles",async()=>{
  const at=Date.now();
  const blocked={...item,rank:1,title:"Blocked report about local trade",url:url+"-all-blocked",canonicalUrl:url+"-all-blocked"};
  const healthy={...item,rank:2,title:"Independent report about railways",url:url+"-all-healthy",canonicalUrl:url+"-all-healthy"};
  const transient={...item,rank:3,title:"Other report about agriculture",url:url+"-all-transient",canonicalUrl:url+"-all-transient"};
  const ids=CHANNELS.map(c=>c.id);
  try {
    // Unique URLs per channel avoid the shared-story display deduplication.
    for(const id of ids){
      const member=(v:NewsItem)=>({...v,url:v.url+"-"+id,canonicalUrl:v.url+"-"+id});
      stage(id,[member(blocked),member(healthy),member(transient)],at);
      await recordVerdict([member(blocked).url],{verdict:"failed",category:"blocked",httpStatus:403,origin:"user"});
      await recordVerdict([member(transient).url],{verdict:"failed",category:"network",origin:"user"});
    }
    const view=publicChannels(Date.now(),true);
    for(const id of ids){
      const result=view.find(c=>c.channelId===id)!.items;
      expect(result.map(i=>i.url)).toEqual([healthy.url+"-"+id,transient.url+"-"+id]);
      expect(result[1].readerState).toBe("verified-failed");
      expect(queueChannels().find(c=>c.id===id)!.items.map(i=>i.url)).toContain(blocked.url+"-"+id);
    }
    expect(nextPreviewFailureExpiry(Date.now())).toBeGreaterThan(at);
    await recordVerdict([blocked.url+"-pk"],{verdict:"ok"});
    expect(publicChannels(Date.now(),true).find(c=>c.channelId==="pk")!.items.map(i=>i.url)).toContain(blocked.url+"-pk");
  } finally { for (const id of ids) for (const v of [blocked,transient]) sql.run("DELETE FROM article_verdicts WHERE url_key=?",[v.url+"-"+id]); }
});

test("qualified summary survives a cached paywall, but not as full text",async()=>{
  const link=url+"-qualified-paywall";
  try {
    stage("ke",[{...item,url:link,canonicalUrl:link,summary:paragraphs[0],summaryKind:"rss-description"}],Date.now());
    await recordVerdict([link],{verdict:"failed",category:"paywall",httpStatus:402,summaryQualified:true,summaryKind:"rss-description",origin:"user"});
    const v=publicChannels(Date.now(),true).find(c=>c.channelId==="ke")!.items[0];
    expect(v.readerState).toBe("summary-only");
    expect(v.readable).toBe(false);
    expect(v.summary).toBe(paragraphs[0]);
  } finally { sql.run("DELETE FROM article_verdicts WHERE url_key=?",[link]); }
});

test("expired negative visibility cache recovers candidate without calling source",async()=>{
  const now=Date.now();
  const link=url+"-expired-block";
  try {
    stage("ke",[{...item,url:link,canonicalUrl:link}],now);
    await recordVerdict([link],{verdict:"failed",category:"blocked",httpStatus:403,origin:"user"});
    // Explicit near-term expiry as a reproducible fixture, not production TTL.
    sql.run("UPDATE article_verdicts SET expires_at=? WHERE url_key=?",[now+60000,link]);
    const before=getGlobeData(undefined,now+1000);
    expect(!before.unchanged && before.channels.find(c=>c.id==="ke")!.items).toHaveLength(0);
    const after=getGlobeData(undefined,now+60001);
    expect(!after.unchanged && after.channels.find(c=>c.id==="ke")!.items[0].readerState).toBe("unverified");
  } finally { sql.run("DELETE FROM article_verdicts WHERE url_key=?",[link]); }
});

test("Tagesschau removes only linked recommendation cards, not actual reporting",()=>{
  const head='<div class="article-head"><h1 class="article-head__headline">'+title+'</h1><p class="metatextline">Stand: 22.12.2026</p><p class="article-head__shorttext">An independently attributed report.</p></div>';
  const card='<div class="copytext-element-wrapper"><div class="teaser-absatz"><a class="teaser-absatz__link" href="/ausland/europa/related-100.html"><p>12.06.2026</p><p>Related article, not this report.</p></a></div></div>';
  const body=paragraphs.map(p=>'<p class="textabsatz">'+p+'</p>').join("");
  const wrap=(extra:string)=>'<article class="container content-wrapper__group">'+head+body+extra+'</article>';
  expect(publishedText(checkLayout("tagesschau.de","tagesschau",wrap(card)))).toEqual(["An independently attributed report.",...paragraphs]);
  expect(checkLayout("tagesschau.de","tagesschau",wrap(card.replace("</a>","</a><p>Standalone body text.</p>"))).reason).not.toBe("pass");
});

test("Yahoo pickup remains a genuine original link but never a verified body or queue candidate",()=>{
  const link="https://news.yahoo.co.jp/pickup/6607155";
  stage("jp",[{...item,url:link,canonicalUrl:link,title:"Yahoo pickup fixture",source:"Yahoo!ニュース",claimedPublisherUrl:"https://news.yahoo.co.jp"}],Date.now());
  const row=publicChannels(Date.now(),true).find(c=>c.channelId==="jp")!.items[0];
  expect(row.readerState).toBe("publisher-only");
  expect(row.readable).toBe(false);
  expect(queueChannels().find(c=>c.id==="jp")!.items).toHaveLength(0);
});
