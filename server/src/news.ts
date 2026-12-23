import { digest, publisherLink } from "./publicationGate";
import { hostOf, domainConsistency, isPublisherOnly } from "./domainAliases";
import { stage, publicChannels, HISTORY_WINDOW, channelItemCap, nextPreviewFailureExpiry } from "./publications";
import { eq } from "drizzle-orm";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CHANNELS, CHANNEL_MAP, type ChannelDef } from "./channels";
import { db, sqliteDb } from "./db";
import { verdictRevision, overlayVerdicts } from "./articleVerdicts";
import {
  MAX_PER_SOURCE,
  MAX_SUPPLEMENT_PER_CHANNEL,
  fetchDirectCandidates,
  supplementalFeed,
  hasDirectRssConfig,
  type DirectCandidate,
} from "./directSources";
import { runCurrentsShadow } from "./currents";
import { fetchGdeltTop10 } from "./gdelt";
import {
  applyGoogleNewsResolution,
  pruneGoogleNewsCache,
} from "./googleNews";
import { pruneHotData, recordSnapshotHistory } from "./hot";
import { fetchChannelTop10, normalizeUrl } from "./rss";
import { channelSnapshots, translations, type NewsItem } from "./schema";
import { itemKey, pruneArticleTranslations } from "./translate";
import { prunePublisherBodies, storePublisherFeeds } from "./publisherFeed";
import { summarySourcesConsistent } from "./summaryGovernance";
import { clusterChannels } from "./events";
import { recordReaderObservation } from "./readerObservation";
import { rememberGroups } from "./readerCoverage";
import { effectiveNow, freezeMarker, recordRefreshOutcome } from "./freeze";
import { filterBlockedSources, isBlockedSource } from "./sourceBlocklist";
import { filterLiveVideoItems, isLiveVideoItem } from "./liveVideoFilter";
import { excludeFromChannel } from "./channelRelevance";

/** R-02：单次刷新总超时预算 120 秒（服务端 idleTimeout 也是 120 秒）。 */
export const REFRESH_BUDGET_MS = 110_000;

/**
 * 首访刷新节流（2026-12-17 Ethan 指令：取消周期自动刷新，
 * 改为只在首次进入网站时刷新）。
 * 快照距上次成功刷新不足该间隔时，首访不重复抓取；
 * 上次首访触发距今不足该间隔时也不重复触发（全失败时 fetchedAt
 * 不更新，靠这一条防止每个访客都打一轮全量抓取）。
 * 并发首访由 refreshNews 的 singleflight 合并为一次。
 */
export const ENTRY_REFRESH_MIN_INTERVAL_MS = 30 * 60 * 1000;

// One bounded retry sequence per ordinary refresh. Success cancels remaining
// work. There is no periodic refresh for healthy channels.
export function recoveryPlan(failed: {id:string}[], attempt:number) {
  const delay = [2, 8, 20][attempt];
  const ids = new Set(failed.map(f=>f.id).filter(id=>CHANNEL_MAP[id]));
  return ids.size && delay ? {ids,delayMs:delay*60_000} : null;
}

let lastEntryRefreshStartedAt = 0;

/** 首访是否应触发刷新（纯函数，供单元测试）。 */
export function shouldEntryRefresh(args: {
  maxFetchedAt: number;
  lastEntryStartedAt: number;
  refreshing: boolean;
  now: number;
  minIntervalMs?: number;
}): boolean {
  const min = args.minIntervalMs ?? ENTRY_REFRESH_MIN_INTERVAL_MS;
  if (args.refreshing) return false;
  if (args.now - args.lastEntryStartedAt < min) return false;
  if (args.maxFetchedAt > 0 && args.now - args.maxFetchedAt < min) return false;
  return true;
}

/**
 * 首访触发一次后台刷新：满足节流条件才启动，返回刷新 Promise；
 * 不满足返回 null。调用方不 await 它（首访先拿到现有快照，
 * 前端凭 refreshing 标志短轮询到新快照为止）。
 */
export function maybeRefreshOnEntry(
  now: number = Date.now(),
): ReturnType<typeof refreshNews> | null {
  // 测试/诊断可关（smoke 测试明确不触发真实刷新）；生产默认开。
  if (process.env.ENTRY_REFRESH === "off") return null;
  const {maxFetchedAt} = sqliteDb.query("SELECT COALESCE(MAX(fetched_at),0) AS maxFetchedAt FROM channel_snapshots").get() as {maxFetchedAt:number};
  if (
    !shouldEntryRefresh({
      maxFetchedAt,
      lastEntryStartedAt: lastEntryRefreshStartedAt,
      refreshing: isRefreshing(),
      now,
    })
  ) {
    return null;
  }
  lastEntryRefreshStartedAt = now;
  console.log(`[entry] first-visit refresh start ${new Date(now).toISOString()}`);
  return refreshNews();
}

/**
 * NEW 标记只给全球新闻（2026-12-10 用户定的）：
 * 只有 id === "global" 的频道才算新内容，其他 33 个国家频道
 * 不产生、不保留、不返回 NEW。computeNewUrls 本身不变，
 * 只在调用处和返回处设门，避免旧库里的 NEW 残留继续显示。
 */
export const NEW_ONLY_CHANNEL_ID = "global";
export function isNewMarkedChannel(channelId: string): boolean {
  return channelId === NEW_ONLY_CHANNEL_ID;
}

/** R-02：刷新互斥锁——进行中的刷新以同一 Promise 复用，并发调用不再另起一次。 */
let refreshInFlight: Promise<{
  updated: string[];
  failed: { id: string; error: string }[];
  version: string;
  fetchedAt: string;
}> | null = null;
let refreshStartedAt = 0;

