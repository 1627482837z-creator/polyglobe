import { beforeAll, afterEach, expect, test } from "bun:test";
import { runMigrations, sqliteDb as sql } from "./db";
import { auditBodies, restorePool, stage, publicationStats, readPublished, publicChannels, verifyCandidate, queueChannels, exposure, prunePublications } from "./publications";
import { assess, DAY, POLICY } from "./publicationGate";
import { verificationPages, ARTICLE_PARSER_VERSION, type ArticleResult } from "./article";
import { recordVerdict } from "./articleVerdicts";
import { buildCandidates } from "./verifyQueue";
import { getGlobeData } from "./news";
import { normalizeUrl, parseRssItems } from "./rss";
import type { NewsItem } from "./schema";

beforeAll(runMigrations);
afterEach(()=>{
  for (const t of ["vf_exposure","vf_publications","vf_bodies","vf_attempts","vf_members","vf_candidates"]) sql.run("DELETE FROM "+t);
});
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

test("whole-body proof detects omitted repeated and non-paragraph tails at any length",()=>{
  for (const tail of ["<p>1</p>", "<p>End.</p>", "<p>"+paragraphs[0]+"</p>", "<div>More.</div>", "<h2>Next</h2>"]) {
    expect(assess(input,result({},html.replace("</article>",tail+"</article>"))).reason).not.toBe("pass");
  }
  expect(assess(input,result({},html.replace("<p>","<p>Short.</p><p>"))).reason).not.toBe("pass");
});

test("CCTV literal must stand alone and agree with the complete article",()=>{
  const link="https://news.cctv.com/2026/test.shtml";
  const c={source:"央视网",title,url_key:link,claim:""};
  const markup=paragraphs.map(p=>"<p>"+p+"</p>").join("");
  const check=(body:string)=>assess(c,result({url:link,finalUrl:link},
    "<html><body><h1>"+title+"</h1><script>"+body+"</script></body></html>",link)).reason;
  const assignment="var contentdate = '"+markup+"'";
  expect(check(assignment)).toBe("pass");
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
  for (const n of [1,25,31,32,33]) {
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
  expect(check(body+"<div>Subscribe to continue</div>")).not.toBe("pass");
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
  ["wrong publisher",result({},html.replace(source,"Another outlet"))],
  ["wrong landing",result({},html,"https://notjournal.example.org/b")],
  ["wrong canonical",result({},html.replace("</head>",'<link rel="canonical" href="https://example.net/other"></head>'))],
  ["missing h1",result({},html.replace(/<h1>.*?<\/h1>/,""))],
  ["wrong title",result({},html.replace("<h1>"+title,"<h1>Other story"))],
  ["paywall",result({},html.replace("</article>","Subscribe to continue</article>"))],
  ["restricted JSON",result({},html+'<script>{"isAccessibleForFree":false}</script>')],
  ["body missing",result({paragraphs:[]})],["partial",result({paragraphs:paragraphs.slice(0,2)})],
  ["pollution",result({extraction:{strategy:"dom",pollutionRate:.01}})],
  ["paywall in form",result({},html.replace("</article>","<form>Subscribe to read</form></article>"))],
  ["incomplete ending",result({},html.replace("</article>","<p>This last paragraph was omitted from the otherwise convincing article.</p></article>"))],
  ["foreign paragraph",result({paragraphs:[...paragraphs,"A different story."]})],
  ["missing evidence",{...result()}],
] as const) test("reject "+name,()=>expect(assess(input,a).reason).not.toBe("pass"));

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

test("same URL cannot transfer source identity, even across different channels",async()=>{
  const id = await publish();
  stage("cn",[{...item,source:"Unrelated newsroom"}],Date.now());
  expect(queued()[0].source).toBe("Unrelated newsroom");
  await expect(verifyCandidate(queued()[0],async()=>result())).rejects.toThrow();
  expect(list().map(i=>i.publicationId)).toEqual([id]);
  expect(publicationStats().failures["publisher-conflict"]).toBe(1);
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
      ...(i===6?{extraction:{strategy:"dom",pollutionRate:.1}}:{})},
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
