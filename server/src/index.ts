import { cleanReaderParagraphs } from "./readerText";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ArticleError, contentStatusForCategory } from "./article";
import { fetchReaderArticle } from "./publisherFeed";
import { relatedReading } from "./relatedReading";
import { getCurrentsShadowComparison } from "./currents";
import { CHANNELS, CHANNEL_MAP } from "./channels";
import { db, sqliteDb } from "./db";
import { enrichHotTopics, getHotTopics, recordView } from "./hot";
import { getReaderObservationSummary } from "./readerObservation";
import { readerHealth } from "./readerHealth";
import { explainEnabled, judgeEligibility, selectFocusEvents } from "./explain";
import { generateExplanation, persistExplanation } from "./explainGenerate";
import { computeObjectiveSignals } from "./explainSignals";
import { resolveArticleUrl } from "./resolveUrl";
import { getGlobeData, loadSeedSnapshot, markChannelRead, refreshNews, hasAnySnapshot, isRefreshing, maybeRefreshOnEntry } from "./news";
import { normalizeUrl } from "./rss";
import { scanVerifyQueue, setVerifySnapshotProvider, startVerifyQueue, verifyQueue } from "./verifyQueue";
import { describeProxy, resolveProxyConfig } from "./rss";
import { getSourceHealth, probePendingSources, recordArticleOutcome } from "./directSources";
import { getIssPosition, refreshTleCache } from "./tle";
import { SUPPORTED_LANGS, UnsupportedLanguageError, translateArticle, translateTitles, validateArticleTranslateInput } from "./translate";
import { dbFileExists, runMigrations } from "./db";

const PORT = Number(process.env.PORT ?? 3000);
const CLIENT_DIST = join(process.cwd(), "client", "dist");
const CLIENT_DEV_URL = process.env.CLIENT_DEV_URL; // 开发模式：代理到 Vite

runMigrations();