/** R-12：当前是否有刷新在进行（供 getGlobeData 返回 refreshing）。 */
export function isRefreshing(): boolean {
  return refreshInFlight !== null;
}

export function refreshState(): { refreshing: boolean; startedAt: number } {
  return { refreshing: refreshInFlight !== null, startedAt: refreshStartedAt };
}

export type ChannelSource = "google-news" | "gdelt" | "publisher";

export type ChannelPayload = {
  id: string;
  name: string;
  en: string;
  kind: string;
  lat: number;
  lon: number;
  lang: string;
  fetchedAt: string;
  hasNew: boolean;
  /** 未读新内容键（归一化 URL），按当前 Top 10 顺序排列。 */
  newUrls: string[];
  /** 未读新内容条数。 */
  newCount: number;
  /** 本频道头条来源：google-news=主源，gdelt=备用源。无数据库列、不做迁移，
   *  由 items 前 10 条（主列表，直连补充在后）第一条的 urlSource 派生。 */
  source: ChannelSource;
  /** 来源供给受限说明（配置透传，如蒙古英语源）；非故障标记。 */
  supplyLimited?: string;
  items: NewsItem[];
};

export type GlobeData =
  | {
      unchanged: false;
      version: string;
      asOf: string;
      serverTime?: number;
      hasData: boolean;
      /** R-12：是否有刷新正在进行（前端据此显示“刷新中”，不把 0 条当成空库）。 */
      refreshing: boolean;
      /** R-12：库里是否已有快照。false = 还没有任何数据，前端显示骨架而非 0 条。 */
      pending: boolean;
      /** 断供冻结标记：非 null 时 channels 为最后完整快照，数据截至 snapshotAsOf。 */
      frozen: { snapshotAsOf: string; frozenSince: string } | null;
      channels: ChannelPayload[];
    }
  | { unchanged: true; version: string };

function versionFrom(fetchedAtMs: number): string {
  return new Date(fetchedAtMs).toISOString();
}

/** 安全解析 new_urls_json：损坏或缺失时返回 []，不让一条坏数据拖垮整个频道。 */
function parseNewUrls(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v)
      ? v.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

/** 完全由媒体订阅源组成的频道单独标注，不受全文优先排序影响。 */
export function deriveChannelSource(items: NewsItem[]): ChannelSource {
  if (items.length && items.every(i=>i.urlSource && !["google-news","gdelt"].includes(i.urlSource))) return "publisher";
  return items.some(i=>i.urlSource==="gdelt") ? "gdelt" : "google-news";
}

/** Trigger a bounded carry-over when usable publisher links fall by half. */
export function shouldKeepOldSnapshot(oldCount: number, newCount: number): boolean {
  return (oldCount > 0 && newCount === 0) || (oldCount >= 6 && newCount <= oldCount / 2);
}

export function retainRecentLinks(incoming:NewsItem[],previous:NewsItem[],previousAt:number,now:number,cap=22,channelId="global") {
  incoming = filterLiveVideoItems(filterBlockedSources(incoming)).filter(i=>!excludeFromChannel(channelId,i)).slice(0,cap);
  const key = (i:NewsItem)=>normalizeUrl(i.canonicalUrl || i.originalUrl || i.url);
  const usable = (i:NewsItem)=>publisherLink({url_key:key(i),title:i.title,source:i.source,
    claim:i.claimedPublisherUrl ?? ""},i.canonicalUrl || i.originalUrl || i.url);
  const old = previous.filter(i=>usable(i) && !isBlockedSource(i) && !isLiveVideoItem(i) && !excludeFromChannel(channelId,i));
  const fresh = new Set(incoming.filter(usable).map(key)).size;
  if (!shouldKeepOldSnapshot(old.length,fresh)) return incoming;
  const merged = [...incoming], urls = new Set(incoming.map(key));
  const titles = new Set(incoming.filter(usable).map(i=>normalizeTitleForMatch(i.title)));
  const limit = Math.min(12,old.length)-fresh;
  for (const item of old) {
    if (merged.length>=cap || merged.length-incoming.length>=limit) break;
    const seen = item.lastSeenAt ? Date.parse(item.lastSeenAt) : previousAt;
    const title=normalizeTitleForMatch(item.title);
    if (!Number.isFinite(seen) || seen>now || now-seen>=HISTORY_WINDOW ||
        urls.has(key(item)) || titles.has(title)) continue;
    urls.add(key(item));
    titles.add(title);
    merged.push({...item,rank:merged.length+1,lastSeenAt:new Date(seen).toISOString()});
  }
  return merged;
}

