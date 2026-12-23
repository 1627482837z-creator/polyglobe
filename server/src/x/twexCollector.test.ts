import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { XStore, buildXFeedPayload } from "./store";
import { adaptPublicPost } from "./postAdapter";
import { TwexCollector, TWEX_POLICY } from "./twexCollector";
const folders:string[]=[];
const now=Date.parse("2026-12-23T14:20:00Z");
const tweet=(changes:Record<string,unknown>={})=>({tweet_id:"2135740986428944586",id:"2135740986428944586",full_text:"News from Pakistan",created_at_datetime:"2026-12-23T14:15:05Z",user:{id:"1234",screen_name:"Reuters",name:"Reuters",is_verified:true},favorite_count:4,view_count:"21",...changes});
function stores(){
 const dir=mkdtempSync(join(tmpdir(),"twex-test-"));folders.push(dir);
 return {posts:new XStore(join(dir,"x.db")),ledger:new XStore(join(dir,"twex.db"),TWEX_POLICY)}
}
afterEach(()=>{for(const d of folders.splice(0))rmSync(d,{recursive:true,force:true})})
const response=(data:unknown,status=200)=>new Response(JSON.stringify(data),{status});
describe("统一 XPost（供应商输入边界）",()=>{
 test("Twex 保留字符串ID、原帖链接和正文地理信息；拒绝错账号及未来数据",()=>{
  const a=adaptPublicPost("twexapi",tweet(),["Reuters"],now)!;
  expect(a.post.postId).toBe("2135740986428944586");
  expect(a.post.url).toBe("https://x.com/Reuters/status/2135740986428944586");
  expect(a.post.countryCodes).toEqual(["PAK"]);
  expect(a.post.views).toBe(21);
  expect(a.post.collectedAt).toBe(new Date(now).toISOString());
  expect(adaptPublicPost("twexapi",tweet(),["NASA"],now)).toBeNull();
  expect(adaptPublicPost("twexapi",tweet({tweet_id:2135740986428944586}),["Reuters"],now)).toBeNull();
  expect(adaptPublicPost("twexapi",tweet({created_at_datetime:"2026-12-24T00:00:00Z"}),["Reuters"],now)).toBeNull();
  expect(adaptPublicPost("twexapi",tweet({is_paid_promotion:true}),["Reuters"],now)).toBeNull();
 });
 test("XFeedAPI 同一正文映射为同一 ID，未知指标保持 null",()=>{
  const a=adaptPublicPost("xfeedapi",{id:"2135740986428944586",text:"News from Pakistan",createdAt:"2026-12-23T14:15:05Z",author:{id:"1234",userName:"Reuters",name:"Reuters",isBlueVerified:true}},["Reuters"],now)!;
  const b=adaptPublicPost("twexapi",tweet(),["Reuters"],now)!;
  const {posts,ledger}=stores();
  expect(posts.insertPost(a.post)).toBe(true);
  expect(posts.insertPost(b.post)).toBe(false);
  expect(a.post.views).toBeNull();
  expect(posts.countPosts()).toBe(1);
  posts.close();ledger.close();
 });
});
describe("Twex 独立账本",()=>{
 test("只一轮按真实余额结算，重启不重复，下一轮换组；原 XData 账本不变",async()=>{
  const {posts,ledger}=stores();
  let clock=now, n=0;
  const bodies:any[]=[];
  const fetchFn=(async(input:any,init?:any)=>{
   n++;const path=new URL(String(input)).pathname;
   if(path==="/balance")return response({code:200,data:n===1?20000:n===3?19985:n===4?19985:19970});
   bodies.push(JSON.parse(String(init.body)));
   return response({code:200,data:n===2?[tweet()]:[],has_next_page:true});
  }) as unknown as typeof fetch;
  const first=new TwexCollector(posts,ledger,{apiKey:"test",enabled:true,now:()=>clock,sleep:async()=>{},fetchFn});
  await first.tick();
  expect(n).toBe(3);
  expect(posts.countPosts()).toBe(1);
  expect(ledger.budgetSummary(now).dailySpent).toBe(15);
  expect(posts.budgetSummary(now).dailySpent).toBe(0);
  const payload=buildXFeedPayload(posts,{configured:true,intervalMs:1800000,nextPollAt:first.nextPollAt,provider:"twexapi",ledgerStore:ledger,nowMs:now});
  expect(payload.provider).toBe("twexapi");
  expect(payload.budget.dailyCap).toBe(9000);
  expect(payload.items[0]?.postId).toBe("2135740986428944586");
  first.stop();
  const second=new TwexCollector(posts,ledger,{apiKey:"test",enabled:true,now:()=>clock,sleep:async()=>{},fetchFn});
  clock+=60000;await second.tick();expect(n).toBe(3);
  clock=now+1800000;await second.tick();
  expect(n).toBe(6);
  expect(bodies[0].searchTerms[0]).toContain("from:Reuters");
  expect(bodies[1].searchTerms[0]).toContain("from:AP");
  expect(ledger.budgetSummary(clock).dailySpent).toBe(30);
  expect(posts.countPosts()).toBe(1);
  second.stop();posts.close();ledger.close();
 });
 test("余额不足停止，只查免费余额；不动 XDataAPI 账本",async()=>{
  const {posts,ledger}=stores();let n=0;
  const c=new TwexCollector(posts,ledger,{apiKey:"test",enabled:true,now:()=>now,sleep:async()=>{},fetchFn:(async()=>{n++;return response({code:200,data:2150})}) as unknown as typeof fetch});
  await c.tick();expect(n).toBe(1);expect(ledger.getMeta("paused_reason")).toBe("balance_floor");expect(posts.countPosts()).toBe(0);
  c.stop();posts.close();ledger.close();
 });
 test("对账失败冻结，不写正文，也不重试",async()=>{
  const {posts,ledger}=stores();let n=0;
  const c=new TwexCollector(posts,ledger,{apiKey:"test",enabled:true,now:()=>now,sleep:async()=>{},fetchFn:(async()=>{n++;return n===1?response({code:200,data:20000}):n===2?response({code:200,data:[tweet()]}):response({},503)}) as unknown as typeof fetch});
  await c.tick();expect(n).toBe(3);expect(ledger.frozenHolds()).toHaveLength(1);expect(posts.countPosts()).toBe(0);
  c.stop();posts.close();ledger.close();
 });
});
