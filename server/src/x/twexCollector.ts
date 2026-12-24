import { resolveXPollIntervalMs } from "./collector";
import { XStore, X_TECH_ACCOUNTS, X_STALE_WINDOW_MS, type XRunRecord } from "./store";
import { adaptPublicPost } from "./postAdapter";

export const TWEX_POLICY = { dailyCap: 9000, balanceFloor: 2000, emptyLimit: 100 };
const MAX_PAGE_CREDITS = 20 * 15; // 搜索 15 credits/条，空成功也按一条计费
export const TWEX_GROUPS: readonly (readonly string[])[] = [
  ["Reuters","BBCBreaking","AJEnglish","UN","USGS_Quakes"],
  ["AP","BBCWorld","AFP","WHO","NASA"],
  X_TECH_ACCOUNTS.slice(0,5).map(a=>a.handle),
  X_TECH_ACCOUNTS.slice(5).map(a=>a.handle),
] as const;
const NEXT = "next_poll_not_before";
type Reply = { http: number; body: Record<string, unknown>; retryAfter: number; ms: number };
type Options = { apiKey?: string; enabled?: boolean; intervalMs?: number; now?:()=>number; sleep?:(ms:number)=>Promise<void>; fetchFn?:typeof fetch };
const isObj = (v: unknown): v is Record<string,unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