// Cache only the light projection. Invalidate on local writes, commits by
// another connection, clock rollback or the first article expiry.
let projection: {stamp:string; version:string; at:number; until:number; rows:ReturnType<typeof publicChannels>} | undefined;
export function getGlobeData(since?:string,now=Date.now()):GlobeData {
  // 断供冻结期：有效时间固定在快照时刻，租约按当时计算，条目不被清掉；
  // serverTime 仍报真实时间，frozen 标记诚实标注数据时刻。
  const eff = effectiveNow(now);
  const frozen = freezeMarker();
  const stamp = JSON.stringify(sqliteDb.query("SELECT total_changes(),data_version FROM pragma_data_version").get())
    + (frozen ? `:frozen:${frozen.snapshotAsOf}` : "");
  if (!projection || stamp!==projection.stamp || eff<projection.at || eff>=projection.until) {
    const rows = publicChannels(eff,true);
    const dates = rows.flatMap(c=>c.items.map(i=>Date.parse(i.articleVerdictExpiresAt ?? i.previewExpiresAt!))).filter(Number.isFinite);
    projection = {stamp,rows,at:eff,until:Math.min(dates.length?Math.min(...dates):eff+60_000,nextPreviewFailureExpiry(eff)),
      version:digest(JSON.stringify(rows)+(frozen?`:frozen:${frozen.snapshotAsOf}`:""))};
  }
  const {rows,version} = projection;
  if (version === since) return { unchanged:true,version };
  const channels = rows.map(({channelId,items,newUrls}) => {
    const {id,name,en,kind,lat,lon,lang,supplyLimited} = CHANNEL_MAP[channelId];
    const fetchedAt = items.map(i=>i.lastSeenAt).filter(Boolean).sort().at(-1) ?? "";
    return {id,name,en,kind,lat,lon,lang,supplyLimited,fetchedAt,items,newUrls,
      newCount:newUrls.length, hasNew:!!newUrls.length,source:deriveChannelSource(items)};
  });
  return { unchanged:false,version,channels,serverTime:now,frozen,
    asOf:frozen ? frozen.snapshotAsOf
      : channels.map(c=>c.fetchedAt).sort().at(-1) || new Date(now).toISOString(),
    hasData:channels.some(c=>c.items.length>0),refreshing:isRefreshing(),pending:false };
}

// Mixed verdicts and historical labels are for internal observations only.
export async function candidateSnapshot(since?: string, opts: { observe?: boolean } = {}): Promise<GlobeData> {
  const rows = await db.select().from(channelSnapshots);
  const byId = new Map(rows.map((r) => [r.channelId, r]));
  const maxFetched = rows.reduce((m, r) => Math.max(m, r.fetchedAt), 0);
  // 版本号含最新判定时间：正文抓取回写判定后，since 轮询也能拿到降级后的列表
  const revision = await verdictRevision();
  const asOf = versionFrom(Math.max(maxFetched, revision.latest) || Date.now());
  const version = [maxFetched, revision.latest, revision.active, revision.full, revision.summaries, revision.feedBodies].join(".");
  if (since && since === version) {
    return { unchanged: true, version };
  }
  const rawChannels = await Promise.all(CHANNELS.map(async (ch) => {
    const row = byId.get(ch.id);
    // 判定叠加（修复 B）：快照条目叠加独立存储的抓取判定，
    // 已验证失败降级、已验证可读标记，刷新覆盖条目不丢判定。
    const items: NewsItem[] = await overlayVerdicts(
      row ? (JSON.parse(row.itemsJson) as NewsItem[]).filter(item=>!excludeFromChannel(ch.id,item)) : [],
    );
    // Long Google News discovery links stay server-side, out of the public
    // payload and the ranking/translation/verification pipelines.
    for (const item of items) delete item.coverage;
    return { ch, row, items };
  }));
  // 阶段1.4 事件聚类：L1 同一文章全站只保留一条（alsoIn 记其余频道），
  // L2 同事件不同媒体只标注不删。纯派生不写库，误聚可单独解除。
  const clustered = clusterChannels(
    rawChannels.map(({ ch, items }) => ({ channelId: ch.id, items })),
  );
  const channels: ChannelPayload[] = rawChannels.map(({ ch, row }, idx) => {
    const items = clustered[idx].items.slice(0, channelItemCap(ch.id));
    // NEW 只给全球新闻；L1 移除的条目不再标 NEW
    const remaining = new Set(items.map((i) => normalizeUrl(i.url)));
    const newUrls = (ch.id === NEW_ONLY_CHANNEL_ID && row ? parseNewUrls(row.newUrlsJson) : [])
      .filter((u) => remaining.has(u));
    return {
      id: ch.id,
      name: ch.name,
      en: ch.en,
      kind: ch.kind,
      lat: ch.lat,
      lon: ch.lon,
      lang: ch.lang,
      fetchedAt: row ? new Date(row.fetchedAt).toISOString() : "",
      hasNew: newUrls.length > 0,
      newUrls,
      newCount: newUrls.length,
      source: deriveChannelSource(items),
      ...(ch.supplyLimited ? { supplyLimited: ch.supplyLimited } : {}),
      items,
    };
  });
  // 阶段3.3 只读观察：按 version 去重记录五态与 verified-full 进出，
  // 失败不影响下发，不改判定/TTL/质量门。
  if (opts.observe !== false) recordReaderObservation(sqliteDb, version, channels);
  return {
    unchanged: false,
    version,
    asOf,
    frozen: freezeMarker(),
    hasData: rows.length > 0,
    refreshing: isRefreshing(),
    pending: rows.length === 0,
    channels,
  };
}

/**
 * 未读新内容集合的纯计算（导出供单元测试）：
 * 粘住未读（上次未读且仍在当前 Top 10 里的继续保留）+ 本次新出现
 * （旧快照里没有的归一化链接；首次拉取 oldRow 为空时不标 NEW），
 * 按当前 Top 10 顺序排列并去重。
 */
export function computeNewUrls(
  prevUnread: string[],
  oldItems: NewsItem[],
  items: NewsItem[],
  hasOldSnapshot: boolean,
): string[] {
  const oldNorm = new Set(oldItems.map((i) => normalizeUrl(i.url)));
  const currentNorm = items.map((it) => normalizeUrl(it.url));
  const currentSet = new Set(currentNorm);
  const kept = prevUnread.filter((u) => currentSet.has(u));
  // 本次新出现：旧快照里没有的归一化链接（首次拉取时 hasOldSnapshot 为
  // false，不标 NEW）
  const fresh = hasOldSnapshot
    ? currentNorm.filter((u) => !oldNorm.has(u))
    : [];
  const wanted = new Set([...kept, ...fresh]);
  return currentNorm.filter(
    (u, i) => wanted.has(u) && currentNorm.indexOf(u) === i,
  );
}

