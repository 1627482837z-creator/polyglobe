import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync,mkdtempSync,rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { XStore,buildXFeedPayload,type StoredXPost } from "./store";
import { XSummaryWorker,validateSummary,cleanXText,inspectSummary } from "./summary";
import { AiGate } from "../ai/gate";
import { newsAiRoutes, xAiProviders, xProviderEnv } from "../ai/config";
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

test("primary 429 -> Groq; isolated cooling and correct credentials; accepted summary remains cached",async()=>{
 const x=setup();try{
  const requests:any[]=[];
  const e={...env,GROQ_API_KEY:"fixture-groq",OPENROUTER_API_KEY:"fixture-router"};
  const w=new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:e,now:()=>x.time.now,gate:x.gate,fetchFn:(async(url:any,init:any)=>{
   requests.push({url:String(url),auth:init.headers.authorization,body:JSON.parse(init.body)});
   if(String(url).includes("bigmodel"))return new Response("{}",{status:429,headers:{"Retry-After":"600"}});
   return x.fetchFn(url,init);
  }) as unknown as typeof fetch});
  x.store.insertPost(post(0));expect((await w.run()).accepted).toBe(1);
  expect(requests.map(r=>r.auth)).toEqual(["Bearer fixture-key","Bearer fixture-groq"]);
  expect(requests[1].url).toBe("https://api.groq.com/openai/v1/chat/completions");
  expect(requests[1].body.model).toBe("qwen/qwen3.8-27b");
  expect(requests[1].body.thinking).toBeUndefined();
  expect(requests[1].body.reasoning_effort).toBe("none");
  expect(feed(x.store).items[0]?.analysis?.model).toBe("qwen/qwen3.8-27b");
  x.time.now+=60000;x.store.insertPost(post(1));expect((await w.run()).accepted).toBe(1);
  expect(requests.map(r=>r.auth)).toEqual(["Bearer fixture-key","Bearer fixture-groq","Bearer fixture-router"]);
  await w.run();expect(requests.length).toBe(3);
  expect(x.sqlite.query("SELECT COUNT(*) n FROM ai_calls WHERE purpose='x_summary'").get()).toEqual({n:3});
 }finally{x.close();}
});
test("backup only, OpenRouter free model + hard price restrictions; master off stays off",async()=>{
 const x=setup();try{
  x.store.insertPost(post(0));const requests:any[]=[];
  const e={...env,AI_API_KEY:"",OPENROUTER_API_KEY:"fixture-router"};
  const f=(async(url:any,init:any)=>{
   requests.push({url:String(url),auth:init.headers.authorization,body:JSON.parse(init.body)});
   return x.fetchFn(url,init);
  }) as typeof fetch;
  expect((await new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:{...e,AI_ENABLED:"false"},now:()=>BASE,gate:x.gate,fetchFn:f}).run()).reason).toBe("off");
  expect(requests.length).toBe(0);
  expect((await new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:e,now:()=>BASE,gate:x.gate,fetchFn:f}).run()).accepted).toBe(1);
  expect(requests[0]).toMatchObject({url:"https://openrouter.ai/api/v1/chat/completions",auth:"Bearer fixture-router",body:{model:"openrouter/free",provider:{max_price:{prompt:0,completion:0,request:0},require_parameters:true}}});
  expect(requests[0].body.thinking).toBeUndefined();
 }finally{x.close();}
});
test("fallback cannot bypass global and X-share budgets, refusals or invalid model result",async()=>{
 for(const mode of ["global","x_share","refused","filtered","invalid"]){
  const x=setup();try{
   x.store.insertPost(post(0));
   const e={...env,GROQ_API_KEY:"fixture-groq",OPENROUTER_API_KEY:"fixture-router",AI_BUDGET_PER_MINUTE:mode==="global"?"1":"2"};
   if(mode==="x_share"){
    for(let i=0;i<7;i++)x.sqlite.query("INSERT INTO ai_calls(logical_key,purpose,model,prompt_version,attempt,state,created_at) VALUES(?,'x_summary','fixture','v',1,'failed',?)").run("seed-"+i,BASE+60000);
    x.time.now+=120000;
   }
   let count=0;
   const w=new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:e,now:()=>x.time.now,gate:x.gate,fetchFn:(async()=>{
    count++;
    if(mode==="refused")return new Response("{}",{status:403});
    if(mode==="filtered")return new Response(JSON.stringify({choices:[{finish_reason:"content_filter"}]}),{status:200});
    if(mode==="invalid")return new Response("{}",{status:200});
    return new Response("{}",{status:429});
   }) as unknown as typeof fetch});
   expect((await w.run()).accepted).toBe(0);
   expect(count).toBe(1);
   expect(feed(x.store).items[0]?.analysis).toBeNull();
  }finally{x.close();}
 }
});
test("Groq busy fails over to OpenRouter when shared quota permits and doesn't reset primary/Groq circuit",async()=>{
 const x=setup();try{
  x.store.insertPost(post(0));const requests:string[]=[];
  const e={...env,AI_API_KEY:"",GROQ_API_KEY:"fixture-groq",OPENROUTER_API_KEY:"fixture-router"};
  const w=new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:e,now:()=>x.time.now,gate:x.gate,fetchFn:(async(url:any,init:any)=>{
   requests.push(String(url));
   if(String(url).includes("groq"))return new Response("{}",{status:429,headers:{"Retry-After":"600"}});
   return x.fetchFn(url,init);
  }) as unknown as typeof fetch});
  expect((await w.run()).accepted).toBe(1);
  x.time.now+=60000;x.store.insertPost(post(1));expect((await w.run()).accepted).toBe(1);
  expect(requests).toEqual(["https://api.groq.com/openai/v1/chat/completions","https://openrouter.ai/api/v1/chat/completions","https://openrouter.ai/api/v1/chat/completions"]);
 }finally{x.close();}
});
test("OpenRouter daily cap is checked before request",async()=>{
 const x=setup();try{
  x.store.insertPost(post(0));
  for(let i=0;i<50;i++)x.sqlite.query("INSERT INTO ai_calls(logical_key,purpose,model,prompt_version,attempt,state,created_at) VALUES(?,'x_summary','openrouter/free','v',1,'failed',?)").run("seed-"+i,BASE-3600000);
  const w=new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:{...env,AI_API_KEY:"",OPENROUTER_API_KEY:"fixture-router"},now:()=>BASE,gate:x.gate,fetchFn:x.fetchFn});
  expect((await w.run()).reason).toBe("busy");expect(x.calls.length).toBe(0);
 }finally{x.close();}
});