export class TwexCollector {
  readonly apiKey: string;
  readonly enabled: boolean;
  readonly intervalMs: number;
  readonly initialDelayMs: number;
  nextPollAt: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running=false;
  private now:()=>number;
  private sleep:(ms:number)=>Promise<void>;
  private fetchFn:typeof fetch;
  constructor(readonly posts:XStore, readonly ledger:XStore, opts:Options={}) {
    this.apiKey=(opts.apiKey??process.env.TWEXAPI_KEY??"").trim();
    this.enabled=opts.enabled??(process.env.X_COLLECTION_ENABLED!=="false"&&process.env.X_COLLECTION_ENABLED!=="0");
    this.intervalMs=resolveXPollIntervalMs(opts.intervalMs??process.env.X_POLL_INTERVAL_MS);
    this.initialDelayMs=5000;
    this.now=opts.now??Date.now;
    this.sleep=opts.sleep??(ms=>new Promise(r=>setTimeout(r,ms)));
    this.fetchFn=opts.fetchFn??fetch;
  }
  private dueDelay(){
    const a=Date.parse(this.ledger.getMeta(NEXT)??"");
    const b=Date.parse(this.ledger.lastRun()?.finishedAt??"");
    const c=Date.parse(this.posts.lastRun()?.finishedAt??""); // 从 XDataAPI 切换时也遵守冷却
    const shared=Date.parse(this.posts.getMeta(NEXT)??"");
    return Math.max(0,Number.isFinite(a)?a-this.now():0,Number.isFinite(b)?b+this.intervalMs-this.now():0,Number.isFinite(c)?c+this.intervalMs-this.now():0,Number.isFinite(shared)?shared-this.now():0);
  }
  private schedule(ms:number){
    if(this.timer)clearTimeout(this.timer);
    this.nextPollAt=new Date(this.now()+ms).toISOString();
    this.timer=setTimeout(()=>void this.tick(),ms);
    this.timer.unref();
  }
  start(){if(this.enabled&&this.apiKey)this.schedule(Math.max(this.initialDelayMs,this.dueDelay()))}
  stop(){if(this.timer)clearTimeout(this.timer);this.timer=null;this.nextPollAt=null}
  private async call(path:"/balance"|"/twitter/advanced_search/page",body?:unknown):Promise<Reply>{
    const start=Date.now();
    try{
      const r=await this.fetchFn("https://api.twexapi.io"+path,{method:body===undefined?"GET":"POST",headers:{Authorization:"Bearer "+this.apiKey,"Content-Type":"application/json",Accept:"application/json"},body:body===undefined?undefined:JSON.stringify(body),redirect:"error",signal:AbortSignal.timeout(35_000)});
      const data=await r.json().catch(()=>null);
      const retry=Number(r.headers.get("Retry-After"));
      return {http:r.status,body:isObj(data)?data:{},retryAfter:Number.isFinite(retry)&&retry>0?retry*1000:0,ms:Date.now()-start};
    }catch{return {http:0,body:{},retryAfter:0,ms:Date.now()-start}}
  }
  private balanceValue(r:Reply):number|null{
    return r.http===200&&r.body.code===200&&typeof r.body.data==="number"&&Number.isFinite(r.body.data)&&r.body.data>=0?r.body.data:null;
  }
  private record(startedAt:string, fields:Partial<XRunRecord> & {ok:boolean;status:string}){
    this.ledger.recordRun({startedAt,finishedAt:new Date(this.now()).toISOString(),reason:null,items:0,newPosts:0,creditsCharged:0,balanceRemaining:this.ledger.latestBalance(),httpStatus:null,latencyMs:null,cache:null,errorCode:null,errorMessage:null,...fields});
  }
  private async run():Promise<number>{
    const now=this.now(), startedAt=new Date(now).toISOString();
    if(this.ledger.frozenHolds().length || this.ledger.pendingHolds().length){
      // 崩溃时未结算的预留绝不能因重启消失
      for(const h of this.ledger.pendingHolds()) this.ledger.freezeHold(h.id,{at:startedAt,endpoint:"POST /twitter/advanced_search/page",httpStatus:0,creditsCharged:0,balanceRemaining:null,cache:null,items:0,latencyMs:0,note:"restart_charge_unknown"});
      return this.intervalMs;
    }
    if(this.ledger.isAuthPaused())return this.intervalMs;
    const pre=await this.call("/balance");
    const balance=this.balanceValue(pre);
    if(balance===null){
      if(pre.http===401||pre.http===403)this.ledger.markAuthPaused(now);
      this.record(startedAt,{ok:false,status:pre.http===429?"busy":"outage",httpStatus:pre.http,reason:"balance_check_failed",errorCode:"balance_check_failed"});
      return Math.max(this.intervalMs,pre.retryAfter);
    }
    this.ledger.recordZeroCreditCall({at:new Date(this.now()).toISOString(),endpoint:"GET /balance",httpStatus:200,creditsCharged:0,balanceRemaining:balance,cache:null,items:0,latencyMs:pre.ms});
    if(this.ledger.budgetSummary(now).emptyCallsLast24h>=TWEX_POLICY.emptyLimit){
      this.ledger.setMeta("paused_reason","empty_limit");return this.intervalMs;
    }
    const hold=this.ledger.reserveHold(MAX_PAGE_CREDITS,"Twex 搜索最多 20 条",now);
    if(!hold.ok){
      const reason="reason" in hold?hold.reason:"budget_guard";
      this.ledger.setMeta("paused_reason",reason.startsWith("balance_floor")?"balance_floor":reason.startsWith("daily_cap")?"daily_cap":"budget_guard");
      this.record(startedAt,{ok:false,status:"paused",reason});
      return this.intervalMs;
    }
    this.ledger.deleteMeta("paused_reason");
    const savedGroup=Number(this.ledger.getMeta("next_group"));
    const group=Number.isInteger(savedGroup)&&savedGroup>=0&&savedGroup<TWEX_GROUPS.length?savedGroup:0;
    const handles=TWEX_GROUPS[group]!;
    // 常规轮询保留2分钟重叠去重；科技组首次采集回填完整48h，避免早期只回看2h而永久漏帖。
    const backfillKey="backfill48_group_"+group;
    const needsBackfill=group>=2&&this.ledger.getMeta(backfillKey)!=="1";
    const last=Number(this.ledger.getMeta("group_time_"+group));
    const floor=now-X_STALE_WINDOW_MS;
    const since=needsBackfill||!(last>0)?floor:Math.max(floor,last-120000);
    const query="("+handles.map(h=>"from:"+h).join(" OR ")+") -filter:replies -filter:retweets since_time:"+Math.floor(since/1000);
    await this.sleep(6000); // free API 0.2 QPS
    const result=await this.call("/twitter/advanced_search/page",{searchTerms:[query],sortBy:"Latest",next_cursor:""});
    const rows=Array.isArray(result.body.data)?result.body.data:[];
    const entry={at:new Date(this.now()).toISOString(),endpoint:"POST /twitter/advanced_search/page",label:"Twex group "+group,httpStatus:result.http,cache:null,items:rows.length,latencyMs:result.ms};
    if(result.http===0){
      this.ledger.freezeHold(hold.holdId,{...entry,creditsCharged:0,balanceRemaining:null,note:"charge_unknown_timeout"});
      this.record(startedAt,{ok:false,status:"paused",reason:"charge_unknown_timeout"});return this.intervalMs;
    }
    // API 响应没有可靠扣费字段；按真实余额前后对账，不用另一家额度口径。
    await this.sleep(11000);
    const after=await this.call("/balance");
    const end=this.balanceValue(after);
    if(end===null||end>balance||balance-end>MAX_PAGE_CREDITS){
      this.ledger.freezeHold(hold.holdId,{...entry,creditsCharged:end!==null&&end<=balance?balance-end:0,balanceRemaining:end,note:"balance_reconciliation_required"});
      this.record(startedAt,{ok:false,status:"paused",reason:"balance_reconciliation_required"});return Math.max(this.intervalMs,after.retryAfter);
    }
    const charge=balance-end;
    const ok=result.http===200&&result.body.code===200&&Array.isArray(result.body.data)&&rows.length<=20;
    this.ledger.settleHold(hold.holdId,{...entry,creditsCharged:charge,balanceRemaining:end,emptyResult:ok&&rows.length===0,note:ok?"balance_reconciled":"provider_error"});
    if(!ok){
      if(result.http===401||result.http===403)this.ledger.markAuthPaused(now);
      this.record(startedAt,{ok:false,status:result.http===429?"busy":"outage",reason:"twex_request_failed",httpStatus:result.http,creditsCharged:charge,balanceRemaining:end});
      return Math.max(this.intervalMs,result.retryAfter);
    }
    let added=0,rejected=0;
    for(const raw of rows){
      const a=adaptPublicPost("twexapi",raw,handles,this.now());
      if(!a){rejected++;continue}
      const existing=this.posts.getAccount(a.post.authorHandle);
      if(existing?.userId&&existing.userId!==a.authorId){rejected++;continue}
      if(!existing?.userId)this.posts.upsertAccount({id:a.authorId,handle:a.post.authorHandle,name:a.post.authorName??a.post.authorHandle,verified:a.post.authorVerified,collectedAt:a.post.collectedAt});
      this.posts.updateAccountAvatar(a.post.authorHandle,a.authorId,a.avatarUrl,Date.parse(a.post.collectedAt));
      if(this.posts.insertPost(a.post))added++;
    }
    // 只保证最新结果抽样而非全量；有下一页时不假装完整抓取。
    this.ledger.setMeta("next_group",String((group+1)%TWEX_GROUPS.length));
    this.ledger.setMeta("group_time_"+group,String(now));
    if(needsBackfill)this.ledger.setMeta(backfillKey,"1");
    this.record(startedAt,{ok:rejected===0,status:rejected===0?"ok":"degraded",reason:rejected?"identity_or_schema_rejected":null,items:rows.length,newPosts:added,creditsCharged:charge,balanceRemaining:end,httpStatus:result.http,latencyMs:result.ms});
    console.log(`[x] Twex poll group=${group} items=${rows.length} new=${added} rejected=${rejected} credits=${charge} balance=${end} sampled=${Boolean(result.body.has_next_page)} backfill=${needsBackfill}`);
    return this.intervalMs;
  }
  private persistNext(delayMs:number){
    const at=new Date(this.now()+delayMs).toISOString();
    this.ledger.setMeta(NEXT,at);
    // 共用仅冷却时间，余额和游标始终隔离；手动切回 XDataAPI 同样不会马上重复拉取。
    const old=Date.parse(this.posts.getMeta(NEXT)??"");
    if(!Number.isFinite(old)||old<this.now()+delayMs)this.posts.setMeta(NEXT,at);
  }
  async tick(){
    if(this.running||!this.enabled||!this.apiKey)return;
    const wait=this.dueDelay();
    if(wait>0){this.schedule(wait);return}
    this.running=true;
    try{
      this.persistNext(this.intervalMs);
      const delay=Math.max(this.intervalMs,await this.run());
      this.persistNext(delay);
      this.schedule(delay);
    }catch{
      console.error("[x] Twex collector failed; preserving ledger hold");
      this.schedule(this.intervalMs);
    }finally{this.running=false}
  }
}
