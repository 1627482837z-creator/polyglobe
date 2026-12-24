import { useSyncExternalStore } from "react";
import type { XFeedItem } from "./types";

type State = {kind:"loading"} | {kind:"ready";translated:string[]} | {kind:"error";message:string};
const results = new Map<string, State>();
const subscribers = new Set<()=>void>();
function subscribe(fn:()=>void){subscribers.add(fn);return ()=>{subscribers.delete(fn);};}
function setResult(key:string, state:State){
  results.set(key,state);
  if(results.size>150) for(const [old,value] of results) if(value.kind!=="loading" && old!==key){results.delete(old);break;}
  subscribers.forEach(fn=>fn());
}

export default function XPostTranslation({item,targetLang}:{item:XFeedItem;targetLang:string}){
  const lang=targetLang==="en"?"en":"zh-Hans";
  const label=lang==="en"?"英文":"中文";
  // Content is part of the key: edited posts, language changes and switching readers never reuse stale results.
  const key=JSON.stringify([item.postId,item.text,lang]);
  const state=useSyncExternalStore(subscribe,()=>results.get(key),()=>undefined);
  const same=lang==="en"?item.lang?.toLowerCase().startsWith("en"):item.lang?.toLowerCase().startsWith("zh");
  async function translate(){
    if(results.get(key)?.kind==="loading")return;
    setResult(key,{kind:"loading"});
    try {
      const response=await fetch("/api/x/translate",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({postId:item.postId,targetLang:lang})});
      const r=await response.json();
      if(!response.ok||r.ok!==true||!Array.isArray(r.translated)||!r.translated.length||!r.translated.every((p:unknown)=>typeof p==="string"))
        throw new Error(typeof r.error==="string"?r.error:"翻译暂不可用");
      setResult(key,{kind:"ready",translated:r.translated});
    }catch(e){setResult(key,{kind:"error",message:e instanceof Error?e.message:"翻译暂不可用"});}
  }
  if(same)return null;
  return <section className="x-translation" aria-label={label+"原帖翻译"}>
    {state?.kind==="ready"?<>
      <div className="x-ai-heading"><span className="x-ai-label">{label}全文翻译</span><span className="x-ai-meta">机器翻译 · 非事实核验 · 原文保留</span></div>
      {state.translated.map((p,i)=><p className="x-ai-text" key={i}>{p}</p>)}
    </>:<>
      <button type="button" className="x-btn-outline x-translate-btn" disabled={state?.kind==="loading"} onClick={e=>{e.stopPropagation();void translate();}}>
        {state?.kind==="loading"?"翻译中…":state?.kind==="error"?"重试"+label+"翻译":"翻译原帖 · "+label}
      </button>
      {state?.kind==="error"&&<span className="x-ai-meta" role="status">{state.message}</span>}
    </>}
  </section>;
}