test("Cloudflare receives only its own key, fixed host and Gemma model; primary stays independent",async()=>{
 const x=setup();try{
  const requests:any[]=[];
  const id="0123456789abcdef0123456789abcdef";
  const e={...env,CLOUDFLARE_ACCOUNT_ID:id,CLOUDFLARE_API_TOKEN:"fixture-cf"};
  const w=new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:e,now:()=>x.time.now,gate:x.gate,fetchFn:(async(url:any,init:any)=>{
   requests.push({url:String(url),auth:init.headers.authorization,body:JSON.parse(init.body)});
   if(String(url).includes("bigmodel"))return new Response("{}",{status:429,headers:{"Retry-After":"600"}});
   return x.fetchFn(url,init);
  }) as unknown as typeof fetch});
  x.store.insertPost(post(0));expect((await w.run()).accepted).toBe(1);
  expect(requests.map(r=>r.auth)).toEqual(["Bearer fixture-key","Bearer fixture-cf"]);
  expect(requests[1].url).toBe("https://api.cloudflare.com/client/v4/accounts/"+id+"/ai/v1/chat/completions");
  expect(requests[1].body).toMatchObject({model:"@cf/google/gemma-4-26b-a4b-it",response_format:{type:"json_object"},max_tokens:1200});
  expect(requests[1].body.thinking).toBeUndefined();
  expect(requests[1].body.chat_template_kwargs).toEqual({enable_thinking:false});
  expect(feed(x.store).items[0]?.analysis?.model).toBe("@cf/google/gemma-4-26b-a4b-it");
  x.time.now+=60000;x.store.insertPost(post(1));expect((await w.run()).accepted).toBe(1);
  expect(requests.length).toBe(3);expect(requests[2].auth).toBe("Bearer fixture-cf");
 }finally{x.close();}
});

