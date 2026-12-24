import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { XStore,buildXFeedPayload } from "./store";
import { normalizeXAvatar } from "./avatar";

const one="https://pbs.twimg.com/profile_images/123/first_normal.jpg";
const two="https://pbs.twimg.com/profile_images/456/second_bigger.png";
test("only public HTTPS X CDN profile-image paths are accepted",()=>{
  expect(normalizeXAvatar(one)).toBe(one);
  expect(normalizeXAvatar("https://pbs.twimg.com/sticky/default_profile_images/default_profile_normal.png")).not.toBeNull();
  for(const bad of ["http://pbs.twimg.com/profile_images/123/a.png","https://pbs.twimg.com.evil.example/profile_images/123/a.png","https://evil.example/profile_images/123/a.png","https://evil.example@pbs.twimg.com/profile_images/123/a.png","https://pbs.twimg.com:444/profile_images/123/a.png","https://pbs.twimg.com/media/a.png","https://pbs.twimg.com/profile_images/123/a.svg","https://pbs.twimg.com/profile_images/123/a.png?token=secret","https://127.0.0.1/a.png","data:image/png;base64,AA","javascript:alert(1)",null,{}])expect(normalizeXAvatar(bad)).toBeNull();
});
test("existing x.db migrates in place and old articles share latest matching avatar; no ID swaps or stale overwrite",()=>{
  const dir=mkdtempSync(join(tmpdir(),"avatar-test-")),path=join(dir,"x.db");
  try {
    const db=new Database(path);
    db.exec("CREATE TABLE x_accounts (handle TEXT PRIMARY KEY,user_id TEXT,name TEXT,verified INTEGER NOT NULL DEFAULT 0,followers INTEGER,collected_at TEXT); INSERT INTO x_accounts (handle,user_id,name,verified) VALUES ('Reuters','123','Reuters',1)");
    db.close();
    let store=new XStore(path);
    const now=Date.parse("2026-12-24T07:00:00Z"),at=new Date(now).toISOString();
    store.insertPost({postId:"1",authorHandle:"Reuters",authorName:"Reuters",authorVerified:true,text:"Fixture",url:"https://x.com/Reuters/status/1",lang:"en",createdAt:at,collectedAt:at,firstSeenAt:at,ingestLagMs:0,tier:1,countryCodes:[],countryConfidence:"none",likes:null,retweets:null,replies:null,quotes:null,views:null,isRetweet:false,isQuote:false,isReply:false});
    expect(store.getAccount("Reuters")?.avatarUrl).toBeNull();
    expect(store.updateAccountAvatar("Reuters","999",one,now)).toBe(false);
    expect(store.updateAccountAvatar("reuters","123",one,now)).toBe(true);
    expect(store.updateAccountAvatar("Reuters","123",two,now-1)).toBe(false);
    expect(store.updateAccountAvatar("Reuters","123",null,now+1)).toBe(false);
    expect(store.getAccount("Reuters")?.avatarUrl).toBe(one);
    expect(store.updateAccountAvatar("Reuters","123",two,now+1)).toBe(true);
    store.upsertAccount({handle:"Reuters",id:"123",name:"Reuters"});
    store.close();store=new XStore(path);
    const out=buildXFeedPayload(store,{configured:true,intervalMs:1800000,nextPollAt:null,nowMs:now,provider:"twexapi"});
    expect(out.items[0]?.authorAvatarUrl).toBe(two);
    expect(out.accounts.find(a=>a.handle==="Reuters")?.avatarUrl).toBe(two);
    expect(out.accounts.find(a=>a.handle==="OpenAI")?.avatarUrl).toBeNull();
    expect(store.countPosts()).toBe(1);
    store.upsertAccount({handle:"Reuters",id:"456",name:"Reuters"});
    expect(store.getAccount("Reuters")?.avatarUrl).toBeNull();
    store.close();
  } finally {rmSync(dir,{recursive:true,force:true})}
});
