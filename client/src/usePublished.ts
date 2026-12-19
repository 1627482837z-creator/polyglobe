import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { GlobeData } from "./api";
import { mergeStableChannels } from "./stableSnapshot";

type Snapshot = Extract<GlobeData,{unchanged:false}> & {receivedAt?:number};
const page = crypto.randomUUID();

// Full text needs a live lease. Public links have their own bounded lifetime.
export function usePublished(data:Snapshot|undefined, hold=false) {
  const client = useQueryClient();
  const [live,setLive] = useState<string|null>(null);
  // 阅读钉住（2026-12-19）：阅读弹窗打开期间 SSE 新版本只记 pending，
  // 不切 live、不拉新快照，避免快照切换把正在读的条目冲掉；关阅读后
  // 一次性应用。列表在此期间停留在打开时的快照（租约过期仍按时过滤）。
  const holdRef = useRef(hold); holdRef.current = hold;
  const pendingVersion = useRef<string|null>(null);
  // 原子切换（2026-12-19 列表跳动修复）：SSE 新版本先到、快照后到时
  // 不立即 setLive——否则 safe 因版本不匹配失效、held 过滤掉已验证条目，
  // 全球头条条数 16→9→16 反复。等新快照数据到达再同帧切换。
  const pendingLive = useRef<string|null>(null);
  useEffect(()=>{
    if (pendingLive.current && data?.version === pendingLive.current) {
      setLive(pendingLive.current); pendingLive.current = null;
    }
  },[data]);
  useEffect(()=>{
    if (hold || !pendingVersion.current) return;
    const version = pendingVersion.current; pendingVersion.current = null;
    const cache = client.getQueryData<Snapshot>(["globe"]);
    if (version !== "__stale__") {
      if (cache?.version === version) setLive(version);
      else pendingLive.current = version;
    }
    if (cache && cache.version !== version) void client.invalidateQueries({queryKey:["globe"]});
  },[hold,client]);
  const [clock,setClock] = useState(Date.now);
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
        if (holdRef.current) { pendingVersion.current = e.data; return; }
        const cache = client.getQueryData<Snapshot>(["globe"]);
        if (cache && cache.version === e.data) { setLive(e.data); return; }
        pendingLive.current = e.data;
        void client.invalidateQueries({queryKey:["globe"]});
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
  const safe = useMemo(()=>{
    if (!data?.serverTime || !data.receivedAt || (live && live !== data.version)) return;
    const now = data.serverTime + Math.max(clock,Date.now()) - data.receivedAt;
    return {...data,channels:data.channels.map(c=>({...c,items:c.items.filter(a=>{
    if (a.publicationId) return live===data.version && a.readerState==="verified-full" &&
      Date.parse(a.articleVerdictExpiresAt ?? "") > now;
    return /^[a-f0-9]{64}$/.test(a.storyId ?? "") && /^https?:\/\//i.test(a.url) &&
      ["unverified","verified-failed","summary-only","publisher-only"].includes(a.readerState ?? "") &&
      Date.parse(a.previewExpiresAt ?? "") > now;
    })}))};
  },[data,live,clock]);
  const articles = safe?.channels.flatMap(c=>c.items) ?? [];
  const remaining = Math.min(...articles.map(a=>Date.parse((a.publicationId ? a.articleVerdictExpiresAt : a.previewExpiresAt) ?? "")))
    - (data?.serverTime ?? 0) - (Date.now() - (data?.receivedAt ?? 0));
  useEffect(()=>{
    if (!data || !Number.isFinite(remaining)) return;
    const timer = window.setTimeout(()=>{
      setClock(Date.now());
      // 阅读中租约到期只过滤过期条目，不拉新快照打断阅读；关阅读后
      // pending 应用或下一次版本变化会补拉。
      if (holdRef.current) { pendingVersion.current ??= live ?? "__stale__"; return; }
      void client.invalidateQueries({queryKey:["globe"]});
    },Math.max(0,remaining));
    return ()=>window.clearTimeout(timer);
  },[client,data,remaining,live]);
  // 刷新瞬时 0 条修复（2026-12-18）：刷新逐频道落库时 SSE 版本先于
  // 快照到达，safe 因版本不匹配短暂为 undefined；此前前端退回空壳
  // 频道、全显 0 条。改为保留上一份安全快照（按其自身租约过滤过期
  // 条目）直到新版就绪再切换，不用假数据、真空频道仍如实显示。
  const [held,setHeld] = useState<Snapshot|undefined>(undefined);
  useEffect(()=>{ if (safe && remaining>0) setHeld(safe); },[safe,remaining]);
  // 稳定合并：新快照按上一份列表顺序重排，保滚动与可见顺序。
  const prevReturned = useRef<Snapshot|undefined>(undefined);
  const stabilize = (snap: Snapshot): Snapshot => {
    const merged = {...snap, channels: mergeStableChannels(prevReturned.current?.channels, snap.channels)};
    prevReturned.current = merged;
    return merged;
  };
  if (!navigator.onLine) return undefined;
  if (safe && remaining>0) return stabilize(safe);
  if (!held?.serverTime || !held.receivedAt) return undefined;
  const heldNow = held.serverTime + Math.max(clock,Date.now()) - held.receivedAt;
  // 已验证全文仍需 live 租约与版本匹配，保留期不放宽；链接条目按预览租约过滤。
  return stabilize({...held,refreshing:true,channels:held.channels.map(c=>({...c,items:c.items.filter(a=>
    (!a.publicationId || live===held.version) &&
    Date.parse((a.publicationId ? a.articleVerdictExpiresAt : a.previewExpiresAt) ?? "") > heldNow)}))});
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