test("invalid or missing Cloudflare account ID never sends any key to an arbitrary host",async()=>{
 const x=setup();try{
  x.store.insertPost(post(0));
  for(const id of ["","bad","../../evil.example"]){
    const w=new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:{...env,AI_API_KEY:"",CLOUDFLARE_API_TOKEN:"fixture-cf",CLOUDFLARE_ACCOUNT_ID:id},now:()=>BASE,gate:x.gate,fetchFn:x.fetchFn});
    expect((await w.run()).reason).toBe("off");
  }
  expect(x.calls.length).toBe(0);expect(feed(x.store).items[0]?.analysis).toBeNull();
 }finally{x.close();}
});

test("active round robin processes disjoint batches with all configured providers, and survives worker restart",async()=>{
 const x=setup();try{
  const e={...env,GROQ_API_KEY:"fixture-groq",CLOUDFLARE_ACCOUNT_ID:"0123456789abcdef0123456789abcdef",CLOUDFLARE_API_TOKEN:"fixture-cf",OPENROUTER_API_KEY:"fixture-router"};
  const requests:{auth:string;ids:string[]}[]=[];
  const f=(async(url:any,init:any)=>{
   requests.push({auth:init.headers.authorization,ids:JSON.parse(JSON.parse(init.body).messages[1].content).items.map((c:any)=>c.postId)});
   return x.fetchFn(url,init);
  }) as unknown as typeof fetch;
  for(let i=0;i<24;i++)x.store.insertPost(post(i));
  for(let i=0;i<7;i++){
   // Rebuild worker each cycle: dispatch cursor and backlog quota must persist.
   const w=new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:e,now:()=>x.time.now,gate:x.gate,fetchFn:f});
   expect((await w.run()).accepted).toBe(i%4===2?2:4);
   x.time.now+=60000;
  }
  expect(requests.map(r=>r.auth)).toEqual(["Bearer fixture-key","Bearer fixture-groq","Bearer fixture-cf","Bearer fixture-router","Bearer fixture-key","Bearer fixture-groq","Bearer fixture-cf"]);
  expect(requests[0]?.ids).toEqual([0,1,2,3].map(i=>post(i).postId));
  expect(requests[3]?.ids).toEqual([23,22,21,20].map(i=>post(i).postId));
  expect(new Set(requests.flatMap(r=>r.ids)).size).toBe(24);
  expect(requests.flatMap(r=>r.ids).length).toBe(24);
  expect(x.store.summaryCandidates(x.time.now)).toEqual([]);
  expect(feed(x.store).items.every(i=>i.analysisState==="ready")).toBe(true);
  expect(x.sqlite.query("SELECT COUNT(*) n FROM ai_calls WHERE purpose='x_summary'").get()).toEqual({n:7});
 }finally{x.close();}
});

test("fresh posts win while oldest receives reserved fourth batch despite new arrivals",async()=>{
 const x=setup();try{
  for(let i=0;i<20;i++)x.store.insertPost({...post(i),createdAt:new Date(BASE-7*86400000-i*1000).toISOString()});
  const oldIds=new Set(Array.from({length:20},(_,i)=>post(i).postId));
  for(let step=0;step<4;step++){
   for(let j=0;j<4;j++)x.store.insertPost({...post(30+step*4+j),createdAt:new Date(x.time.now).toISOString(),collectedAt:new Date(x.time.now).toISOString()});
   expect((await x.worker.run()).accepted).toBe(4);
   const ids=JSON.parse(x.calls[step].messages[1].content).items.map((i:any)=>i.postId);
   expect(ids.every((id:string)=>oldIds.has(id))).toBe(step===3);
   x.time.now+=60000;
  }
 }finally{x.close();}
});

