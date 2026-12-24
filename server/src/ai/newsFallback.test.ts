import {test,expect} from "bun:test";
import {Database} from "bun:sqlite";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {z} from "zod";
import {aiChatJson,newsChatJson,loadCircuit} from "./llm";
import {newsAiRoutes} from "./config";
import {selectionModelStatus} from "./selection";
import {AiGate} from "./gate";
const base={AI_API_KEY:"fixture-glm",GROQ_API_KEY:"fixture-groq",OPENROUTER_API_KEY:"fixture-router",CLOUDFLARE_API_TOKEN:"fixture-cf",CLOUDFLARE_ACCOUNT_ID:"a".repeat(32),AI_MIN_INTERVAL_MS:"0",AI_BUDGET_PER_MINUTE:"4",AI_BUDGET_PER_HOUR:"20",AI_BUDGET_PER_DAY:"200"};
const now=()=>Date.parse("2026-12-24T07:00:00Z");
function mem(){const sqlite=new Database(":memory:");sqlite.exec(readFileSync(join(import.meta.dir,"../../../drizzle/0022_ai_intel.sql"),"utf8"));return sqlite;}
const opts={purpose:"selection",promptVersion:"test",identity:"public metadata",system:"test",user:"public title",schema:z.object({items:z.array(z.string())})};
const response=()=>new Response(JSON.stringify({choices:[{message:{content:'{"items":["ok"]}'},finish_reason:"stop"}]}),{status:200});
test("primary 429 moves to configured news fallback and uses its credential, independent circuit and shared receipts",async()=>{
 const sqlite=mem();try{
  const seen:any[]=[];
  const fetchFn=(async (url:any,init:any)=>{seen.push({url:String(url),key:init.headers.authorization});return seen.length===1?new Response("{}",{status:429,headers:{"Retry-After":"60"}}):response();}) as typeof fetch;
  const dep={sqlite,env:base,now,fetchFn,gate:new AiGate({maxConcurrency:1,minIntervalMs:0})};
  const r=await newsChatJson(opts,dep);
  expect(r.ok).toBe(true);expect(r.ok&&r.model).toBe("qwen/qwen3.8-27b");
  expect(seen).toEqual([{url:"https://open.bigmodel.cn/api/paas/v4/chat/completions",key:"Bearer fixture-glm"},{url:"https://api.groq.com/openai/v1/chat/completions",key:"Bearer fixture-groq"}]);
  expect(loadCircuit(sqlite).busyUntil).toBeGreaterThan(now());
  expect(loadCircuit(sqlite,"x:groq").busyUntil).toBe(0);
  expect(selectionModelStatus(sqlite,base,now())).toEqual({state:"ok",route:"groq"});
  expect(sqlite.query("SELECT COUNT(*) n FROM ai_calls").get()).toEqual({n:2});
 }finally{sqlite.close();}
});
test("never bypass global quota, provider refusal, timeout, or invalid response",async()=>{
 for(const mode of ["budget","refusal","timeout","invalid"]){
  const sqlite=mem();try{
   let calls=0;const fetchFn=(async()=>{calls++;if(mode==="timeout")throw new DOMException("timeout","TimeoutError");if(mode==="refusal")return new Response("{}",{status:403});if(mode==="invalid")return new Response(JSON.stringify({choices:[{message:{content:"not json"}}]}),{status:200});return new Response("{}",{status:429});}) as typeof fetch;
   const env={...base,AI_BUDGET_PER_MINUTE:mode==="budget"?"1":"4"};
   const r=await newsChatJson(opts,{sqlite,env,now,fetchFn,gate:new AiGate({maxConcurrency:1,minIntervalMs:0})});
   expect(r.ok).toBe(false);expect(calls).toBe(1);
  }finally{sqlite.close();}
 }
});
test("backup-only supports news public metadata, opt-out and master off preserved, private purpose rejected",async()=>{
 const sqlite=mem();try{
  expect(newsAiRoutes({...base,AI_ENABLED:"false"})).toEqual([]);
  expect(newsAiRoutes({...base,AI_NEWS_FALLBACK_ENABLED:"false"})).toEqual(["primary"]);
  const env={...base,AI_API_KEY:"",GROQ_API_KEY:"",OPENROUTER_API_KEY:"fixture-router"};
  const seen:any[]=[];const fetchFn=(async(url:any,init:any)=>{seen.push({url,body:JSON.parse(init.body)});return response();}) as typeof fetch;
  const deps={sqlite,env,now,fetchFn,gate:new AiGate({maxConcurrency:1,minIntervalMs:0})};
  expect((await newsChatJson({...opts,purpose:"group_pair"},deps)).ok).toBe(true);
  expect(seen[0].body.provider).toEqual({max_price:{prompt:0,completion:0,request:0},require_parameters:true});
  await expect(newsChatJson({...opts,purpose:"private_reader"},deps)).rejects.toThrow();
  await expect(aiChatJson(opts,deps,"groq")).rejects.toThrow();
  expect(seen.length).toBe(1);
 }finally{sqlite.close();}
});