// Diagnostics must not cause a refresh, add observation rows or trigger probes.
async function readHealthSnapshot() {
  const snapshot = await getGlobeData(undefined, { observe: false });
  if (snapshot.unchanged) throw new Error("缺少新闻快照");
  return { asOf: snapshot.asOf, generatedAt: new Date().toISOString(), ...readerHealth(snapshot.channels) };
}
let readerReport: { expires: number; result: ReturnType<typeof readHealthSnapshot> } | undefined;
function currentReaderHealth() {
  if (!readerReport || Date.now() >= readerReport.expires) {
    const result = readHealthSnapshot();
    readerReport = { expires: Date.now() + 15_000, result };
    result.catch(() => { if (readerReport?.result === result) readerReport = undefined; });
  }
  return readerReport.result;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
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
    headers: { "Content-Type": "application/json; charset=utf-8" },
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
const server = Bun.serve({
  port: PORT,
  // 新闻刷新 / TLE 拉取 / 翻译批量都可能超过 10 秒：默认 idleTimeout=10 会掐断请求
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url);
    const { pathname } = url;
    try {
      // ---- REST API（1:1 对应原项目 5 个动作）----
      if (pathname === "/api/globe-data" && req.method === "GET") {
        const since = url.searchParams.get("since") ?? undefined;
        // 首访刷新（2026-12-17 Ethan 指令：取消周期自动刷新，只在首次
        // 进入网站时刷新）：无 since 的请求即页面首次加载，后台触发一次
        // 刷新（节流+singleflight 见 news.ts maybeRefreshOnEntry），
        // 本次先返回现有快照，前端凭 refreshing 标志短轮询取新快照。
        // 带 since 的增量轮询不触发，避免轮询本身变成自动刷新。
        if (!since) {
          // 只 await 触发判定（一次库查询），不 await 刷新本身；
          // 这样本次快照的 refreshing 标志准确，前端才知道要短轮询。
          const entryRefresh = await maybeRefreshOnEntry().catch((err) => {
            console.error("[entry] refresh trigger failed", err);
            return null;
          });
          if (entryRefresh) {
            void entryRefresh
              .then(() => scanVerifyQueue())
              .catch((err) => console.error("[entry] refresh failed", err));
          }
        }
        const data = await getGlobeData(since);
        return json(data);
      }
      if (pathname === "/api/refresh-news" && req.method === "POST") {
        const result = await refreshNews();
        void scanVerifyQueue();
        return json(result);
      }
      if (pathname === "/api/mark-channel-read" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as { channelId?: string };
        if (!body.channelId) return json({ error: "缺少 channelId" }, 400);
        const r = await markChannelRead(body.channelId);
        // R-07：未知频道 404；已知频道按影响行数返回（无快照行时 updated=0）
        return r.known
          ? json({ ok: true, channelId: body.channelId, updated: r.updated })
          : json({ error: `未知频道 ${body.channelId}` }, 404);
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
          const result = await translateTitles(body.items, body.targetLang);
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
        const inputError = validateArticleTranslateInput(body.paragraphs);
        if (inputError) return json({ error: inputError }, 400);
        try {
          const result = await translateArticle(
            body.url,
            body.paragraphs as string[], // 上行校验已保证 string[] 且不超限
            body.targetLang,
            body.sourceLang ?? "en",
          );
          return json(result);
        } catch (err) {
          if (err instanceof UnsupportedLanguageError) {
            return json({ error: err.message, supported: SUPPORTED_LANGS }, 400);
          }
          throw err;
        }
      }
      if (pathname === "/api/related-article" && req.method === "GET") {
        return json({ related: await relatedReading(url.searchParams.get("url")) });
      }
      if (pathname === "/api/article" && req.method === "GET") {
        try {
          const data = await fetchReaderArticle(
            url.searchParams.get("url"),
            {
              title: url.searchParams.get("title") ?? undefined,
              source: url.searchParams.get("source") ?? undefined,
            },
            // force=1：用户点重试，绕过负缓存强制重新抓取
            { force: url.searchParams.get("force") === "1" },
          );
          recordArticleOutcome(url.searchParams.get("source") ?? undefined, data.contentStatus === "SUCCESS_FULL");
          return json({ ...data, paragraphs: cleanReaderParagraphs(data.paragraphs, data.finalUrl) });
        } catch (err) {
          recordArticleOutcome(url.searchParams.get("source") ?? undefined, false);
          if (err instanceof ArticleError) {
            return json(
              {
                error: err.message,
                code: err.code ?? null,
                category: err.category ?? null,
                httpStatus: err.httpStatus ?? null,
                cachedFailure: err.cachedFailure ?? false,
                // P0.2-1 失败路径留痕透传（与成功响应同名字段）
                fetchAttempts: err.fetchAttempts ?? null,
                fetchOrigin: err.fetchOrigin ?? null,
                contentStatus: contentStatusForCategory(err.category),
                verdictExpiresAt: err.verdictExpiresAt ?? null,
              },
              err.status,
            );
          }
          throw err;
        }
      }
      // URL 解析服务（诊断用）：只解析不提正文，返回最终 URL / canonical /
      // 标题与失败分类；Google News 链接先签名解析真实 URL 再校验。
      if (pathname === "/api/resolve-url" && req.method === "GET") {
        const r = await resolveArticleUrl(url.searchParams.get("url"), {
          title: url.searchParams.get("title") ?? undefined,
          source: url.searchParams.get("source") ?? undefined,
        });
        if (r.status === "failed") {
          return json(
            {
              status: "failed",
              url: r.url,
              failureCode: r.failureCode,
              failureReason: r.failureReason,
              googleNewsUrl: r.googleNewsUrl ?? null,
              canonicalUrl: r.canonicalUrl ?? null,
              sourceDomain: r.sourceDomain ?? null,
              urlResolveStatus: r.urlResolveStatus ?? null,
              urlResolveError: r.urlResolveError ?? null,
            },
            502,
          );
        }
        return json({
          status: "ok",
          url: r.url,
          finalUrl: r.finalUrl,
          canonicalUrl: r.canonicalUrl ?? null,
          googleNewsUrl: r.googleNewsUrl ?? null,
          sourceDomain: r.sourceDomain ?? null,
          urlResolveStatus: r.urlResolveStatus ?? null,
          title: r.title,
        });
      }
      // 热点发现：按 3 小时 vs 前 21 小时算突发分数，取前 8 条。
      // 无数据 / 无突发时返回 []（前端显示“数据积累中”，不编假榜单）。
      if (pathname === "/api/hot-topics" && req.method === "GET") {
        const rawTopics = await getHotTopics(db, Date.now());
        // 阶段3.3：代表文章回连当前真实条目，中转链接不冒充原文；
        // 回连不到 representative=null，前端明确降级开频道。
        const globe = await getGlobeData();
        const topics = globe.unchanged ? rawTopics : enrichHotTopics(rawTopics, globe.channels);
        return json({ topics, generatedAt: new Date().toISOString() });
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
        const topics = await getHotTopics(db, Date.now());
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
        return json({ enabled: true, events, generatedAt: new Date().toISOString() });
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
        const r = await recordView(db, body.channelId, body.url, body.title.slice(0, 200), Date.now());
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
        if (url.searchParams.get("probe") === "pending") {
          return json({ sources, supplyLimitedChannels, pendingProbe: await probePendingSources() });
        }
        return json({ sources, supplyLimitedChannels });
      }
      // 阶段3.3 只读观察摘要：五态快照与 verified-full 进出事件（只读诊断）。
      if (pathname === "/api/reader-observation" && req.method === "GET") {
        return json(getReaderObservationSummary(sqliteDb));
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
      if (pathname === "/api/health" && req.method === "GET") {
        return json({ ok: true, db: dbFileExists(), time: new Date().toISOString() });
      }

      // ---- 静态前端 ----
      if (CLIENT_DEV_URL) return await proxyToVite(req);
      const file = await serveStatic(pathname);
      if (file) return file;
      return new Response("Not found", { status: 404 });
    } catch (err) {
      console.error("[server]", err);
      return json({ error: (err as Error).message || "服务器内部错误" }, 500);
    }
  },
});

