// Offline fixtures only. No writes to the app database or requests to publishers.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NewsItem } from "../server/src/schema";

const dir=mkdtempSync(join(tmpdir(),"verified-first-bench-"));
process.env.DATABASE_PATH=join(dir,"test.db");
process.env.RSS_PROXY_URL="";
process.env.NODE_ENV="test";
process.env.VERIFY_QUEUE_ENABLED="0";
process.env.REFRESH_INTERVAL="disabled";
process.env.PORT="4198";
delete process.env.CLIENT_DEV_URL;
const {runMigrations,sqliteDb:sql}=await import("../server/src/db");
runMigrations();
const {CHANNELS}=await import("../server/src/channels");
const {verifyCandidate,queueChannels,restorePool,readPublished,publicationStats}=await import("../server/src/publications");
const {buildCandidates}=await import("../server/src/verifyQueue");
const {getGlobeData,candidateSnapshot}=await import("../server/src/news");
const {digest}=await import("../server/src/publicationGate");
const serve=process.argv.includes("--preview");
const original=globalThis.fetch;
let requests=0;
const headline=(i:string)=>"Offline verification fixture "+digest(i).slice(0,12);
globalThis.fetch=(async (input:string)=>{
  const u=new URL(input);
  if(u.hostname!=="fixture.example.org") throw Error("External network disabled");
  requests++;
  const title=headline(u.pathname);
  const paragraphs=["alpha","beta","gamma","delta"].map((key,i)=>
    "<p>Test paragraph "+key+". "+ Array.from({length:4},(_,j)=>"Fixture token "+digest(key+i+j)+" for local rendering tests.").join(" ")+"</p>");
  return new Response('<html><head><title>'+title+'</title><meta property="og:site_name" content="Fixture Journal"></head><body><article><h1>'+title+'</h1>'+paragraphs.join("")+"</article></body></html>",{headers:{"content-type":"text/html"}});
}) as unknown as typeof fetch;
async function prepare(n:number){
  const stamp=Date.now();
  for(const [index,ch] of CHANNELS.entries()){
    const items:NewsItem[]=[];
    for(let j=index;j<n;j+=CHANNELS.length){
      const url="https://fixture.example.org/case-"+j;
      items.push({title:headline(new URL(url).pathname),url,canonicalUrl:url,originalUrl:url,
        claimedPublisherUrl:"https://fixture.example.org",source:"Fixture Journal",rank:items.length+1,
        publishedAt:new Date(stamp).toISOString(),publishedAtKind:"exact",urlStatus:"direct"});
    }
    sql.run("INSERT OR REPLACE INTO channel_snapshots(channel_id,items_json,fetched_at) VALUES(?,?,?)",[ch.id,JSON.stringify(items),stamp]);
  }
  restorePool();
  for(const c of buildCandidates(queueChannels(),[],new Map(),stamp).candidates) await verifyCandidate(c);
}
async function sample(fn:()=>unknown, count=40) {
  const times:number[]=[];
  for(let i=0;i<count;i++){
    const start=performance.now();
    JSON.stringify(await fn());
    times.push(performance.now()-start);
  }
  times.sort((a,b)=>a-b);
  return [.5,.95,.99].map(q=>Number(times[Math.ceil(q*count)-1].toFixed(3)));
}
if(serve){
  await prepare(8);
  console.log("fixture snapshot",publicationStats());
  await import("../server/src/index");
}else{
  for(const n of [0,100,526,1052]){
    await prepare(n);
    const before=requests;
    const start=performance.now();
    const g=getGlobeData();
    const bytes=Buffer.byteLength(JSON.stringify(g));
    const cold=performance.now()-start;
    if(g.unchanged)throw Error("missing data");
    const items=g.channels.flatMap(c=>c.items);
    if(items.length!==n) throw Error("unexpected fixture count "+items.length);
    const id=items[0]?.publicationId;
    const baseline=await sample(()=>candidateSnapshot(undefined,{observe:false}));
    const cached=await sample(()=>getGlobeData());
    const since=await sample(()=>getGlobeData(g.version));
    const article=id?await sample(()=>readPublished(id)):null;
    const rebuild=await sample(()=>{sql.run("UPDATE vf_publications SET unread=unread WHERE id=?",[id??""]);return getGlobeData();},12);
    const row={n,bytes,cold,baseline,cached,since,article,rebuild,upstream:requests-before};
    console.log("VF_METRIC",JSON.stringify(row));
  }
  globalThis.fetch=original;
  sql.close();
}
