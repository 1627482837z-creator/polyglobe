import { isPublisherOnly } from "./domainAliases";
import { auditBodies, readPublished, exposure, publicationStats, restorePool, prunePublications, queueChannels, markPublishedRead, recordUserVerification } from "./publications";
import { SUPPORTED_LANGS, UnsupportedLanguageError, translateArticle, translateTitles, validateArticleTranslateInput } from "./translate";
import { getSourceHealth } from "./directSources";
import { fetchArticle, ArticleError } from "./article";
import { truncateForReading } from "./readerTruncate";
import { sameArticleUrl } from "./articleUrl";
import { createReadingLeases, findSnapshotMember, pickReadUrl, NO_DIRECT_URL } from "./translateMembership";
import type { ChannelPayload } from "./news";

import { existsSync } from "node:fs";
import { join } from "node:path";



import { getCurrentsShadowComparison } from "./currents";
import { CHANNELS, CHANNEL_MAP } from "./channels";
import { db, sqliteDb } from "./db";
import { enrichHotTopics, getHotTopics, recordView } from "./hot";

import { readerHealth } from "./readerHealth";
import { explainEnabled, judgeEligibility, selectFocusEvents } from "./explain";
import { generateExplanation, persistExplanation } from "./explainGenerate";
import { computeObjectiveSignals } from "./explainSignals";

import { getGlobeData, loadSeedSnapshot, refreshNews, hasAnySnapshot, isRefreshing, maybeRefreshOnEntry, recoveryPlan } from "./news";
import { effectiveNow, freezeMarker, isFrozen } from "./freeze";
import { normalizeUrl } from "./rss";
import { scanVerifyQueue, setVerifySnapshotProvider, startVerifyQueue, verifyQueue } from "./verifyQueue";
import { describeProxy, resolveProxyConfig } from "./rss";

import { getIssPosition, refreshTleCache } from "./tle";

import { dbFileExists, runMigrations } from "./db";
import { admin1Text, geoDetailTile, geoMeta, validTileCoords } from "./geo";
import { getXFeedPayload, getXStatusPayload, translateXPost, initXModule, startXCollector, startXSummaryWorker } from "./x";
import { buildSelectionResponse, kickSelectionJob, liveKeysOf } from "./ai/selection";
import { buildHotResponse, kickGroupingJob, type HotSnapshotChannel } from "./ai/grouping";
import { buildBriefingResponse, type BriefingSnapshotChannel } from "./ai/briefing";

const PORT = Number(process.env.PORT ?? 3000);
const CLIENT_DIST = join(process.cwd(), "client", "dist");
const CLIENT_DEV_URL = process.env.CLIENT_DEV_URL; // 开发模式：代理到 Vite

runMigrations();
// X 实时动态使用独立 x.db；初始化失败只影响 X 面板，不影响主站
initXModule();

// Diagnostics must not cause a refresh, add observation rows or trigger probes.
async function readHealthSnapshot() {
  const snapshot = await getGlobeData();
  if (snapshot.unchanged) throw new Error("缺少新闻快照");
  return { asOf: snapshot.asOf, generatedAt: new Date().toISOString(), ...readerHealth(snapshot.channels) };
}
const currentReaderHealth = readHealthSnapshot;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json",
  ".webp": "image/webp",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Cache-Control":"no-store", "Content-Type": "application/json; charset=utf-8" },
  });
}