/**
 * 标题归一化（标题匹配补链用）：NFKC 全角→半角、小写、剥掉末尾
 * “ - 来源”/“ | 来源”后缀，再去掉全部标点、符号与空白。
 * “丨”（U+4E28，类别是字母不是标点）需单独去掉。空标题归一化后
 * 为空串，永不匹配。
 */
export function normalizeTitleForMatch(t: string): string {
  const nfkc = t.normalize("NFKC").toLowerCase();
  const noSuffix = nfkc.replace(/\s+[-|—–]\s+[^-|—–]{1,40}$/, "").trim();
  return noSuffix.replace(/[\p{P}\p{S}\s丨]/gu, "");
}

export type TitleMatchKind = "exact" | "prefix";

/**
 * 给一条 Google News 条目在直连候选里找同一篇文章（纯函数，供单元测试）：
 * - 严格档：归一化后标题完全相同（标点/空白/全半角/末尾来源后缀不同都算相同）。
 *   同题转载也必须匹配媒体名称及已声明的来源域名。
 * - 前缀档：同源、归一化后较短一方 ≥20 字、且是较长一方的精确前缀；
 *   歧义（多家候选都前缀匹配）时返回 null，宁缺毋滥。
 * 只处理 urlStatus='google-news-unresolvable' 的条目；直连/GDELT 条目原样返回 null。
 * 模糊相似度（bigram Dice 等）一律不用：不同文章标题相近会误配。
 */
export function matchDirectLink(
  item: NewsItem,
  candidates: DirectCandidate[],
): { candidate: DirectCandidate["item"]; kind: TitleMatchKind } | null {
  if (item.urlStatus !== "google-news-unresolvable") return null;
  const n = normalizeTitleForMatch(item.title);
  if (!n) return null;
  const src = item.source.trim().toLowerCase();
  const samePublisher = (c: DirectCandidate) => {
    if (!src || src !== c.item.source.trim().toLowerCase()) return false;
    if (!item.claimedPublisherUrl) return true;
    return ["consistent","alias"].includes(domainConsistency(hostOf(item.claimedPublisherUrl),
      hostOf(c.item.canonicalUrl ?? c.item.url)));
  };
  const exact = candidates.find(c=>samePublisher(c) && normalizeTitleForMatch(c.item.title) === n);
  if (exact) return { candidate: exact.item, kind: "exact" };
  if (n.length < 20) return null;
  const prefixHits = candidates.filter((c) => {
    if (!samePublisher(c)) return false;
    const cn = normalizeTitleForMatch(c.item.title);
    if (cn.length < 20) return false;
    return cn.startsWith(n) || n.startsWith(cn);
  });
  if (prefixHits.length !== 1) return null;
  return { candidate: prefixHits[0].item, kind: "prefix" };
}

/**
 * 合并直连候选进频道列表（纯函数，供单元测试；refreshNewsInner 的唯一合并入口）：
 * 1）先匹配：Google News 条目有同篇文章时补上原文链接（originalUrl/canonicalUrl），
 *    readable/readerStatus/articleReadable 标记改 true，urlStatus='title-matched'（与原生 direct 区分开）；
 *    rank、标题、来源、发布时间、url（仍是 Google 跳转链接，NEW 计算靠它）一律不动。
 * 2）再追加：没匹配上的候选按旧规则追加到末尾——每源 5 条、每频道 12 条、
 *    频道总共 22 条封顶；已补链的候选不再追加，同一篇文章不出现两次。
 */
export type MergeOptions = {
  /**
   * 直连优先构成（第一阶段配置化频道）：直连供给充足（可用直连 ≥6 条）时，
   * 列表 = Google 发现层前 5 条（标题匹配补链照常）+ 直连追加最多 12 条
   * （每源 6 条），总数 ≤17，可读率下限约 70%。直连供给不足时自动回退
   * 旧构成（Google 10 + 直连追加），Google 发现层始终兜底。
   * cn/global/gb 不启用，构成与旧行为完全一致。
   */
  directFirst?: boolean;
};