test("content-refused batch is not retransmitted to another model, and original is retained",async()=>{
 const x=setup();try{
  x.store.insertPost(post(0));let count=0;
  const w=new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:{...env,GROQ_API_KEY:"fixture-groq"},now:()=>x.time.now,gate:x.gate,fetchFn:(async()=>{
   count++;return new Response(JSON.stringify({choices:[{finish_reason:"content_filter"}]}),{status:200});
  }) as unknown as typeof fetch});
  expect((await w.run()).reason).toBe("refused");
  x.time.now+=3600000;expect((await w.run()).processed).toBe(0);
  expect(count).toBe(1);expect(feed(x.store).items[0]?.analysisState).toBe("failed");expect(feed(x.store).items[0]?.text).toBe(fixtures[0].text);
 }finally{x.close();}
});

test("Cloudflare fallback shrinks primary batch to two; truncation splits without counting per-post failures",async()=>{
 const x=setup();try{
  const e={...env,CLOUDFLARE_ACCOUNT_ID:"0123456789abcdef0123456789abcdef",CLOUDFLARE_API_TOKEN:"fixture-cf"};
  const sizes:number[]=[];let failed=false;
  const f=(async(url:any,init:any)=>{
   const body=JSON.parse(init.body),items=JSON.parse(body.messages[1].content).items;
   if(String(url).includes("bigmodel"))return new Response("{}",{status:429,headers:{"Retry-After":"1200"}});
   sizes.push(items.length);
   expect(body.chat_template_kwargs).toEqual({enable_thinking:false});
   if(!failed){failed=true;return new Response(JSON.stringify({choices:[{message:{content:'{"items":['},finish_reason:"length"}]}),{status:200});}
   return x.fetchFn(url,init);
  }) as unknown as typeof fetch;
  for(let i=0;i<6;i++)x.store.insertPost(post(i));
  const w=new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:e,now:()=>x.time.now,gate:x.gate,fetchFn:f});
  const first=await w.run();expect(first.processed).toBe(2);expect(first.accepted).toBe(0);
  expect(first.diagnostics?.map(d=>[d.route,d.kind,d.detail])).toEqual([["primary","busy",undefined],["cloudflare","unusable","length"]]);
  expect(x.store.summaryCandidates(x.time.now,6).every(c=>c.attempts===0)).toBe(true);
  expect(feed(x.store).items.every(i=>i.analysisState==="pending")).toBe(true);
  for(let i=0;i<3;i++){
   x.time.now+=75000;expect((await w.run()).accepted).toBe(1);
  }
  // Three consecutive successes restore safe two-item batches, not four.
  expect(x.store.getMeta("ai_summary_cf_batch_size")).toBe("2");
  x.time.now+=75000;expect((await w.run()).accepted).toBe(2);
  expect(sizes).toEqual([2,1,1,1,2]);
  expect(x.store.summaryCandidates(x.time.now,6).length).toBe(1);
 }finally{x.close();}
});

test("Cloudflare network/5xx failure lowers next batch without consuming post retries",async()=>{
 const x=setup();try{
  const e={...env,AI_API_KEY:"",CLOUDFLARE_ACCOUNT_ID:"0123456789abcdef0123456789abcdef",CLOUDFLARE_API_TOKEN:"fixture-cf"};
  for(let i=0;i<3;i++)x.store.insertPost(post(i));
  let n=0;
  const w=new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:e,now:()=>x.time.now,gate:x.gate,fetchFn:(async(url:any,init:any)=>{
   n++;if(n===1)return new Response("{}",{status:503});return x.fetchFn(url,init);
  }) as unknown as typeof fetch});
  const r=await w.run();expect(r.processed).toBe(2);expect(r.diagnostics?.[0]).toMatchObject({route:"cloudflare",kind:"outage",status:503,detail:"http_5xx"});
  expect(x.store.summaryCandidates(x.time.now).every(c=>c.attempts===0)).toBe(true);
  x.time.now+=300001;expect((await w.run()).accepted).toBe(1);
 }finally{x.close();}
});