// 周期自动刷新已取消（2026-12-17 Ethan 指令）：只在首次进入网站时
// 刷新（见 /api/globe-data 首访触发），手动“立即刷新”入口保留。

// ---- 启动：先用内置快照兜底（库为空时），再决定要不要立即拉一次新闻 ----
// 顺序：快照（随代码提交，离线也有内容）→ 库仍为空才首次拉取（需代理/出网）。
// 快照已恢复时不再立即拉取：避免演示刚打开就因拉取失败在日志里刷一排超时，
// 也避免把快照的 fetchedAt 顶掉；首访刷新会在用户进入时更新。
(async () => {
  const seed = await loadSeedSnapshot();
  if (!seed.loaded && !(await hasAnySnapshot())) {
    console.log("[boot] snapshot 为空，立即拉取一次新闻…");
    const r = await refreshNews();
    void scanVerifyQueue();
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
  setVerifySnapshotProvider(async () => {
    const globe = await getGlobeData();
    if (globe.unchanged) return { channels: [], hotKeys: [] };
    const topics = enrichHotTopics(await getHotTopics(db, Date.now()), globe.channels);
    const hotKeys = topics
      .map((t) => t.representative?.realUrl)
      .filter((u): u is string => Boolean(u))
      .map((u) => normalizeUrl(u));
    return { channels: globe.channels, hotKeys };
  });
  startVerifyQueue(isRefreshing);
  refreshTleCache().then((ok) =>
    console.log(`[boot] TLE cache ${ok ? "已更新" : "更新失败（之后按需重试）"}`),
  );
})();

console.log(`[server] POLYGLOBE standalone listening on http://localhost:${PORT}`);
console.log(
  `[rss] RSS 代理：${describeProxy(await resolveProxyConfig())}（打开代理软件即可用；手动指定端口见 RSS_PROXY_URL）`,
);
if (!existsSync(join(CLIENT_DIST, "index.html"))) {
  console.warn(
    "[server] 未找到 client/dist/index.html：请先执行 bun run build 构建前端（开发模式请设 CLIENT_DEV_URL 并另起 vite）",
  );
}