export function mergeSupplements(
  items: NewsItem[],
  candidates: DirectCandidate[],
  opts: MergeOptions = {},
): NewsItem[] {
  const usedUrls = new Set<string>();
  const out: NewsItem[] = items.map((it) => {
    const m = matchDirectLink(it, candidates);
    if (!m) {
      // P0.1：已解析条目（如 La Jornada 原文 403）与直连候选同题同源时
      // 只继承 RSS 摘要供 summary-only 降级，不改 URL/状态；标题须严格
      // 归一相等且来源一致，防错配。摘要不阻止后续全文抓取。
      if (!it.summary) {
        const n = normalizeTitleForMatch(it.title);
        const c = n ? candidates.find((x) =>
          normalizeTitleForMatch(x.item.title) === n &&
          x.item.source.trim().toLowerCase() === it.source.trim().toLowerCase() &&
          x.item.summary) : undefined;
        if (c) return { ...it, summary: c.item.summary, summaryKind: c.item.summaryKind };
      }
      return it;
    }
    usedUrls.add(normalizeUrl(m.candidate.url));
    let sourceDomain: string | undefined;
    try {
      sourceDomain = new URL(m.candidate.url).hostname
        .toLowerCase()
        .replace(/^www\./, "");
    } catch {
      sourceDomain = undefined;
    }
    return {
      ...it,
      originalUrl: m.candidate.url,
      canonicalUrl: m.candidate.canonicalUrl ?? m.candidate.url,
      ...(sourceDomain ? { sourceDomain } : {}),
      // 已靠标题补链拿到真实 URL，不再是待解析状态
      urlResolveStatus: undefined,
      urlStatus: "title-matched" as const,
      readable: true,
      readerStatus: "readable" as const,
      articleReadable: true,
      // P0.1：标题补链同源候选的 RSS 摘要可继承（同题同源），供全文
      // 失败时 summary-only 降级；条目已有摘要时不覆盖。
      ...(!it.summary && m.candidate.summary && it.source && summarySourcesConsistent(it.source, m.candidate.source)
        ? { summary: m.candidate.summary, summaryKind: m.candidate.summaryKind }
        : {}),
    };
  });
  // 直连优先判定：先数可用直连（未被匹配占用、与现有条目不重复的候选）
  const usableDirect = candidates.filter(
    (c) => !usedUrls.has(normalizeUrl(c.item.url)),
  ).length;
  const directFirst = Boolean(opts.directFirst) && usableDirect >= 6;
  const base = directFirst ? out.slice(0, 5) : out;
  // A match below the retained discovery rows must not consume its direct link.
  if (directFirst) {
    usedUrls.clear();
    for (const row of base) if (row.urlStatus==="title-matched" && row.originalUrl)
      usedUrls.add(normalizeUrl(row.originalUrl));
  }
  const perSourceCap = directFirst ? 6 : MAX_PER_SOURCE;
  const supplementCap = directFirst ? 12 : MAX_SUPPLEMENT_PER_CHANNEL;
  const totalCap = directFirst ? 17 : 22;
  const seenUrls = new Set(base.map((i) => normalizeUrl(i.url)));
  const seenTitles = new Set(
    base.filter(i=>i.urlStatus!=="google-news-unresolvable")
      .map((i) => normalizeTitleForMatch(i.title)).filter((t) => t.length > 0),
  );
  const perSourceCount = new Map<string, number>();
  let appended = 0;
  const result = [...base];
  // 两轮追加：首轮每源封顶保多样性；直连优先时次轮放开单源封顶补满
  // supplementCap——某源在生产出口被拦（如 Guardian/NPR 对机房 IP 403）
  // 降为单源时，可读率仍能达标，而不是卡在 55%。
  const ordered = directFirst ? interleavePublishers(candidates) : candidates;
  for (const cap of directFirst ? [perSourceCap, supplementCap] : [perSourceCap]) {
    for (const c of ordered) {
      if (result.length >= totalCap) break;
      if (appended >= supplementCap) break;
      if (usedUrls.has(normalizeUrl(c.item.url))) continue;
      if (seenUrls.has(normalizeUrl(c.item.url))) continue;
      const nt = normalizeTitleForMatch(c.item.title);
      if (nt && seenTitles.has(nt)) continue;
      const n = (perSourceCount.get(c.sourceLabel) ?? 0) + 1;
      if (n > cap) continue;
      perSourceCount.set(c.sourceLabel, n);
      seenUrls.add(normalizeUrl(c.item.url));
      if (nt) seenTitles.add(nt);
      appended++;
      result.push({ ...c.item, rank: result.length + 1 });
    }
  }
  return result;
}

// Keep feed order within each source. A third official feed gets a slot
// even if the first two could fill the whole channel by themselves.
function interleavePublishers(candidates: DirectCandidate[]) {
  const counts = new Map<string,number>();
  return candidates.map(c=>{
    const position=counts.get(c.sourceLabel) ?? 0;
    counts.set(c.sourceLabel,position+1);
    return {c,position};
  }).sort((a,b)=>Number(!!a.c.staleFeed)-Number(!!b.c.staleFeed) || a.position-b.position).map(row=>row.c);
}

export async function fetchChannelPool(ch:ChannelDef, deadline:number,
  deps:ChannelFetchDeps & {fetchDirect?:typeof fetchDirectCandidates} = {}) {
  if (Date.now() >= deadline) throw new Error("刷新预算已用完");
  // Each input is requested once per channel. Both paths keep their existing
  // concurrency, timeout, circuit and freshness controls.
  const [discovery,official] = await Promise.allSettled([
    fetchChannelItemsWithFallback(ch,deadline,deps),
    Promise.resolve().then(()=>(deps.fetchDirect ?? fetchDirectCandidates)(ch.id)),
  ]);
  const candidates = official.status==="fulfilled" ? official.value.filter(({item})=>!isBlockedSource(item) && !isLiveVideoItem(item) && !excludeFromChannel(ch.id,item)).filter(({item})=>{
    const url=item.canonicalUrl || item.originalUrl || item.url;
    return !!publisherLink({url_key:normalizeUrl(url),title:item.title,source:item.source,
      claim:item.claimedPublisherUrl ?? ""},url);
  }) : [];
  if (official.status==="rejected") console.warn("[news] 直连源暂不可用",ch.id,official.reason);
  const base = discovery.status==="fulfilled" ? filterLiveVideoItems(filterBlockedSources(discovery.value.items)).filter(item=>!excludeFromChannel(ch.id,item)) : [];
  // 新接单源频道保留完整的聚合列表，仅在聚合不可用时扩大直供占比。
  const supplementOnly = ["ca", "ar", "ua", "za", "ke", "cl"].includes(ch.id);
  // Reuse the same feed requests, but prefer the locally confirmed news
  // supply rather than using publisher-only links to fill direct slots.
  const localBodyCandidates = ch.id === "mn" ? candidates.filter(c=>!isPublisherOnly(c.item.canonicalUrl||c.item.url)) : [];
  const direct = ch.id === "mn" && localBodyCandidates.length>=6 ? localBodyCandidates : candidates;
  const items = mergeSupplements(base, direct, {
    directFirst: !base.length || (hasDirectRssConfig(ch.id) && !supplementOnly),
  }).slice(0, channelItemCap(ch.id));
  if (!items.length) throw discovery.status==="rejected" ? discovery.reason : new Error("没有可用来源");
  return {items,candidates};
}