test("unknown timeout is not re-submitted immediately to another provider",async()=>{
 const x=setup();try{
  x.store.insertPost(post(0));
  let n=0;
  const w=new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:{...env,GROQ_API_KEY:"fixture-groq"},now:()=>x.time.now,gate:x.gate,fetchFn:(async()=>{
   n++;throw new DOMException("timeout","TimeoutError");
  }) as unknown as typeof fetch});
  const r=await w.run();expect(r.reason).toBe("outage");expect(r.diagnostics?.[0]).toMatchObject({route:"primary",detail:"timeout"});expect(n).toBe(1);
  expect(feed(x.store).items[0]?.analysisState).toBe("pending");
 }finally{x.close();}
});

test("valid Cloudflare siblings persist while missing output waits for single-item processing",async()=>{
 const x=setup();try{
  const e={...env,AI_API_KEY:"",CLOUDFLARE_ACCOUNT_ID:"0123456789abcdef0123456789abcdef",CLOUDFLARE_API_TOKEN:"fixture-cf"};
  for(let i=0;i<2;i++) x.store.insertPost(post(i));
  let first=true;
  const w=new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:e,now:()=>x.time.now,gate:x.gate,fetchFn:(async(url:any,init:any)=>{
   const body=JSON.parse(init.body),items=JSON.parse(body.messages[1].content).items;
   if(first){first=false;const p=items[0],r=fixtures.find(f=>f.text===p.text)!;return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({items:[{postId:p.postId,summaryZh:r.summary,nature:r.nature,basis:p.text}]})}}]}),{status:200});}
   expect(items.length).toBe(1);
   return x.fetchFn(url,init);
  }) as unknown as typeof fetch});
  expect((await w.run()).accepted).toBe(1);
  expect(x.store.summaryCandidates(x.time.now)).toHaveLength(1);
  expect(x.store.summaryCandidates(x.time.now)[0]?.attempts).toBe(0);
  x.time.now+=75000;expect((await w.run()).accepted).toBe(1);
  expect(feed(x.store).items.every(i=>i.analysisState==="ready")).toBe(true);
 }finally{x.close();}
});

test("validation reports bounded categories, never raw evidence or ID values",()=>{
 const p=post(0),c={postId:p.postId,text:p.text,attempts:0};
 const r={postId:p.postId,summaryZh:fixtures[0].summary,nature:"事实陈述",basis:p.text};
 for(const [patch,reason] of [
   [{postId:2135000000000000000},"non_string_id"],[{postId:"bad"},"unknown_id"],
   [{nature:"unknown"},"field_schema"],[{summaryZh:"太短"},"length"],
   [{summaryZh:"美国航天局在帖文中表示发布新的月球影像。https://example.org"},"format"],
   [{summaryZh:"This is a sufficiently long English sentence but not Chinese."},"language"],
   [{basis:""},"evidence_empty"],[{basis:"NASA"},"evidence_length"],
   [{basis:"Something not in the post"},"evidence_not_in_source"],
   [{summaryZh:"美国航天局表示今天发布999张月球影像，原帖未提供相关照片的其他细节。"},"unsupported_number"],
   [{nature:"信息不足",summaryZh:"美国航天局在今天发布了新的月球图片，图片内容与其他报道有关。"},"insufficient_label"],
 ] as const)expect(inspectSummary({...r,...patch},c,"fixture",BASE)).toEqual({ok:false,reason});
});

