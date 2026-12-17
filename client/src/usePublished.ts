import { useEffect, useLayoutEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { GlobeData } from "./api";

type Snapshot = Extract<GlobeData,{unchanged:false}> & {receivedAt?:number};
const page = crypto.randomUUID();

// Never use a mixed legacy snapshot, even briefly during a rolling restart.
export function usePublished(data:Snapshot|undefined) {
  const client = useQueryClient();
  const [live,setLive] = useState<string|null>(null);
  const [expired,setExpired] = useState("");
  useLayoutEffect(()=>{
    let timer:number;
    let current: EventSource | null = null;
    const revoke = ()=>{
      window.clearTimeout(timer);
      current?.close();
      current = null;
      setLive(null);
    };
    const resume = ()=>{
      revoke();
      if (!navigator.onLine || document.hidden) return;
      const events = new EventSource("/api/publication-events");
      current = events;
      // Only this connection's first valid revision can make a cached
      // snapshot visible. Ignore late messages from a disconnected stream.
      events.onmessage = e=>{
        if (current !== events || !navigator.onLine || document.hidden) return;
        window.clearTimeout(timer);
        timer = window.setTimeout(resume,35000);
        setLive(e.data);
        const cache = client.getQueryData<Snapshot>(["globe"]);
        if (cache && cache.version !== e.data) void client.invalidateQueries({queryKey:["globe"]});
      };
      events.onerror = ()=>{
        if (current !== events) return;
        revoke();
        timer = window.setTimeout(resume,1500);
      };
    };
    window.addEventListener("offline",revoke);
    window.addEventListener("online",resume);
    document.addEventListener("visibilitychange",resume);
    resume();
    return ()=>{
      window.clearTimeout(timer);
      current?.close();
      current = null;
      window.removeEventListener("offline",revoke);
      window.removeEventListener("online",resume);
      document.removeEventListener("visibilitychange",resume);
    };
  },[client]);
  const articles = data?.channels.flatMap(c=>c.items) ?? [];
  const remaining = Math.min(...articles.map(a=>Date.parse(a.articleVerdictExpiresAt ?? "")))
    - (data?.serverTime ?? 0) - (Date.now() - (data?.receivedAt ?? 0));
  useEffect(()=>{
    if (!data || !Number.isFinite(remaining)) return;
    const timer = window.setTimeout(()=>{
      setExpired(data.version);
      void client.invalidateQueries({queryKey:["globe"]});
    },Math.max(0,remaining));
    return ()=>window.clearTimeout(timer);
  },[client,data,remaining]);
  if (!navigator.onLine || !data || !data.serverTime || !live || live !== data.version ||
      expired === data.version || !(remaining>0) ||
      articles.some(a=>!a.publicationId || a.readerState!=="verified-full")) return undefined;
  return data;
}

// One anonymous impression per publication and page, only when visible.
export function useExposures(version?:string) {
  useEffect(()=>{
    if (!version || typeof IntersectionObserver==="undefined") return;
    const sent = new Set<string>();
    const observer = new IntersectionObserver(entries=>{
      if (document.hidden) return;
      const ids:string[]=[];
      for(const entry of entries) {
        const id = entry.target.getAttribute("data-publication");
        if (!entry.isIntersecting || entry.intersectionRatio < .5 || !id || sent.has(id)) continue;
        const box = entry.intersectionRect;
        const hit = document.elementFromPoint(box.left+box.width/2,box.top+box.height/2);
        if(!hit || !entry.target.contains(hit)) continue;
        ids.push(id);
        sent.add(id);
      }
      if(ids.length) void fetch("/api/exposure",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({page,ids})}).catch(()=>{});
    },{threshold:[.5]});
    const scan = ()=>document.querySelectorAll("[data-publication]").forEach(n=>observer.observe(n));
    const changes = new MutationObserver(scan);
    changes.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:["data-publication"]});
    scan();
    const resume = ()=>{observer.disconnect();scan();};
    document.addEventListener("visibilitychange",resume);
    return ()=>{observer.disconnect();changes.disconnect();document.removeEventListener("visibilitychange",resume);};
  },[version]);
}
