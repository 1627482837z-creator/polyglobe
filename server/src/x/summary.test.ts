import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync,mkdtempSync,rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { XStore,buildXFeedPayload,type StoredXPost } from "./store";
import { XSummaryWorker,validateSummary,cleanXText } from "./summary";
import { AiGate } from "../ai/gate";
import { aiChatJson } from "../ai/llm";
import { z } from "zod";

const BASE=Date.parse("2026-12-24T03:00:00Z"),env={AI_API_KEY:"fixture-key",AI_MIN_INTERVAL_MS:"0",AI_BUDGET_PER_MINUTE:"2",AI_BUDGET_PER_HOUR:"20",AI_BUDGET_PER_DAY:"200"};
const fixtures=[
  {text:"NASA released new images of the Moon today.",summary:"美国航天局在帖文中表示，今天发布了新的月球图像；原帖未提供图像的更多细节。",nature:"事实陈述"},
  {text:"I think the next AI model will be amazing.",summary:"发布者表达对下一代人工智能模型的期待，认为其表现将很惊艳，这属于个人判断而非已证实事实。",nature:"预测"},
  {text:"Le musée annonce une nouvelle exposition à Paris.",summary:"帖文称博物馆宣布将在巴黎举办一场新展览，原文未提供展览的日期及具体主题。",nature:"事实陈述"},
  {text:"据传明天会宣布新的计划，尚未得到官方确认。",summary:"发帖者称有传闻指明天将宣布新计划，但相关消息尚未取得官方确认，具体安排未明。",nature:"未经证实"},
  {text:"Wow!",summary:"原帖仅表达了感叹，未提供具体事件、人物或地点等有效信息，信息不足，无法判断所指内容。",nature:"信息不足"},
] as const;
function post(i:number,text=fixtures[i%fixtures.length]!.text):StoredXPost{
 const at=new Date(BASE-i*1000).toISOString(),id=String(2135000000000000000n+BigInt(i));
 return {postId:id,authorHandle:"Reuters",authorName:"Reuters",authorVerified:false,text,url:`https://x.com/Reuters/status/${id}`,lang:null,createdAt:at,collectedAt:at,firstSeenAt:at,ingestLagMs:0,tier:3,countryCodes:[],countryConfidence:"none",likes:null,retweets:null,replies:null,quotes:null,views:null,isRetweet:true,isReply:false,isQuote:false};
}
function setup(){
 const dir=mkdtempSync(join(tmpdir(),"x-summary-")),store=new XStore(join(dir,"x.db")),sqlite=new Database(":memory:");
 sqlite.exec(readFileSync(join(import.meta.dir,"../../../drizzle/0022_ai_intel.sql"),"utf8"));
 const time={now:BASE},calls:any[]=[];
 let handler=(items:any[])=>items.map(i=>{const f=fixtures.find(f=>cleanXText(f.text)===i.text);return {postId:i.postId,summaryZh:f?.summary??fixtures[0]!.summary,nature:f?.nature??"事实陈述",basis:i.text};}).reverse();
 const fetchFn=(async(_url:any,init:any)=>{const body=JSON.parse(init.body);calls.push(body);const items=JSON.parse(body.messages[1].content).items;
 return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({items:handler(items)})}}],usage:{prompt_tokens:200,completion_tokens:180,total_tokens:380}}),{status:200});}) as unknown as typeof fetch;
 const gate=new AiGate({maxConcurrency:1,minIntervalMs:0});
 const worker=new XSummaryWorker({store,sqlite,env,now:()=>time.now,fetchFn,gate});
 return {dir,store,sqlite,time,calls,fetchFn,gate,worker,setHandler:(h:typeof handler)=>{handler=h;},close:()=>{store.close();sqlite.close();rmSync(dir,{recursive:true,force:true});}};
}
const feed=(store:XStore)=>buildXFeedPayload(store,{configured:true,intervalMs:1800000,nextPollAt:null,nowMs:BASE,summariesEnabled:true});
test("all stored posts incl old/tier3/retweets are independently sent, exact ID and reordered results", async()=>{
 const x=setup();try{
  for(let i=0;i<5;i++)x.store.insertPost(post(i));
  const old={...post(5),createdAt:new Date(BASE-7*86400000).toISOString()};x.store.insertPost(old);
  await x.worker.run();x.time.now+=60000;await x.worker.run();
  expect(x.calls.length).toBe(2);
  const all=x.calls.flatMap(c=>JSON.parse(c.messages[1].content).items);
  expect(new Set(all.map(i=>i.postId)).size).toBe(6);
  expect(all.every(i=>Object.keys(i).sort().join(",")==="postId,text")).toBe(true);
  const result=feed(x.store);expect(result.items.length).toBe(5);
  for(const it of result.items){const f=fixtures.find(f=>f.text===it.text)!;expect(it.analysis?.summaryZh).toBe(f.summary);expect(it.analysis?.nature).toBe(f.nature);}
  x.time.now+=24*3600000;await x.worker.run();expect(x.calls.length).toBe(2);
  expect(x.store.summaryCandidates(x.time.now)).toEqual([]);
  expect(x.sqlite.query("SELECT COUNT(*) n FROM ai_calls WHERE purpose='x_summary'").get()).toEqual({n:2});
 }finally{x.close();}
});
test("persisted cache survives reopen; same content not re-called; changed text invalidates and stale writes rejected",async()=>{
 const x=setup();try{
 const p=post(0);x.store.insertPost(p);await x.worker.run();expect(feed(x.store).items[0]?.analysisState).toBe("ready");
 const reopened=new XStore(join(x.dir,"x.db"));try{expect(feed(reopened).items[0]?.analysis?.summaryZh).toBe(fixtures[0]!.summary);expect(reopened.summaryCandidates(BASE+86400000)).toEqual([]);}finally{reopened.close();}
 expect(x.store.insertPost(p)).toBe(false);await x.worker.run();expect(x.calls.length).toBe(1);
 const changed={...p,text:fixtures[1]!.text,collectedAt:new Date(BASE+1).toISOString()};
 expect(x.store.insertPost(changed)).toBe(false);
 expect(feed(x.store).items[0]?.analysisState).toBe("pending");
 expect(x.store.saveSummary({postId:p.postId,text:p.text,attempts:0},{summaryZh:fixtures[0]!.summary,nature:"事实陈述",basis:p.text,model:"fixture",analyzedAt:p.createdAt},BASE)).toBe(false);
 x.time.now+=60000;await x.worker.run();expect(feed(x.store).items[0]?.analysis?.summaryZh).toBe(fixtures[1]!.summary);
 expect(x.store.countPosts()).toBe(1);expect(x.calls.length).toBe(2);
 }finally{x.close();}
});
test("reject wrong ID, missing evidence, fabricated numeral, non-Chinese, length and insufficient without explicit label",()=>{
 const p=post(0),c={postId:p.postId,text:p.text,attempts:0},r={postId:p.postId,summaryZh:fixtures[0]!.summary,nature:"事实陈述",basis:p.text};
 expect(validateSummary(r,c,"fixture",BASE)).not.toBeNull();
 for(const bad of [{postId:"other"},{basis:"different source entirely"},{summaryZh:"美国航天局发布了999张新月球照片，这一数字并未在原文得到支持。"},
 {summaryZh:"This is a sufficiently long English sentence but not Chinese."},{summaryZh:"太短"},{nature:"信息不足",summaryZh:"美国航天局在今天发布了新的月球图片，图片内容与其他报道有关。"}]) expect(validateSummary({...r,...bad},c,"fixture",BASE)).toBeNull();
});
test("duplicate/missing/unknown IDs fail closed independently and terminal fallback retains full originals",async()=>{
 const x=setup();try{
 for(let i=0;i<3;i++) x.store.insertPost(post(i));
 x.setHandler(items=>{const c=items[0];return [{postId:c.postId,...fixtures[2],summaryZh:fixtures[2]!.summary,basis:c.text},{postId:c.postId,...fixtures[2],summaryZh:fixtures[2]!.summary,basis:c.text},{postId:"999",summaryZh:fixtures[1]!.summary,nature:"预测",basis:items[1].text}]});
 await x.worker.run();expect(feed(x.store).items.every(i=>i.analysis===null)).toBe(true);
 x.time.now+=300001;await x.worker.run();expect(feed(x.store).items.every(i=>i.analysisState==="failed"&&i.text)).toBe(true);
 x.time.now+=300001;await x.worker.run();expect(x.calls.length).toBe(2);
 }finally{x.close();}
});
test("missing key and explicit disabled: zero gateway calls, original survives",async()=>{
 const x=setup();try{x.store.insertPost(post(0));
 for(const e of [{},{...env,X_AI_SUMMARY_ENABLED:"false"}]){await new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:e,fetchFn:x.fetchFn}).run();}
 expect(x.calls.length).toBe(0);expect(feed(x.store).items[0]?.text).toBe(fixtures[0]!.text);
 }finally{x.close();}
});
test("429 leaves entries pending and prevents hot retries",async()=>{
 const x=setup();try{x.store.insertPost(post(0));let n=0;
 const w=new XSummaryWorker({store:x.store,sqlite:x.sqlite,env,now:()=>x.time.now,gate:x.gate,fetchFn:(async()=>{n++;return new Response("{}",{status:429});}) as unknown as typeof fetch});
 expect((await w.run()).reason).toBe("busy");await w.run();expect(n).toBe(1);expect(feed(x.store).items[0]?.analysisState).toBe("pending");
 }finally{x.close();}
});
test("shared gateway budget cannot overrun with simultaneous news and X reservations",async()=>{
 const x=setup();try{x.store.insertPost(post(0));
 const one={...env,AI_BUDGET_PER_MINUTE:"1"};
 const w=new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:one,now:()=>BASE,gate:x.gate,fetchFn:x.fetchFn});
 const news=aiChatJson({purpose:"selection",identity:"news",promptVersion:"v",system:"test",user:"{}",schema:z.object({ok:z.boolean()})},{sqlite:x.sqlite,env:one,gate:x.gate,now:()=>BASE,fetchFn:(async()=>new Response(JSON.stringify({choices:[{message:{content:'{"ok":true}'}}]}),{status:200})) as unknown as typeof fetch});
 const [n,s]=await Promise.all([news,w.run()]);expect(n.ok).toBe(true);expect(s.reason).toBe("budget");
 expect(x.calls.length).toBe(0);expect(x.sqlite.query("SELECT COUNT(*) n FROM ai_calls").get()).toEqual({n:1});expect(feed(x.store).items[0]?.analysisState).toBe("pending");
 }finally{x.close();}
});
test("concurrent worker runs coalesce and X share cap leaves budget for news",async()=>{
 const x=setup();try{
 for(let i=0;i<40;i++) x.store.insertPost(post(i));
 await Promise.all([x.worker.run(),x.worker.run()]);expect(x.calls.length).toBe(1);
 for(let i=0;i<8;i++){x.time.now+=60000;await x.worker.run();}
 expect(x.calls.length).toBe(8);expect(x.store.summaryCandidates(x.time.now).length).toBeGreaterThan(0);
 }finally{x.close();}
});