test("split retry is pinned to rejected ID across restart and new arrivals, good sibling not repeated",async()=>{
 const x=setup();try{
   const e={...env,AI_API_KEY:"",CLOUDFLARE_ACCOUNT_ID:"0123456789abcdef0123456789abcdef",CLOUDFLARE_API_TOKEN:"fixture-cf"};
   x.store.insertPost(post(0));x.store.insertPost(post(1));
   let pass=0;const sent:string[][]=[];
   const f=(async(url:any,init:any)=>{
     const items=JSON.parse(JSON.parse(init.body).messages[1].content).items;
     sent.push(items.map((i:any)=>i.postId));pass++;
     if(pass===1){
       const i=items[0];
       return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({items:[
         {postId:i.postId,summaryZh:fixtures[0].summary,nature:"事实陈述",basis:i.text},
         {postId:items[1].postId,summaryZh:"太短",nature:"预测",basis:items[1].text},
         {postId:123,summaryZh:"invalid"},{postId:"unknown"}
       ]})}}]}),{status:200});
     }
     return x.fetchFn(url,init);
   }) as typeof fetch;
   const mk=()=>new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:e,now:()=>x.time.now,gate:x.gate,fetchFn:f});
   const first=await mk().run();
   expect(first).toMatchObject({accepted:1,reason:"partial",rejections:{length:1,non_string_id:1,unknown_id:1}});
   x.time.now+=75000;
   x.store.insertPost({...post(2),createdAt:new Date(x.time.now).toISOString(),collectedAt:new Date(x.time.now).toISOString()});
   const second=await mk().run();
   expect(second).toMatchObject({accepted:1,reason:"ok",pinnedRetry:true});
   expect(sent).toEqual([[post(0).postId,post(1).postId],[post(1).postId]]);
   expect(feed(x.store).items.filter(i=>i.analysisState==="ready")).toHaveLength(2);
   expect(x.sqlite.query("SELECT COUNT(*) n FROM ai_calls WHERE purpose='x_summary'").get()).toEqual({n:2});
 }finally{x.close();}
});

test("edited pinned source is discarded rather than replayed under stale identity",async()=>{
 const x=setup();try{
   const e={...env,AI_API_KEY:"",CLOUDFLARE_ACCOUNT_ID:"0123456789abcdef0123456789abcdef",CLOUDFLARE_API_TOKEN:"fixture-cf"};
   x.store.insertPost(post(0));x.store.insertPost(post(1));
   x.setHandler(()=>[]);
   const mk=()=>new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:e,now:()=>x.time.now,gate:x.gate,fetchFn:x.fetchFn});
   expect((await mk().run()).rejections).toEqual({missing_id:2});
   x.time.now+=75000;
   x.store.insertPost({...post(0,fixtures[2].text),collectedAt:new Date(x.time.now).toISOString()});
   const second=await mk().run();
   expect(second.pinnedRetry).toBe(true);
   const items=JSON.parse(x.calls[1].messages[1].content).items;
   expect(items).toEqual([{postId:post(1).postId,text:post(1).text}]);
 }finally{x.close();}
});

test("providers with two zero-yield batches lose new-batch priority temporarily; no quota change",async()=>{
 const x=setup();try{
   const e={...env,GROQ_API_KEY:"fixture-groq"};
   const routes:string[]=[];
   for(let i=0;i<32;i++)x.store.insertPost(post(i));
   const f=(async(url:any,init:any)=>{
     routes.push(String(url));
     if(String(url).includes("bigmodel"))return new Response(JSON.stringify({choices:[{message:{content:'{"items":[]}'}}]}),{status:200});
     return x.fetchFn(url,init);
   }) as typeof fetch;
   const mk=()=>new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:e,now:()=>x.time.now,gate:x.gate,fetchFn:f});
   for(let i=0;i<5;i++){await mk().run();x.time.now+=75000;}
   expect(routes.map(r=>r.includes("bigmodel")?"primary":"groq")).toEqual(["primary","groq","primary","groq","groq"]);
   expect(x.sqlite.query("SELECT COUNT(*) n FROM ai_calls WHERE purpose='x_summary'").get()).toEqual({n:5});
 }finally{x.close();}
});