async function serveStatic(pathname: string): Promise<Response | null> {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\//, "");
  if (rel.includes("..")) return null;
  const file = Bun.file(join(CLIENT_DIST, rel));
  if (await file.exists()) {
    const ext = rel.slice(rel.lastIndexOf("."));
    // 首开修复：此前静态文件无缓存头，纹理/bundle 每次首开都可能重下。
    // 带 hash 的 assets 不可变长缓存；地球纹理/瓦片用版本 query 失效，缓存一周；
    // index.html 不缓存，保证拿到最新 bundle 引用。
    const cache =
      rel === "index.html"
        ? "no-cache"
        : rel.startsWith("assets/")
          ? "public, max-age=31536000, immutable"
          : rel.startsWith("earth") || rel.startsWith("tiles/")
            ? "public, max-age=604800, immutable"
            : "public, max-age=3600";
    return new Response(file, {
      headers: { "Content-Type": MIME[ext] ?? "application/octet-stream", "Cache-Control": cache },
    });
  }
  // SPA 回退：未知路径返回 index.html（前端路由用）
  const index = Bun.file(join(CLIENT_DIST, "index.html"));
  if (await index.exists()) {
    return new Response(index, {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }
  return null;
}

async function proxyToVite(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const target = `${CLIENT_DEV_URL}${url.pathname}${url.search}`;
  const res = await fetch(target, {
    method: req.method,
    headers: req.headers,
    body:
      req.method === "GET" || req.method === "HEAD"
        ? undefined
        : await req.arrayBuffer(),
  });
  return new Response(res.body, { status: res.status, headers: res.headers });
}

const verifyQueueStatusHits = new Map<string, number>();
// EventSource carries revision hashes only. One shared poll regardless of client count.
const watchers = new Set<ReadableStreamDefaultController<Uint8Array>>();
const encoder = new TextEncoder();
function publicationStream() {
  let handle: ReadableStreamDefaultController<Uint8Array>;
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      handle = controller;
      controller.enqueue(encoder.encode("data: "+snapshot().version+"\n\n"));
      watchers.add(controller);
    },
    cancel(){ watchers.delete(handle); },
  }), {headers:{"Content-Type":"text/event-stream","Cache-Control":"no-store","X-Accel-Buffering":"no"}});
}
let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
let recoveryState: {channels:string[];attempt:number;nextAt:string|null} | null = null;
function afterRefresh(result: Awaited<ReturnType<typeof refreshNews>>, attempt=0) {
  if (result.shared) return;
  clearTimeout(recoveryTimer);
  void scanVerifyQueue().catch(console.error);
  // B2/B3：刷新完成后在后台跑 AI 精选与事件聚簇（不 await、不阻塞刷新响应；测试/关刷新时不触发）
  kickSelectionJob();
  kickGroupingJob();
  const plan = recoveryPlan(result.failed,attempt);
  recoveryState = result.failed.length ? {channels:result.failed.map(f=>f.id),attempt,
    nextAt:plan ? new Date(Date.now()+plan.delayMs).toISOString() : null} : null;
  if (!plan || process.env.NODE_ENV==="test" || process.env.ENTRY_REFRESH==="off") {
    if (recoveryState) recoveryState.nextAt=null;
    return;
  }
  console.warn("[news] 失败频道待重试",recoveryState);
  recoveryTimer=setTimeout(()=>{
    if (isRefreshing()) return;
    void refreshNews(plan.ids).then(r=>afterRefresh(r,attempt+1)).catch(console.error);
  },plan.delayMs);
  recoveryTimer.unref();
}
let revision = "", sent = 0;
setInterval(()=>{
  if (!watchers.size) return;
  let next = "unavailable";
  try { next = snapshot().version; } catch { /* revoke the client lease */ }
  if (revision === next && Date.now()-sent<15000) return;
  revision = next;
  sent = Date.now();
  const bytes = encoder.encode("data: "+revision+"\n\n");
  for (const w of watchers) {
    try { w.enqueue(bytes); } catch { watchers.delete(w); }
  }
},2000).unref();

