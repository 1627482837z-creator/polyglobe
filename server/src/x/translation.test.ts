import { test, expect } from "bun:test";
import { XTranslationService } from "./translation";
import type { StoredXPost } from "./store";

const post = {postId:"2135945131945603564",text:"Hello world.\nSecond paragraph.",url:"https://x.com/WHO/status/2135945131945603564",lang:"en"} as StoredXPost;
const translate = async (_url:string,_paragraphs:string[],_target:string,_source?:string)=>({ok:true,translated:["你好世界。","第二段。"],fromCache:false,provider:"google"});
test("X translation only accepts visible post ID, and passes actual server text, never arbitrary request text",async()=>{
 const calls:any[]=[];
 const service=new XTranslationService(async (...args)=>{calls.push(args);return translate(...args);});
 const store={queryRecentPosts:()=>[post]};
 expect((await service.run(store,{postId:"not-id",targetLang:"zh-Hans"})).status).toBe(400);
 expect((await service.run(store,{postId:"123",targetLang:"zh-Hans"})).status).toBe(404);
 expect((await service.run(store,{postId:post.postId,targetLang:"fr"})).status).toBe(400);
 const r=await service.run(store,{postId:post.postId,targetLang:"zh-Hans",text:"fake text",url:"http://localhost"});
 expect(r.status).toBe(200);expect(r.body.translated).toEqual(["你好世界。","第二段。"]);
 expect(calls).toEqual([[post.url,["Hello world.","Second paragraph."],"zh-Hans","en"]]);
});
test("X translation deduplicates concurrent same post and refuses other requests while running",async()=>{
 let complete!:()=>void; const hold=new Promise<void>(r=>{complete=r;});let calls=0;
 const service=new XTranslationService(async (...args)=>{calls++;await hold;return translate(...args);});
 const other={...post,postId:"123"},store={queryRecentPosts:()=>[post,other]};
 const a=service.run(store,{postId:post.postId,targetLang:"zh-Hans"});
 const b=service.run(store,{postId:post.postId,targetLang:"zh-Hans"});
 expect((await service.run(store,{postId:other.postId,targetLang:"zh-Hans"})).status).toBe(429);
 complete();expect((await a).status).toBe(200);expect((await b).status).toBe(200);expect(calls).toBe(1);
 expect((await service.run(store,{postId:post.postId,targetLang:"zh-Hans"})).status).toBe(429);
});
test("failed/untranslated or stale results never become a successful translation",async()=>{
 const store={queryRecentPosts:()=>[post]};
 for(const provider of ["none","google"]){
  const service=new XTranslationService(async()=>({ok:provider==="none",translated:[post.text],fromCache:false,provider}));
  expect((await service.run(store,{postId:post.postId,targetLang:"zh-Hans"})).body.ok).toBe(false);
 }
 let current=post;
 const service=new XTranslationService(async (...args)=>{current={...post,text:"changed"};return translate(...args);});
 expect((await service.run({queryRecentPosts:()=>[current]},{postId:post.postId,targetLang:"zh-Hans"})).status).toBe(409);
});