test("X budget identifies hourly versus daily window and returns time remaining without calls",async()=>{
 for(const [n,expected] of [[8,"hour"],[80,"day"]] as const){
   const x=setup();try{
     x.store.insertPost(post(0));
     for(let i=0;i<n;i++)x.sqlite.query("INSERT INTO ai_calls(logical_key,purpose,model,prompt_version,attempt,state,created_at) VALUES(?,'x_summary','fixture','v',1,'failed',?)").run("budget-"+i,expected==="hour"?BASE:BASE-3600000);
     const r=await x.worker.run();
     expect(r).toMatchObject({reason:"x_share_budget",budgetWindow:expected,processed:0,accepted:0});
     expect(r.retryAfterSec).toBeGreaterThan(0);expect(x.calls).toHaveLength(0);
   }finally{x.close();}
 }
});

test("SiliconFlow reuses only matching AI3 key, fixed free model, and never changes news routes",async()=>{
 const x=setup();try{
  const e={...env,AI3_API_KEY:"fixture-silicon",AI3_API_BASE:"https://api.siliconflow.cn/v1/",AI3_MODEL:"zai-org/GLM-5.3-Flash"};
  expect(newsAiRoutes(e)).toEqual(["primary"]);
  expect(xAiProviders(e)).toEqual(["siliconflow"]);
  const requests:any[]=[];
  const f=(async(url:any,init:any)=>{
   requests.push({url:String(url),auth:init.headers.authorization,body:JSON.parse(init.body)});
   if(String(url).includes("bigmodel"))return new Response("{}",{status:429,headers:{"Retry-After":"600"}});
   return x.fetchFn(url,init);
  }) as typeof fetch;
  for(let i=0;i<4;i++)x.store.insertPost(post(i));
  const w=new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:e,now:()=>x.time.now,gate:x.gate,fetchFn:f});
  expect(await w.run()).toMatchObject({route:"siliconflow",accepted:2,processed:2});
  expect(requests[1]).toMatchObject({url:"https://api.siliconflow.cn/v1/chat/completions",auth:"Bearer fixture-silicon",body:{model:"Qwen/Qwen2.5-7B-Instruct",response_format:{type:"json_object"}}});
  expect(requests[1].body.thinking).toBeUndefined();
  expect(requests[1].body.chat_template_kwargs).toBeUndefined();
  expect(feed(x.store).items.filter(i=>i.analysis?.model==="Qwen/Qwen2.5-7B-Instruct")).toHaveLength(2);
  expect(x.sqlite.query("SELECT COUNT(*) n FROM ai_calls WHERE purpose='x_summary'").get()).toEqual({n:2});
 }finally{x.close();}
});

test("SiliconFlow rejects ambiguous AI3 credential ownership and honors explicit disable",()=>{
 const ai3={...env,AI3_API_KEY:"fixture-silicon",AI3_API_BASE:"https://api.siliconflow.cn/v1"};
 for(const base of [undefined,"https://example.com/v1","https://api.siliconflow.cn.evil.test/v1","https://api.siliconflow.com/v1","https://api.siliconflow.cn/v1?x=y"]){
  const e={...ai3,AI3_API_BASE:base};
  expect(xAiProviders(e)).toEqual([]);
  expect(xProviderEnv(e,"siliconflow").AI_API_KEY).toBe("");
 }
 expect(xAiProviders({...ai3,X_AI_SILICONFLOW_ENABLED:"false"})).toEqual([]);
 expect(xAiProviders({...ai3,AI_ENABLED:"false"})).toEqual([]);
 expect(xProviderEnv({...ai3,SILICONFLOW_API_KEY:"dedicated"},"siliconflow").AI_API_KEY).toBe("dedicated");
});