function snapshot() {
  const g = getGlobeData();
  if (g.unchanged) throw Error("missing snapshot");
  return g;
}
function member(id: string) {
  return snapshot().channels.flatMap(c=>c.items).find(i=>i.publicationId===id);
}
function visibleTopics(channels:ChannelPayload[]) {
  const map = new Map(channels.flatMap(c=>c.items.map(i=>[c.id+"|"+normalizeUrl(i.url),i] as const)));
  return getHotTopics(db,Date.now(),(channel,url,title,source)=>{
    const it = map.get(channel+"|"+url);
    return !!it && it.title===title && (source===undefined || it.source===source);
  });
}
const unavailable = () => json({error:"此报道已下线或尚未通过验证。"},404);
// 404 区分真实原因（2026-12-19）：不在当前列表/标识无效/租约过期/无直连
// 链接分别报错，不再一律“已下线”误导排查。code 供前端与日志识别。
const unavailableReason = (code: string, message: string) => json({error:message, code},404);
// 阅读租约：打开文章成功时登记条目，阅读期间快照切换/轮换仍可翻译。
const readingLeases = createReadingLeases();
let lastPriorityScan = 0;
const server = Bun.serve({
  port: PORT,
  ...(process.env.NODE_ENV === "test" ? {hostname:"127.0.0.1"} : {}),
  // 新闻刷新 / TLE 拉取 / 翻译批量都可能超过 10 秒：默认 idleTimeout=10 会掐断请求
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url);
    const { pathname } = url;
    try {
      // ---- REST API（1:1 对应原项目 5 个动作）----
      if (pathname === "/api/publication-events" && req.method === "GET") {
        return publicationStream();
      }
      if (pathname === "/api/globe-data" && req.method === "GET") {
        const since = url.searchParams.get("since") ?? undefined;
        if (!since) {
          const refresh = maybeRefreshOnEntry();
          if (refresh) void refresh.then(r=>afterRefresh(r)).catch(console.error);
        }
        const data = getGlobeData(since);
        return json(data.unchanged ? {...data,refreshing:isRefreshing()} : data);
      }
      if (pathname === "/api/refresh-news" && req.method === "POST") {
        if (!isRefreshing()) void refreshNews().then(r=>afterRefresh(r)).catch(console.error);
        return json({queued:true,updated:[],failed:[]},202);
      }
      if (pathname === "/api/mark-channel-read" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as { channelId?: string };
        if (!body.channelId) return json({ error: "缺少 channelId" }, 400);
        if (!CHANNEL_MAP[body.channelId]) return json({error:"未知频道"},404);
        return json({ok:true,channelId:body.channelId,updated:markPublishedRead(body.channelId)});
      }
      if (pathname === "/api/translate-titles" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as {
          items?: {
            channelId: string;
            url: string;
            title: string;
            sourceLang?: string;
          }[];
          targetLang?: string;
        };
        if (!body.targetLang) return json({ error: "缺少 targetLang" }, 400);
        if (!Array.isArray(body.items) || body.items.length === 0)
          return json({ error: "items 为空" }, 400);
        if (body.items.length > 50)
          return json({ error: "单次最多翻译 50 条标题" }, 400);
        try {
          const g = snapshot();
          const topics = body.items.some(i=>i.url.startsWith("hot-")) ? await visibleTopics(g.channels) : [];
          const allowed = new Map(g.channels.flatMap(c=>c.items.map(i=>[c.id+"|"+i.url,i.title] as const)));
          for(const t of topics) {
            allowed.set(t.channelId+"|hot-kw:"+t.channelId+":"+t.keyword,t.keyword);
            allowed.set(t.channelId+"|hot-title:"+t.channelId+":"+t.representativeTitle,t.representativeTitle);
          }
          if(body.items.some(i=>!i.title || allowed.get(i.channelId+"|"+i.url)!==i.title)) return unavailable();
          const result = await translateTitles(body.items, body.targetLang);
          if(snapshot().version!==g.version) return unavailable();
          return json(result);
        } catch (err) {
          if (err instanceof UnsupportedLanguageError) {
            return json({ error: err.message, supported: SUPPORTED_LANGS }, 400);
          }
          throw err;
        }
      }
      if (pathname === "/api/translate-article" && req.method === "POST") {
        // 正文翻译（2026-12-10 收窄新增）：只在阅读弹窗里用户点了“翻译正文”
        // 才调；一次只翻当前这一篇，不自动翻、不批量翻。段落 ≤60 段、总字数
        // ≤60000（2026-12-13 与提取口径对齐，见 translate.ts 上限注释），
        // 超了直接 400 并透传真实原因。
        const body = (await req.json().catch(() => ({}))) as {
          url?: string;
          paragraphs?: string[];
          targetLang?: string;
          sourceLang?: string;
        };
        if (!body.url || typeof body.url !== "string")
          return json({ error: "缺少 url" }, 400);
        if (!body.targetLang) return json({ error: "缺少 targetLang" }, 400);
        const id = (body as {publicationId?:string}).publicationId;
        const storyId = (body as {storyId?:unknown}).storyId;
        // 成员校验只在开始时查一次（2026-12-19 阅读钉住），认人三层
        // （同日翻译校验修复）：已验证走 publicationId；否则 storyId 优先
        // 匹配当前快照，其次 itemUrls 规范化比较（www/尾斜杠等同），
        // 最后阅读租约（打开时登记、30 分钟）兜底条目轮换出快照。
        // 服务端按快照/租约链接取正文，不接受客户端段落、不做开放代理；
        // 翻译链/质量校验/缓存沿用 translateArticle。失败按 code 区分
        // 原因，不再一律误报“已下线”。
        let article: {finalUrl:string; paragraphs:string[]} | null = null;
        if (id && member(id)) {
          article = readPublished(id, effectiveNow());
          if (article && !sameArticleUrl(article.finalUrl, body.url))
            return unavailableReason("url-mismatch","报道链接与已验证正文不一致，无法翻译。");
          if (!article)
            return unavailableReason("publication-body-unavailable","已验证正文暂不可用，无法翻译；可打开原文阅读。");
        } else {
          const itemUrls = ((body as {itemUrls?:unknown}).itemUrls ?? []) as unknown;
          const urls = Array.isArray(itemUrls)
            ? itemUrls.filter((u):u is string=>typeof u==="string")
            : [];
          // body.url 是打开时服务端返回的 finalUrl，一并作认人候选；
          // 命中仍须是快照/租约条目，取正文只用服务端链接。
          let found = findSnapshotMember(
            snapshot().channels.flatMap(c=>c.items),
            {storyId, itemUrls:[...urls, body.url]},
          );
          if (!found.ok) {
            const lease = readingLeases.recall(storyId);
            if (lease) found = lease;
          }
          if (!found.ok) {
            return id
              ? unavailableReason("publication-not-in-snapshot","此报道已不在当前新闻列表中，无法翻译；可打开原文阅读。")
              : unavailableReason(found.code, found.message);
          }
          const item = found.item;
          const readUrl = pickReadUrl(item);
          if ([item.url,item.canonicalUrl,item.originalUrl].some(u=>u && isPublisherOnly(u)))
            return json({error:"这篇报道仅提供原文链接，请前往媒体网站阅读。",code:"publisher-only"},403);
          if (!readUrl) return unavailableReason(NO_DIRECT_URL.code, NO_DIRECT_URL.message);
          try {
            article = await fetchArticle(readUrl,{title:item.title,source:item.source},{origin:"user"});
          } catch (err) {
            if (err instanceof ArticleError)
              return json({error:err.message,code:err.code,category:err.category},err.status);
            throw err;
          }
          readingLeases.remember(item);
          // 正文由服务端按快照/租约链接取回，finalUrl 以服务端为准
        }
        try {
          // 翻译只翻阅读显示部分：直播/超长截断与 /api/article 同口径
          const reading = truncateForReading(article.finalUrl, article.paragraphs);
          // 输入上限守卫（2026-12-23 接入）：validateArticleTranslateInput 之前
          // 只在测试里调用、路由从未校验，超 60 段或 60000 字仍会放行去烧额度；
          // 超限直接 400 并透传真实原因，不截断假装翻完。
          const invalidInput = validateArticleTranslateInput(reading.paragraphs);
          if (invalidInput) return json({ error: invalidInput, code: "translate-input-too-large" }, 400);
          const result = await translateArticle(article.finalUrl,reading.paragraphs,body.targetLang,body.sourceLang ?? "en");
          return json(result);
        } catch (err) {
          if (err instanceof UnsupportedLanguageError) {
            return json({ error: err.message, supported: SUPPORTED_LANGS }, 400);
          }
          throw err;
        }
      }
      if (pathname === "/api/related-article") return json({related:null});
      if (pathname === "/api/resolve-url") return unavailable();
      if (pathname === "/api/reading-priority" && req.method === "POST") {
        const key = url.searchParams.get("story");
        if (!key || !/^[a-f0-9]{64}$/.test(key)) return json({queued:false},400);
        const item = snapshot().channels.flatMap(c=>c.items).find(i=>i.storyId===key);
        if (item?.readerState !== "unverified") return json({queued:false});
        if (verifyQueue.prioritize(key)) return json({queued:true},202);
        if (Date.now()-lastPriorityScan>30000) {
          lastPriorityScan=Date.now();
          await scanVerifyQueue(key);
        }
        return json({queued:verifyQueue.prioritize(key)},202);
      }
      if (pathname === "/api/article" && req.method === "GET") {
        const id = url.searchParams.get("id");
        if (id) {
          const live = member(id);
          if (!live) return unavailable();
          const article = readPublished(id, effectiveNow());
          if (article) readingLeases.remember(live);
          // 阅读层限长：验证判定已看完整原文，下发时直播/超长截断并标注
          return article ? json({...article,
            ...truncateForReading(article.finalUrl, article.paragraphs),
            publicationId:id}) : unavailable();
        }
        // 折中方案（2026-12-18 Ethan 拍板）：解开阅读锁。未验证条目点开
        // 实时抓取正文，发布门只管徽章不管阅读；正文带 unverified 标记，
        // 前端顶部提示“未验证全文，可能不完整”。只允许抓当前快照内条目
        // 的链接（url/originalUrl/canonicalUrl 任一命中），不做开放代理。
        const rawUrl = url.searchParams.get("url");
        if (!rawUrl) return unavailable();
        const found = findSnapshotMember(
          snapshot().channels.flatMap(c=>c.items), {itemUrls:[rawUrl]});
        if (!found.ok) return unavailableReason(found.code, found.message);
        const item = found.item;
        if ([rawUrl,item.url,item.canonicalUrl,item.originalUrl].some(u=>u && isPublisherOnly(u)))
          return json({error:"这篇报道仅提供原文链接，请前往媒体网站阅读。",code:"publisher-only"},403);
        try {
          const article = await fetchArticle(rawUrl,
            {title:item.title, source:item.source},
            {force:url.searchParams.get("force")==="1", origin:"user"});
          // 阅读级标准：点开抓到的正文过发布门则晋升已验证（下次列表/打开
          // 即已验证状态）；本次响应仍带 unverified 标记，不冒充。
          recordUserVerification(
            [item.url, item.originalUrl ?? "", item.canonicalUrl ?? "", article.finalUrl],
            item.title, item.source, article);
          // 登记阅读租约：晋升触发快照切换后，翻译仍凭 storyId 认人。
          readingLeases.remember(item);
          // 截断在验证判定之后、只作用于本次阅读响应
          return json({...article,
            ...truncateForReading(article.finalUrl, article.paragraphs),
            unverified:true});
        } catch (err) {
          if (err instanceof ArticleError) {
            return json({error:err.message, code:err.code, category:err.category,
              httpStatus:err.httpStatus, cachedFailure:err.cachedFailure}, err.status);
          }
          throw err;
        }
      }
      if (pathname === "/api/publication-stats" && req.method === "GET") return json({...publicationStats(effectiveNow()),frozen:freezeMarker(),recovery:recoveryState});
      if (pathname === "/api/exposure" && req.method === "POST") {
        const {page,ids} = await req.json() as {page:string;ids:string[]};
        if (typeof page!=="string" || !Array.isArray(ids) || ids.length>100) return json({ok:false},400);
        const live = new Set(snapshot().channels.flatMap(c=>c.items.map(i=>i.publicationId)));
        for(const id of ids) if(typeof id==="string" && live.has(id)) exposure(page,id,effectiveNow());
        return json({ok:true});
      }
      if (pathname === "/api/hot-topics" && req.method === "GET") {
        const g = snapshot();
        const topics = enrichHotTopics(await visibleTopics(g.channels),g.channels).filter(t=>t.representative);
        return json({topics:snapshot().version===g.version ? topics : [],version:g.version,generatedAt:new Date().toISOString()});
      }
      // 阶段2.1a 解释资格判定（无 LLM）：开关 EXPLAIN_ENABLED 默认关，
      // 关时只回 enabled:false，新闻主链与阶段1一致；开时对重点事件
      // （热点前8+全球前5，先 eventId 去重）逐个判定资格与冲突预标记，
      // 不合格明示信息不足，绝不生成。2.1b：合格事件走逐句生成+校验门；
      // 无 LLM key（老大决定先不配）时零生成，explanation 恒 null。
      if (pathname === "/api/explain-focus" && req.method === "GET") {
        if (!explainEnabled()) return json({ enabled: false, events: [] });
        const globe = await getGlobeData();
        if (globe.unchanged) return json({ enabled: true, events: [] });
        const allItems = globe.channels.flatMap((c) => c.items);
        const channelOf = new Map(globe.channels.flatMap((c) => c.items.map((i) => [i.url, c.id] as const)));
        const byUrl = new Map(allItems.map((i) => [i.url, i]));
        const topics = await visibleTopics(globe.channels);
        const hotItems = topics
          .map((t) => byUrl.get(t.representativeUrl))
          .filter((i): i is NonNullable<typeof i> => Boolean(i));
        const globalItems = globe.channels.find((c) => c.id === "global")?.items ?? [];
        const focus = selectFocusEvents(hotItems, globalItems);
        const events = [];
        for (const f of focus) {
          const members = f.eventId
            ? allItems.filter((i) => i.eventId === f.eventId)
            : f.items;
          const e = judgeEligibility(members);
          // 2.1b 生成：资格门前置，insufficient 零调用；无 key 零生成。
          const gen = await generateExplanation(f.eventId ?? members[0]?.url ?? "unknown", e, { sqlite: sqliteDb });
          let persisted: boolean | undefined;
          if (gen.status === "ok" || gen.status === "rejected-all") {
            persisted = persistExplanation(sqliteDb, f.eventId ?? members[0]?.url ?? "unknown", e, gen).persisted;
          }
          const hotTopic = f.from === "hot"
            ? topics.find((t) => t.representativeUrl === f.items[0]?.url) ?? null : null;
          events.push({
            eventId: f.eventId,
            from: f.from,
            title: members[0]?.title ?? "",
            state: e.state,
            reason: e.reason,
            verifiedFullCount: e.verifiedFullCount,
            independentSources: e.independentSources,
            memberCount: members.length,
            conflicts: e.conflicts,
            explanation: gen.explanation,
            explainStatus: gen.status,
            persisted,
            // 2.2 客观信号：系统统计与AI解释分层，逐项口径，不合成综合分
            signals: computeObjectiveSignals(
              members, e, members.map((m) => channelOf.get(m.url) ?? ""), hotTopic),
            hotDetail: hotTopic,
          });
        }
        return json({ enabled: true, events:globe.version===snapshot().version ? events : [], generatedAt: new Date().toISOString() });
      }
      // 浏览上报（热点发现 B 路）：点开单篇新闻时记一次。
      // 只收 channelId/url/title，不收 IP、不登录、不存用户标识；
      // 同一 URL 5 分钟内重复点只记一次；标题/URL 超长直接丢弃；
      // 失败不阻塞阅读（前端 fire-and-forget，不弹错）。
      if (pathname === "/api/track-view" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as {
          channelId?: string;
          url?: string;
          title?: string;
        };
        if (!body.channelId || !CHANNEL_MAP[body.channelId]) {
          return json({ error: "未知频道" }, 400);
        }
        if (!body.url || typeof body.url !== "string" || body.url.length > 2000) {
          return json({ ok: false, recorded: false, reason: "url 缺失或超长，已丢弃" });
        }
        if (typeof body.title !== "string" || body.title.length === 0) {
          return json({ ok: false, recorded: false, reason: "title 缺失，已丢弃" });
        }
        try {
          const u = new URL(body.url);
          if (u.protocol !== "http:" && u.protocol !== "https:") {
            return json({ ok: false, recorded: false, reason: "非 http(s) 链接，已丢弃" });
          }
        } catch {
          return json({ ok: false, recorded: false, reason: "url 无效，已丢弃" });
        }
        const it = snapshot().channels.find(c=>c.id===body.channelId)?.items.find(i=>i.url===body.url && i.title===body.title);
        if(!it) return unavailable();
        const r = await recordView(db,body.channelId,it.url,it.title.slice(0,200),Date.now());
        return json({ ok: true, recorded: r.recorded });
      }
      if (pathname === "/api/iss-position" && req.method === "GET") {
        const pos = await getIssPosition();
        return json(pos, pos.available ? 200 : 503);
      }
      // 直连源健康记录（只读诊断）：每源 HTTP/条目/最新时间/新鲜度/熔断/正文成功率。
      // ?probe=pending 时附带 fr/br 待复测源的只读探针（固定白名单，不并入频道），
      // 用于在 Railway 出口复测审计中被本机代理拦截的源。
      if (pathname === "/api/source-health" && req.method === "GET") {
        const sources = getSourceHealth();
        // 来源供给受限频道单列：供给上限不是系统故障，不计故障类口径；
        // 全站可读率数字不因此剔除或调整。
        const supplyLimitedChannels = CHANNELS.filter((c) => c.supplyLimited).map(
          (c) => ({ channelId: c.id, supplyLimited: c.supplyLimited }),
        );
        if (url.searchParams.get("reader") === "1") {
          return json({ sources, supplyLimitedChannels, reader: await currentReaderHealth() });
        }
        return json({ sources, supplyLimitedChannels });
      }
      // 阶段3.3 只读观察摘要：五态快照与 verified-full 进出事件（只读诊断）。
      if (pathname === "/api/reader-observation" && req.method === "GET") {
        return json({...publicationStats(effectiveNow()),frozen:freezeMarker()});
      }
      // P0.2-2 后台验证队列只读状态：不进 UI、不返回 URL/标题/域名列表、
      // 无写入控制；轻量限速（同 IP 2 秒一次，内存计数不落库）。
      if (pathname === "/api/verify-queue" && req.method === "GET") {
        const ip = server.requestIP(req)?.address ?? "unknown";
        const nowMs = Date.now();
        if (nowMs - (verifyQueueStatusHits.get(ip) ?? 0) < 2000) {
          return json({ error: "请求过于频繁" }, 429);
        }
        verifyQueueStatusHits.set(ip, nowMs);
        if (verifyQueueStatusHits.size > 1000) verifyQueueStatusHits.clear();
        return json(await verifyQueue.status());
      }
      // Currents 影子源对比（只读诊断）：最近 24 小时三频道 Currents vs
      // RSS 同频道条数/中文占比/图片率/最新时间。影子数据不参与页面展示。
      if (pathname === "/api/currents-shadow" && req.method === "GET") {
        return json(await getCurrentsShadowComparison(db));
      }
      // ---- POLYGLOBE AI：GIS 数据（Natural Earth 行政区 / NASA GIBS 局部高清瓦片）----
      if (pathname.startsWith("/api/geo/admin1/") && req.method === "GET") {
        const iso = decodeURIComponent(pathname.slice("/api/geo/admin1/".length)).toUpperCase();
        const text = admin1Text(iso);
        if (!text) return json({ error: "该国家暂无行政区数据" }, 404);
        return new Response(text, {
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=86400" },
        });
      }
      if (pathname.startsWith("/api/geo/detail/") && req.method === "GET") {
        const m = /^\/api\/geo\/detail\/(\d+)\/(\d+)\/(\d+)$/.exec(pathname);
        if (!m) return json({ error: "瓦片参数错误" }, 400);
        const [z, row, col] = [Number(m[1]), Number(m[2]), Number(m[3])];
        if (!validTileCoords(z, row, col)) return json({ error: "瓦片坐标越界" }, 400);
        const tile = await geoDetailTile(z, row, col);
        if (!tile) return new Response("tile unavailable", { status: 502 });
        return new Response(tile.body, {
          headers: {
            "content-type": tile.type,
            "cache-control": "public, max-age=2592000, immutable",
            "x-imagery-source": "NASA GIBS Blue Marble Shaded Relief and Bathymetry (Public Domain)",
          },
        });
      }
      if (pathname === "/api/geo/meta" && req.method === "GET") return json(geoMeta());
      // ---- X 实时动态（独立 x.db；只读查询，绝不在请求路径调用 xdataapi/模型）----
      if (pathname === "/api/x/feed" && req.method === "GET") {
        const limitRaw = Number(url.searchParams.get("limit") ?? "100");
        const limit = Number.isFinite(limitRaw) ? Math.min(150, Math.max(1, Math.floor(limitRaw))) : 100;
        return json(getXFeedPayload({ limit }));
      }
      if (pathname === "/api/x/translate" && req.method === "POST") {
        // Only a user-initiated translation of a stored recent post. Never run while frozen.
        if (isFrozen()) return json({ok:false,error:"当前暂停新翻译请求"},503);
        const result=await translateXPost(await req.json().catch(()=>null));
        return json(result.body,result.status);
      }
      if (pathname === "/api/x/status" && req.method === "GET") {
        return json(getXStatusPayload());
      }
      // ---- POLYGLOBE AI：精选层读接口（只读 ai_analyses，绝不在请求路径调用模型）----
      if (pathname === "/api/ai/selection" && req.method === "GET") {
        const channel = url.searchParams.get("channel") || undefined;
        const limitRaw = Number(url.searchParams.get("limit") ?? "30");
        const limit = Number.isFinite(limitRaw) ? Math.min(60, Math.max(1, Math.floor(limitRaw))) : 30;
        const g = getGlobeData();
        const liveKeys = g.unchanged ? undefined : liveKeysOf(g.channels);
        return json(buildSelectionResponse(sqliteDb, { liveKeys, channel, limit }));
      }
      // ---- POLYGLOBE AI：事件聚簇 + 热度榜（B3，只读 ai_events/快照，绝不在请求路径调用模型）----
      if (pathname === "/api/ai/hot" && req.method === "GET") {
        const windowRaw = url.searchParams.get("window");
        if (windowRaw !== null && Number(windowRaw) !== 48) {
          return json({ error: "window 仅支持 48 小时" }, 400);
        }
        const limitRaw = Number(url.searchParams.get("limit") ?? "10");
        const limit = Number.isFinite(limitRaw) ? Math.min(20, Math.max(1, Math.floor(limitRaw))) : 10;
        const g = getGlobeData();
        const channels = (g as { channels?: HotSnapshotChannel[] }).channels;
        return json(buildHotResponse(sqliteDb, { channels, limit }));
      }
      // ---- POLYGLOBE AI：国家简报（B4，只读 ai_briefings；无记录诚实返回数据不足，不编造）----
      if (pathname.startsWith("/api/ai/briefing/") && req.method === "GET") {
        const raw = pathname.slice("/api/ai/briefing/".length);
        if (!/^[A-Za-z]{3}$/.test(raw)) return json({ error: "iso 需为 3 位字母国家代码" }, 400);
        const iso = raw.toUpperCase();
        const g = getGlobeData();
        const channels = (g as { channels?: BriefingSnapshotChannel[] }).channels;
        return json(buildBriefingResponse(sqliteDb, iso, { channels }));
      }
      if (pathname === "/api/health" && req.method === "GET") {
        // 构建版本标记（2026-12-18 压测建议）：Railway 注入 commit SHA，
        // 只暴露短哈希方便对齐线上版本；本地无注入时如实 unknown。
        const commit = (process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.GIT_COMMIT_SHA ?? "").slice(0, 7);
        return json({ ok: true, db: dbFileExists(), time: new Date().toISOString(), build: commit || "unknown", frozen: freezeMarker() });
      }

      // ---- 静态前端 ----
      if (CLIENT_DEV_URL) return await proxyToVite(req);
      const file = await serveStatic(pathname);
      if (file) return file;
      return new Response("Not found", { status: 404 });
    } catch (err) {
      console.error("[server]", err);
      return json({ error:"服务器内部错误" },500);
    }
  },
});