/**
 * 刷新全部 34 个频道：拉 RSS → 对比归一化链接产生未读新内容集合 → 写库 → 剪枝过期翻译缓存。
 * 未读集合是粘性的：上次未读且仍在当前 Top 10 里的继续保留，加上本次新出现的；
 * 只有用户读了（markChannelRead）才清空，再刷新也不会悄悄抹掉。
 * 首次拉取（库中无旧快照）的频道新内容集合为空，避免全新安装时全部标 NEW。
 * 单个频道失败不影响其他频道，失败 id 记入 failed，不编造数据。
 *
 * R-02：互斥锁——已有刷新在进行时，后来的调用直接复用同一 Promise
 * （返回结果带 `shared: true`），不再另起一次刷新；单次总预算 110 秒，
 * 超预算未开始的频道记 failed，不无限拖下去。
 */
export async function refreshNews(retryIds?: ReadonlySet<string>): Promise<{
  updated: string[];
  failed: { id: string; error: string }[];
  version: string;
  fetchedAt: string;
  shared: boolean;
}> {
  if (refreshInFlight) {
    const r = await refreshInFlight;
    return { ...r, shared: true };
  }
  refreshStartedAt = Date.now();
  const run = refreshNewsInner(refreshStartedAt,retryIds);
  refreshInFlight = run;
  try {
    const r = await run;
    // 断供冻结状态机：全量轮次计数、部分重试只解冻不计数（见 freeze.ts）。
    recordRefreshOutcome({
      scope: retryIds ? "partial" : "full",
      updated: r.updated.length,
      total: retryIds ? retryIds.size : CHANNELS.length,
      fetchedAt: Date.parse(r.fetchedAt),
    });
    // Currents 影子源并行测试（2026-12-15）：主刷新完成后顺手影子拉取
    // cn/global/tech 记对比数据。不 await、不参与展示；无 key 静默跳过，
    // 失败只记 error 行（runCurrentsShadow 内部永不抛错），绝不拖慢或
    // 影响主刷新结果。每日硬上限在 currents.ts 内防配额打爆。
    if (!retryIds) void runCurrentsShadow(db).catch(() => undefined);
    return { ...r, shared: false };
  } finally {
    refreshInFlight = null;
  }
}

export type ChannelFetchDeps = {
  /** 主源（默认 fetchChannelTop10）；测试可注入 mock 模拟主源失败。 */
  fetchPrimary?: (ch: ChannelDef) => Promise<NewsItem[]>;
  /** 备用源（默认 fetchGdeltTop10）；测试可注入 mock。 */
  fetchBackup?: (ch: ChannelDef) => Promise<NewsItem[]>;
};

/**
 * 聚合来源的单频道拉取（与媒体直供并行，
 * 导出供单元测试用 mock 验证 failover，生产代码不为此硬造失败）：
 * 先调主源 Google News RSS；只有主源抛错（其内部 3 次重试已用完）或
 * 返回 0 条有效新闻时，才走备用 GDELT。备用成功（>=1 条）才替换；
 * 备用也失败或预算用尽时抛错，由 fetchChannelPool 检查媒体直供是否可用。
 */
export async function fetchChannelItemsWithFallback(
  ch: ChannelDef,
  deadlineMs: number,
  deps: ChannelFetchDeps = {},
): Promise<{ items: NewsItem[]; source: ChannelSource }> {
  const fetchPrimary = deps.fetchPrimary ?? fetchChannelTop10;
  const fetchBackup = deps.fetchBackup ?? fetchGdeltTop10;
  let primaryError = "";
  let primaryItems: NewsItem[] | null = null;
  try {
    primaryItems = await fetchPrimary(ch);
    if (primaryItems.length === 0) primaryError = "feed 返回 0 条有效新闻";
  } catch (err) {
    primaryError = (err as Error).message;
  }
  if (primaryItems && primaryItems.length > 0) {
    // Google News 条目：url 是 CBMi 加密跳转链接，先标记待解析；
    // refreshNewsInner 在直连标题补链之后用签名解析（googleNews.ts）
    // 补真实 URL，解析成功才标可读，失败保留原链接明确降级。
    // 站内阅读绝不拿中转链接当原文抓正文（见 resolveUrl.ts）。
    return {
      items: primaryItems.map((it) => ({
        ...it,
        id: normalizeUrl(it.url),
        googleNewsUrl: it.url,
        urlResolveStatus: "pending" as const,
        urlSource: "google-news",
        urlStatus: "google-news-unresolvable" as const,
        readable: false,
        readerStatus: "google-news-unresolvable" as const,
        articleReadable: false,
      })),
      source: "google-news",
    };
  }
  if (Date.now() > deadlineMs) {
    throw new Error(
      `主源失败（${primaryError || "0 条"}），刷新预算已用完，跳过备用`,
    );
  }
  let gdItems: NewsItem[];
  try {
    gdItems = await fetchBackup(ch);
  } catch (err) {
    throw new Error(
      `主源失败（${primaryError || "0 条"}），备用 GDELT 失败：${(err as Error).message}`,
    );
  }
  if (gdItems.length === 0) {
    throw new Error(`主源失败（${primaryError || "0 条"}），备用 GDELT 返回 0 条`);
  }
  return { items: gdItems, source: "gdelt" };
}