test("SiliconFlow failed item is pinned to same route; Cloudflare batch size remains independent",async()=>{
 const x=setup();try{
  const e={...env,AI_API_KEY:"",AI3_API_KEY:"fixture-silicon",AI3_API_BASE:"https://api.siliconflow.cn/v1",CLOUDFLARE_ACCOUNT_ID:"0123456789abcdef0123456789abcdef",CLOUDFLARE_API_TOKEN:"fixture-cf"};
  const seen:{url:string;ids:string[]}[]=[];
  let first=true;
  const f=(async(url:any,init:any)=>{
   const items=JSON.parse(JSON.parse(init.body).messages[1].content).items;
   seen.push({url:String(url),ids:items.map((i:any)=>i.postId)});
   if(first){
    first=false;const p=items[0],fixture=fixtures.find(f=>f.text===p.text)!;
    return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({items:[{postId:p.postId,summaryZh:fixture.summary,nature:fixture.nature,basis:p.text}]})}}]}),{status:200});
   }
   return x.fetchFn(url,init);
  }) as typeof fetch;
  x.store.setMeta("ai_summary_next_route","siliconflow");
  for(let i=0;i<2;i++)x.store.insertPost(post(i));
  const mk=()=>new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:e,now:()=>x.time.now,gate:x.gate,fetchFn:f});
  expect((await mk().run())).toMatchObject({route:"siliconflow",accepted:1,rejections:{missing_id:1}});
  expect(x.store.getMeta("ai_summary_sf_batch_size")).toBe("1");
  expect(x.store.getMeta("ai_summary_cf_batch_size")).toBeNull();
  x.time.now+=75000;x.store.insertPost({...post(2),createdAt:new Date(x.time.now).toISOString(),collectedAt:new Date(x.time.now).toISOString()});
  expect(await mk().run()).toMatchObject({route:"siliconflow",accepted:1,pinnedRetry:true});
  expect(seen[0]?.ids).toEqual([post(0).postId,post(1).postId]);
  expect(seen[1]?.ids).toEqual([post(1).postId]);
  expect(seen.every(s=>s.url.includes("siliconflow.cn"))).toBe(true);
 }finally{x.close();}
});

test("SiliconFlow 402 pauses free route without paid fallback, preserves original and budgets",async()=>{
 const x=setup();try{
  const e={...env,AI_API_KEY:"",AI3_API_KEY:"fixture-silicon",AI3_API_BASE:"https://api.siliconflow.cn/v1"};
  x.store.insertPost(post(0));let n=0;
  const f=(async(_url:any,init:any)=>{
   n++;expect(JSON.parse(init.body).model).toBe("Qwen/Qwen2.5-7B-Instruct");return new Response("{}",{status:402});
  }) as typeof fetch;
  const mk=()=>new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:e,now:()=>x.time.now,gate:x.gate,fetchFn:f});
  expect(await mk().run()).toMatchObject({reason:"busy",route:"siliconflow",accepted:0,diagnostics:[{route:"siliconflow",kind:"busy",status:402,ms:0}]});
  x.time.now+=3600000;expect((await mk().run()).reason).toBe("busy");
  expect(n).toBe(1);expect(feed(x.store).items[0]?.analysisState).toBe("pending");
  expect(x.sqlite.query("SELECT COUNT(*) n FROM ai_calls WHERE purpose='x_summary'").get()).toEqual({n:1});
 }finally{x.close();}
});

test("SiliconFlow cannot bypass shared hour cap or API disable",async()=>{
 const x=setup();try{
   const e={...env,AI_API_KEY:"",AI3_API_KEY:"fixture-silicon",AI3_API_BASE:"https://api.siliconflow.cn/v1",AI_BUDGET_PER_HOUR:"1"};
   x.store.insertPost(post(0));
   x.sqlite.query("INSERT INTO ai_calls(logical_key,purpose,model,prompt_version,attempt,state,created_at) VALUES('news','selection','fixture','v',1,'ok',?)").run(BASE);
   expect(await new XSummaryWorker({store:x.store,sqlite:x.sqlite,env:e,now:()=>BASE,gate:x.gate,fetchFn:x.fetchFn}).run()).toMatchObject({reason:"budget",accepted:0});
   expect(x.calls).toHaveLength(0);
 }finally{x.close();}
});