// ---- 启动：先用内置快照兜底（库为空时），再决定要不要立即拉一次新闻 ----
// 顺序：快照（随代码提交，离线也有内容）→ 库仍为空才首次拉取（需代理/出网）。
// 快照已恢复时不再立即拉取：避免演示刚打开就因拉取失败在日志里刷一排超时，
// 也避免把快照的 fetchedAt 顶掉；首访刷新会在用户进入时更新。
(async () => {
  const seed = await loadSeedSnapshot();
  if (!seed.loaded && !(await hasAnySnapshot())) {
    console.log("[boot] snapshot 为空，立即拉取一次新闻…");
    const r = await refreshNews();
    afterRefresh(r);
    console.log(
      `[boot] first refresh updated=${r.updated.length} failed=${r.failed.map((f) => `${f.id}:${f.error}`).join("; ") || "none"}`,
    );
    if (r.updated.length === 0) {
      console.error(
        "[boot] 首次拉取 34 个频道全部失败且无快照兜底：页面将显示 0 条。请打开代理软件（Clash Verge 等）后重启，或点页面“立即刷新”重试。",
      );
    }
  }
  // P0.2-2 队列接线：开关默认关，关闭期间扫描/派发零执行
  restorePool();
  // 冻结期按快照时刻清理：已验证正文不因真实时间流逝被过期删除。
  prunePublications(effectiveNow());
  setInterval(()=>{ prunePublications(effectiveNow()); auditBodies(effectiveNow()); },15*60_000).unref();
  setVerifySnapshotProvider(async () => {
    // 冻结期暂停新派发：不拿旧条目消耗验证预算，恢复后照常扫描。
    if (isFrozen()) return {channels:[],hotKeys:[]};
    const channels = queueChannels();
    const topics = enrichHotTopics(await getHotTopics(db,Date.now()),channels);
    return {channels,hotKeys:topics.flatMap(t=>t.representative?.realUrl ? [normalizeUrl(t.representative.realUrl)] : [])};
  });
  startVerifyQueue(isRefreshing);
  if (process.env.NODE_ENV !== "test") refreshTleCache().then((ok) =>
    console.log(`[boot] TLE cache ${ok ? "已更新" : "更新失败（之后按需重试）"}`),
  );
})();

// X 实时动态后台采集：至少 30 分钟一次；只在服务启动后运行，不阻塞主站快照/地球
startXCollector();
startXSummaryWorker(sqliteDb,()=>isFrozen()||isRefreshing()||process.env.ENTRY_REFRESH==="off");

console.log(`[server] POLYGLOBE standalone listening on http://localhost:${PORT}`);
console.log(
  `[rss] RSS 代理：${describeProxy(await resolveProxyConfig())}（打开代理软件即可用；手动指定端口见 RSS_PROXY_URL）`,
);
if (!existsSync(join(CLIENT_DIST, "index.html"))) {
  console.warn(
    "[server] 未找到 client/dist/index.html：请先执行 bun run build 构建前端（开发模式请设 CLIENT_DEV_URL 并另起 vite）",
  );
}