async function refreshNewsInner(startedAt: number,retryIds?:ReadonlySet<string>): Promise<{
  updated: string[];
  failed: { id: string; error: string }[];
  version: string;
  fetchedAt: string;
}> {
  const fetchedAt = startedAt;
  const deadline = startedAt + REFRESH_BUDGET_MS;
  const updated: string[] = [];
  const failed: { id: string; error: string }[] = [];

  // 并发上限 12（2026-12-22 本地演示提速：6→12），避免同时打 34 个请求
  const queue = CHANNELS.filter(ch=>!retryIds || retryIds.has(ch.id));
  const workers = Array.from({ length: 12 }, async () => {
    while (queue.length > 0) {
      // R-02：超预算就不再开新频道，已开的等它自己超时/完成
      if (Date.now() > deadline) {
        const rest = queue.splice(0);
        for (const ch of rest) {
          failed.push({ id: ch.id, error: "刷新超时预算（110 秒）已用完，本次跳过" });
        }
        return;
      }
      const ch = queue.shift()!;
      try {
        const { items: initialItems, candidates } = await fetchChannelPool(ch,deadline);
        let items = initialItems;
        // Google News 签名解析（2026-12-12）：标题补链后仍未解出的条目
        // 批量解析真实 URL（缓存优先、全局并发上限、受刷新预算约束）；
        // 成功标可读，失败保留原链接+失败原因，绝不虚标。解析层任何
        // 异常都不拖垮频道刷新。
        try {
          const gn = await applyGoogleNewsResolution(items, {
            deadlineMs: deadline,
          });
          items = gn.items;
          if (gn.stats.attempted > 0) {
            console.log(
              `[google-news] ${ch.id} 解析 ${gn.stats.resolved}/${gn.stats.attempted} 成功` +
                `（缓存命中 ${gn.stats.cacheHits}，失败 ${gn.stats.failed}）`,
            );
          }
        } catch (err) {
          console.warn(
            `[google-news] ${ch.id} 批量解析异常（条目保持未解析状态）：${(err as Error).message}`,
          );
        }
        const old = await db
          .select()
          .from(channelSnapshots)
          .where(eq(channelSnapshots.channelId, ch.id));
        const oldRow = old[0];
        const oldItems: NewsItem[] = oldRow
          ? (JSON.parse(oldRow.itemsJson) as NewsItem[])
          : [];
        const incoming = items.filter(item=>!excludeFromChannel(ch.id,item));
        items = oldRow ? retainRecentLinks(incoming,oldItems,oldRow.fetchedAt,fetchedAt,channelItemCap(ch.id),ch.id) : incoming;
        if (!items.length) throw new Error("没有符合频道范围的可用报道");
        // 粘住未读：上次未读且仍在当前 Top 10 里的，继续保留
        // NEW 只给全球新闻：非 global 频道不计算、不写入 newUrls
        const prevUnread = oldRow ? parseNewUrls(oldRow.newUrlsJson) : [];
        const newUrls = isNewMarkedChannel(ch.id)
          ? computeNewUrls(prevUnread, oldItems, incoming, Boolean(oldRow))
          : [];
        const hasNew = newUrls.length > 0 ? 1 : 0;
        // Replacing the feed and retiring the previous candidates must commit together.
        sqliteDb.transaction(() => {
          sqliteDb.run(`INSERT INTO channel_snapshots
            (channel_id,fetched_at,items_json,has_new,new_urls_json) VALUES(?,?,?,?,?)
            ON CONFLICT(channel_id) DO UPDATE SET fetched_at=excluded.fetched_at,
            items_json=excluded.items_json,has_new=excluded.has_new,new_urls_json=excluded.new_urls_json`,
            [ch.id,fetchedAt,JSON.stringify(items),hasNew,JSON.stringify(newUrls)]);
          stage(ch.id,items,fetchedAt);
        })();
        if (oldRow) rememberGroups(oldItems, ch.id === "global", oldRow.fetchedAt);
        // Official RSS supplements are kept outside the public channel snapshot.
        try {
          const extra = await supplementalFeed(incoming, deadline);
          await storePublisherFeeds(incoming, [...candidates, ...extra], fetchedAt);
        } catch (err) {
          console.warn(`[news] ${ch.id} RSS补充内容落库失败（不影响快照）：${(err as Error).message}`);
        }
        // 热点发现 A 路：写快照成功后，把该频道 items 逐条记入历史
        // （无关键词的不记；历史写入失败不影响本频道已更新，记日志即可）。
        try {
          await recordSnapshotHistory(db, ch.id, incoming.map(i=>({...i,url:i.canonicalUrl ?? i.originalUrl ?? i.url})), fetchedAt);
        } catch (err) {
          console.warn(`[news] ${ch.id} 热点历史写入失败（不影响快照）：${(err as Error).message}`);
        }
        updated.push(ch.id);
      } catch (err) {
        failed.push({ id: ch.id, error: (err as Error).message });
      }
    }
  });
  await Promise.all(workers);

  // 热点发现剪枝：删 48 小时前的历史与浏览事件，别让库无限涨。
  try {
    await pruneHotData(db, Date.now());
  } catch (err) {
    console.warn("[news] 热点数据剪枝失败：", (err as Error).message);
  }

  // Google News 解析缓存剪枝：删 7 天前的 GN 缓存行。
  await pruneGoogleNewsCache(Date.now());

  // 正文译文缓存剪枝（2026-12-23 加）：删 14 天前的 article_translations 行，
  // 此前只写不删会无限膨胀；失败只告警，不挡刷新。
  try {
    const pruned = await pruneArticleTranslations(14 * 24 * 60 * 60 * 1000, Date.now());
    if (pruned > 0) console.log(`[news] pruned ${pruned} stale article translations`);
  } catch (err) {
    console.warn("[news] 正文译文缓存剪枝失败：", (err as Error).message);
  }

  // 剪枝：删除已不在任何快照中的标题对应的翻译缓存
  try {
    const rows = await db.select().from(channelSnapshots);
    const liveKeys = new Set<string>();
    const liveFeeds = new Set<string>();
    for (const row of rows) {
      const items = JSON.parse(row.itemsJson) as NewsItem[];
      for (const it of items) {
        liveKeys.add(itemKey(row.channelId, it.url, it.title, CHANNEL_MAP[row.channelId]?.lang));
        liveFeeds.add(normalizeUrl(it.canonicalUrl || it.originalUrl || it.url));
      }
    }
    await prunePublisherBodies(liveFeeds, Date.now()).catch(err =>
      console.warn("[news] RSS 正文缓存清理失败", (err as Error).message));
    const cached = await db.select({ itemKey: translations.itemKey }).from(translations);
    const stale = [...new Set(cached.map((c) => c.itemKey))].filter(
      (k) => !liveKeys.has(k),
    );
    for (const k of stale) {
      await db.delete(translations).where(eq(translations.itemKey, k));
    }
    if (stale.length > 0) console.log(`[news] pruned ${stale.length} stale translation keys`);
  } catch (err) {
    console.warn("[news] prune translations failed:", (err as Error).message);
  }

  return {
    updated,
    failed,
    version: versionFrom(fetchedAt),
    fetchedAt: new Date(fetchedAt).toISOString(),
  };
}

/**
 * 阅读后清除某频道的 NEW 标记与未读新内容集合（服务端持久化）。
 * R-07：按实际影响行数返回——频道 id 未知时 known=false；已知频道但
 * 尚无快照行时 updated=0（不是“未知频道”，调用方据此返回 200 而非 404）。
 */
export async function markChannelRead(
  channelId: string,
): Promise<{ known: boolean; updated: number }> {
  if (!CHANNEL_MAP[channelId]) return { known: false, updated: 0 };
  // 先查行：无快照行时 updated=0；只有该行确实有未读新内容（newUrls
  // 非空）时这次清除才算 updated=1——重复读同一频道第二次应返回 0，
  // 而不是行存在就永远返回 1。
  const rows = await db
    .select({
      id: channelSnapshots.channelId,
      newUrlsJson: channelSnapshots.newUrlsJson,
    })
    .from(channelSnapshots)
    .where(eq(channelSnapshots.channelId, channelId));
  if (rows.length === 0) return { known: true, updated: 0 };
  let unread = 0;
  try {
    unread = (JSON.parse(rows[0].newUrlsJson ?? "[]") as unknown[]).length;
  } catch {
    unread = 0;
  }
  await db
    .update(channelSnapshots)
    .set({ hasNew: 0, newUrlsJson: "[]" })
    .where(eq(channelSnapshots.channelId, channelId));
  return { known: true, updated: unread > 0 ? 1 : 0 };
}

export async function hasAnySnapshot(): Promise<boolean> {
  const rows = await db.select({ id: channelSnapshots.channelId }).from(channelSnapshots);
  return rows.length > 0;
}

/**
 * 内置演示快照兜底（2026-12-10 加，应对“老师电脑上没代理、首次启动 0 条”的致命场景）。
 *
 * 背景：data/ 在 .gitignore 里不进仓库，新克隆的机器首次启动时库是空的；
 * 若当时又没开代理（老师电脑上不会开 Clash），首次拉取 34 个频道全失败，
 * 页面就是一个空地球。server/seed-snapshot.json 随代码提交（见
 * scripts/export-seed.ts，演示前在一台能拉新闻的机器上重新导出），
 * 库为空时先把它写入库：演示一定有内容，刷新失败也继续显示这份快照。
 * NEW 标记清零（首次打开不应满屏 NEW）；快照损坏/缺失时只记日志、不让启动崩掉。
 * 库里已有数据时什么都不做——绝不覆盖老师/用户已有的新快照。
 */
export async function loadSeedSnapshot(): Promise<{
  loaded: boolean;
  channels: number;
  items: number;
  exportedAt: string;
}> {
  const empty = { loaded: false, channels: 0, items: 0, exportedAt: "" };
  if (await hasAnySnapshot()) return empty;
  const seedPath = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "seed-snapshot.json",
  );
  if (!existsSync(seedPath)) {
    console.log("[boot] 无内置快照（server/seed-snapshot.json 不存在），按原流程首次拉取");
    return empty;
  }
  try {
    const raw = JSON.parse(readFileSync(seedPath, "utf-8")) as {
      exportedAt?: string;
      channels?: {
        channelId: string;
        fetchedAt: number;
        items: NewsItem[];
      }[];
    };
    const list = (raw.channels ?? []).filter(
      (c) =>
        CHANNEL_MAP[c.channelId] &&
        typeof c.fetchedAt === "number" &&
        Array.isArray(c.items) &&
        c.items.length > 0,
    );
    if (list.length === 0) {
      console.warn("[boot] 内置快照为空或损坏，跳过");
      return empty;
    }
    for (const c of list) {
      await db
        .insert(channelSnapshots)
        .values({
          channelId: c.channelId,
          fetchedAt: c.fetchedAt,
          itemsJson: JSON.stringify(c.items),
          hasNew: 0,
          newUrlsJson: "[]",
        })
        .onConflictDoNothing();
    }
    const items = list.reduce((n, c) => n + c.items.length, 0);
    console.log(
      `[boot] 已从内置快照恢复 ${list.length} 个频道、${items} 条头条（快照更新于 ${raw.exportedAt ?? "未知"}）；无代理也能演示，刷新失败时仍显示该快照`,
    );
    return {
      loaded: true,
      channels: list.length,
      items,
      exportedAt: raw.exportedAt ?? "",
    };
  } catch (err) {
    console.warn("[boot] 内置快照读取失败，跳过：", (err as Error).message);
    return empty;
  }
}
