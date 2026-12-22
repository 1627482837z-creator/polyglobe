import { sqliteDb as sql } from "./db";
import { ArticleError, fetchArticle, type ArticleResult } from "./article";
import { getFreshVerdict, MIN_QUEUE_RETRY_MS, SHORT_TTL_CATEGORIES } from "./articleVerdicts";
import { realUrlKey, clusterChannels } from "./events";
import { CHANNELS } from "./channels";
import { cleanFeedSummary, normalizeUrl } from "./rss";
import { publisherLink } from "./publicationGate";
import { isPublisherOnly } from "./domainAliases";
import { isLivePromoSummary } from "./summaryGovernance";
import { assess, DAY, digest, fingerprint, POLICY, type Candidate } from "./publicationGate";
import { currentEditionProof } from "./publisherIdentity";
import type { NewsItem } from "./schema";
import type { QueueCandidate } from "./verifyQueue";
import { isBlockedSource } from "./sourceBlocklist";
import { isLiveVideoItem } from "./liveVideoFilter";
import { excludeFromChannel } from "./channelRelevance";

type Row = Candidate & { fingerprint: string; generation: number; retry_at: number; reason: string | null };
type Member = Row & { channel: string; metadata: string; seen: number };
type Publication = Member & { id: string; checked: number; expires: number; proof: string; unread: number };
export const HISTORY_WINDOW = 3 * DAY;
/** 2026-12-19 Ethan：各国频道约10篇；中国与全球综合保持现状。 */
export const channelItemCap = (channel: string) =>
  channel === "cn" || channel === "global" ? Infinity : 10;

export function stage(channel: string, items: NewsItem[], seen: number) {
  sql.transaction(() => {
    sql.run("DELETE FROM vf_members WHERE channel=?", [channel]);
    const add = sql.query(`INSERT OR IGNORE INTO vf_candidates
      (fingerprint,url_key,title,source,claim,discovered,reason) VALUES (?,?,?,?,?,?,?)`);
    const link = sql.query("INSERT OR IGNORE INTO vf_members VALUES(?,?,?,?)");
    for (const item of items) {
      if (isBlockedSource(item) || isLiveVideoItem(item) || excludeFromChannel(channel,item)) continue; // 不符合展示规则的候选不入池
      const key = realUrlKey(item) || realUrlKey({ ...item, canonicalUrl: item.url });
      const c = { url_key: key || item.url, title: item.title, source: item.source, claim: item.claimedPublisherUrl || "" };
      const fp = fingerprint(c);
      add.run(fp,c.url_key,c.title,c.source,c.claim,seen,key ? null : "unresolved");
      const { rank, url, publishedAt, publishedAtKind, publishedAtPrecision, urlSource, canonicalUrl, originalUrl } = item;
      const summary = !isPublisherOnly(c.url_key) && (item.summaryKind === "rss-description" || item.summaryKind === "rss-content") &&
        cleanFeedSummary(item.summary ?? null, item.title, item.source);
      const previous = Date.parse(item.lastSeenAt ?? "");
      const observed = Number.isFinite(previous) ? Math.min(previous,seen) : seen;
      link.run(channel,fp,JSON.stringify({ rank,url,publishedAt,publishedAtKind,publishedAtPrecision,urlSource,canonicalUrl,originalUrl,
        summary:summary || undefined,summaryKind:summary ? item.summaryKind : undefined }),observed);
    }
  })();
}

export function restorePool() {
  // Audit persisted bytes on startup, outside the request path.
  auditBodies();
  for (const r of sql.query("SELECT channel_id,items_json,fetched_at FROM channel_snapshots").all() as
    {channel_id:string;items_json:string;fetched_at:number}[]) {
    stage(r.channel_id,JSON.parse(r.items_json),r.fetched_at);
  }
}

const members = " FROM vf_members m JOIN vf_candidates c USING(fingerprint) ";
const published = members + `JOIN vf_publications p USING(fingerprint)
  JOIN vf_bodies b ON b.id=p.id WHERE p.policy=? AND p.checked<=? AND p.expires>?
  AND m.seen>? AND c.reason='pass'`;
function seal(fp:string, checked:number, expires:number, proof:string) {
  return digest(JSON.stringify([POLICY,fp,checked,expires,proof]));
}
function excludesMembership(r: Member) {
  return excludeFromChannel(r.channel,{title:r.title,source:r.source,url:r.url_key});
}
function valid(r: Publication) {
  if (isPublisherOnly(r.url_key) || isBlockedSource({source:r.source,url:r.url_key}) || isLiveVideoItem({title:r.title,url:r.url_key}) || excludesMembership(r)) return false;
  if (r.fingerprint !== fingerprint(r) || r.id !== seal(r.fingerprint,r.checked,r.expires,r.proof)) return false;
  try {
    const p = JSON.parse(r.proof);
    return (!p.editionProof || currentEditionProof(r.source,p.publisher,p.editionProof)) &&
      p.full === true && /^[a-f0-9]{64}$/.test(p.completeTextHash) &&
      p.landing && p.title && p.publisher && p.strategy && p.score >= .82 &&
      ((p.paragraphs >= 3 && p.chars >= 220) ||
        (r.source === "新华网" && p.strategy === "dom-site:#detail" &&
         p.shortDispatch === "xinhua-editor-v1" && p.paragraphs >= 2 && p.chars >= 150) ||
        (r.source === "中国新闻网" && p.strategy === "dom-publisher:chinanews.com.cn" &&
         p.shortDispatch === "chinanews-editor-v1" && p.paragraphs >= 2 && p.chars >= 95)) &&
      typeof p.pollution === "number" && p.pollution <= .10 && p.hash?.length === 64 &&
      r.expires <= r.checked + DAY;
  } catch { return false; }
}
function eligible(now:number,fp?:string) {
  return (sql.query("SELECT c.*,m.channel,m.metadata,m.seen,p.*" + published +
    (fp ? " AND p.fingerprint=?" : "")+" ORDER BY m.channel,m.rowid").all(POLICY,now,now,now-DAY,...(fp ? [fp] : [])) as Publication[]).filter(valid);
}

// The queue sees the entire active pool, including never-published items.
// Legacy ok rows do not grant eligibility or suppress new verification.
export function queueChannels(now=Date.now()) {
  const ready = new Set(eligible(now).map(r => r.fingerprint));
  const rows = sql.query("SELECT c.*,m.*" + members + "WHERE m.seen>? ORDER BY m.rowid").all(now-DAY) as Member[];
  const groups = new Map(CHANNELS.map(ch => [ch.id, [] as NewsItem[]]));
  for (const r of rows) {
    if (isPublisherOnly(r.url_key) || isBlockedSource({source:r.source,url:r.url_key}) || isLiveVideoItem({title:r.title,url:r.url_key}) || excludesMembership(r)) continue;
    const item: NewsItem & { fingerprint:string } = { ...JSON.parse(r.metadata),source:r.source,title:r.title,fingerprint:r.fingerprint };
    item.readerState = r.reason === "unresolved" ? "unresolvable" : ready.has(r.fingerprint)
      ? "verified-full" : r.retry_at > now ? "verified-failed" : "unverified";
    groups.get(r.channel)?.push(item);
  }
  return Array.from(groups, ([id,items]) => ({id,items:items.slice(0,channelItemCap(id))}));
}

export async function verifyCandidate(c: QueueCandidate, read = fetchArticle) {
  const start = Date.now();
  const row = sql.query("SELECT c.*" + members + `WHERE c.url_key=? AND c.title=? AND c.source=?
    AND (? IS NULL OR c.fingerprint=?) AND c.retry_at<=? AND m.seen>? AND (c.reason IS NULL OR c.reason!='unresolved') ORDER BY m.rowid LIMIT 1`)
    .get(c.key,c.title,c.source,c.fingerprint ?? null,c.fingerprint ?? null,start,start-DAY) as Row | null;
  if (!row || isPublisherOnly(row.url_key) || eligible(start,row.fingerprint).length) return {fetchAttempts:["cache"]};
  const fp = row.fingerprint;
  const generation = row.generation + 1;
  sql.run("UPDATE vf_candidates SET generation=? WHERE fingerprint=?", [generation,fp]);
  let a: ArticleResult | undefined, error: unknown;
  try {
    a = await read(c.url,{title:c.title,source:c.source},{origin:"queue",requirePage:true});
  } catch (e) { error = e; }
  const verdict = await getFreshVerdict(c.key);
  const now = Date.now();
  let result:ReturnType<typeof assess> | undefined;
  if(a) {
    try { result = assess(row,a); }
    catch { result = {reason:"missing-evidence"}; }
  }
  const reason = result?.reason === "summary" ? "summary/" + (verdict?.category ?? "no-content") :
    result?.reason ?? (error instanceof ArticleError ? error.category : null) ?? "queue-error";
  const checked = now;
  const expires = Math.min(now+DAY,verdict?.expiresAt ?? now+DAY);
  const retry = verdict?.verdict === "failed"
    ? Math.max(verdict.expiresAt,verdict.retryAfterUntil ?? 0,
        SHORT_TTL_CATEGORIES.has(verdict.category ?? "") ? verdict.checkedAt + MIN_QUEUE_RETRY_MS : 0)
    : now + (reason === "queue-error" || error ? 1 : 6)*3600000;
  const committed = sql.transaction(() => {
    const accepted = sql.run(`UPDATE vf_candidates SET reason=?,retry_at=? WHERE fingerprint=? AND generation=?
      AND EXISTS(SELECT 1 FROM vf_members WHERE fingerprint=? AND seen>?)`,
      [reason,reason === "pass" ? 0 : retry,fp,generation,fp,now-DAY]);
    if (!accepted.changes) {
      sql.run("INSERT INTO vf_attempts(fingerprint,checked,policy,reason) VALUES(?,?,?,?)",[fp,checked,POLICY,"superseded"]);
      return false;
    }
    sql.run("INSERT INTO vf_attempts(fingerprint,checked,policy,reason) VALUES(?,?,?,?)",[fp,checked,POLICY,reason]);
    sql.run("DELETE FROM vf_publications WHERE fingerprint=?", [fp]);
    if (result?.reason === "pass") {
      const body = JSON.stringify(result.article);
      const proof = JSON.stringify({...result.proof,hash:digest(body)});
      const id = seal(fp,checked,expires,proof);
      sql.run("INSERT INTO vf_bodies VALUES(?,?)",[id,body]);
      sql.run("INSERT INTO vf_publications VALUES(?,?,?,?,?,?,?)",[fp,id,checked,expires,POLICY,proof,row.reason === "pass" ? 0 : 1]);
    }
    return true;
  })();
  if (error) throw error;
  if (!committed) throw new ArticleError(409,"obsolete candidate","no-content",{fetchAttempts:a?.fetchAttempts,fetchOrigin:a?.fetchOrigin});
  if (!result || result.reason !== "pass") throw new ArticleError(422,reason,"no-content",{
    fetchAttempts:a?.fetchAttempts,fetchOrigin:a?.fetchOrigin,
  });
  return a!;
}

// 阅读级标准：用户点开实时抓到的正文也可验证。只在 assess 通过时晋升为
// 已验证并落库；不通过不写失败判定，留给后台队列按原节奏处理，不污染重试口径。
export function recordUserVerification(urls: string[], title: string, source: string, a: ArticleResult): boolean {
  try {
    const now = Date.now();
    const keys = [...new Set(urls.filter(Boolean).map(u => normalizeUrl(u)))];
    if (!keys.length) return false;
    const row = sql.query("SELECT c.*" + members + `WHERE c.url_key IN (${keys.map(() => "?").join(",")})
      AND c.title=? AND c.source=? AND m.seen>? AND (c.reason IS NULL OR c.reason!='unresolved')
      ORDER BY m.rowid LIMIT 1`).get(...keys, title, source, now - DAY) as Row | null;
    if (!row || isPublisherOnly(row.url_key) || eligible(now, row.fingerprint).length) return false;
    const result = assess(row, a);
    if (result.reason !== "pass") return false;
    const fp = row.fingerprint;
    const checked = now, expires = now + DAY;
    return sql.transaction(() => {
      const accepted = sql.run(`UPDATE vf_candidates SET reason='pass',retry_at=0
        WHERE fingerprint=? AND EXISTS(SELECT 1 FROM vf_members WHERE fingerprint=? AND seen>?)`,
        [fp, fp, now - DAY]);
      if (!accepted.changes) return false;
      sql.run("INSERT INTO vf_attempts(fingerprint,checked,policy,reason) VALUES(?,?,?,?)", [fp, checked, POLICY, "pass"]);
      sql.run("DELETE FROM vf_publications WHERE fingerprint=?", [fp]);
      const body = JSON.stringify(result.article);
      const proof = JSON.stringify({ ...result.proof, hash: digest(body) });
      const id = seal(fp, checked, expires, proof);
      sql.run("INSERT INTO vf_bodies VALUES(?,?)", [id, body]);
      sql.run("INSERT INTO vf_publications VALUES(?,?,?,?,?,?,?)", [fp, id, checked, expires, POLICY, proof, 0]);
      return true;
    })();
  } catch { return false; }
}

export function auditBodies(now=Date.now()) {
  const rows = sql.query("SELECT id FROM vf_publications WHERE expires>? AND policy=?").all(now,POLICY) as {id:string}[];
  for(const {id} of rows) readPublished(id,now);
}

export function prunePublications(now=Date.now()) {
  sql.transaction(() => {
    sql.run("DELETE FROM vf_publications WHERE expires<=? OR policy<>?",[now,POLICY]);
    sql.run("DELETE FROM vf_bodies WHERE NOT EXISTS (SELECT 1 FROM vf_publications p WHERE p.id=vf_bodies.id)");
    sql.run("DELETE FROM vf_exposure WHERE seen<?",[now-DAY]);
  })();
}
export function markPublishedRead(channel:string) {
  if (channel !== "global") return 0;
  return sql.run("UPDATE vf_publications SET unread=0 WHERE unread=1 AND fingerprint IN (SELECT fingerprint FROM vf_members WHERE channel='global')").changes ? 1 : 0;
}

// The article cache records failures even when an item has not yet been
// adjudicated by the background publication verifier. Use that same evidence
// in every channel. This is a visibility rule, not a new extraction verdict.
type NegativePreview = {url_key:string; category:string|null; expires_at:number; summary_qualified:number|null; summary_kind:string|null};
function activePreviewFailures(now:number) {
  return sql.query(`SELECT DISTINCT c.url_key,v.category,v.expires_at,v.summary_qualified,v.summary_kind
    FROM vf_members m JOIN vf_candidates c USING(fingerprint)
    JOIN article_verdicts v ON v.url_key=c.url_key
    WHERE m.seen>? AND m.seen<=? AND v.verdict='failed'
      AND v.checked_at<=? AND v.expires_at>?`)
    .all(now-HISTORY_WINDOW,now,now,now) as NegativePreview[];
}
const HARD_PREVIEW_FAILURES = new Set(["blocked","paywall","js-required","no-content","not-found","title-mismatch","invalid-url"]);
export function nextPreviewFailureExpiry(now:number):number {
  return Math.min(Infinity,...activePreviewFailures(now).map(r=>r.expires_at));
}

export function publicChannels(now=Date.now(), includeLinks=false) {
  const groups = new Map(CHANNELS.map(ch => [ch.id, [] as NewsItem[]]));
  const unread = new Set<string>();
  const rows = eligible(now);
  for (const r of rows) {
    const m = JSON.parse(r.metadata);
    const expires = Math.min(r.expires,r.seen+DAY);
    const item: NewsItem = {
      rank:m.rank, title:r.title, source:r.source, url:r.url_key, id:r.id, publicationId:r.id, storyId:r.fingerprint,
      canonicalUrl:r.url_key,sourceDomain:new URL(r.url_key).hostname,
      publishedAt:m.publishedAt,publishedAtKind:m.publishedAtKind,publishedAtPrecision:m.publishedAtPrecision,
      urlStatus:"resolved",urlSource:m.urlSource, readerState:"verified-full",readable:true, articleReadable:true,
      articleVerdict:"verified-readable",articleCheckedAt:new Date(r.checked).toISOString(),
      articleVerdictExpiresAt:new Date(expires).toISOString(),lastSeenAt:new Date(r.seen).toISOString(),
    };
    groups.get(r.channel)?.push(item);
    if (r.channel === "global" && r.unread) unread.add(r.id);
  }
  if (includeLinks) {
    // A shared body can be current in one channel and historical in another.
    const membership = (r: Member) => r.channel + ":" + r.fingerprint;
    const ready = new Set(rows.map(membership));
    const negative = new Map(activePreviewFailures(now).map(r=>[r.url_key,r]));
    const candidates = sql.query("SELECT c.*,m.*"+members+"WHERE m.seen>? AND m.seen<=? ORDER BY m.rowid").all(now-HISTORY_WINDOW,now) as Member[];
    for (const r of candidates) {
      if (isBlockedSource({source:r.source,url:r.url_key}) || isLiveVideoItem({title:r.title,url:r.url_key}) || excludesMembership(r) || ready.has(membership(r)) || r.fingerprint !== fingerprint(r) ||
          /mismatch|conflict|unresolved|integrity|not-found|unsafe|invalid-url|foreign-text/.test(r.reason ?? "")) continue;
      const m = JSON.parse(r.metadata);
      const url = publisherLink(r,m.canonicalUrl || m.originalUrl || m.url);
      if (!url) continue;
      const failure = negative.get(r.url_key);
      const limited = r.retry_at > now || !!failure;
      const historical = r.seen <= now-DAY;
      if (historical && ((r.reason && r.reason !== "pass") || failure)) continue;
      const linkOnly = historical || isPublisherOnly(url);
      const summary = linkOnly || isLivePromoSummary(m.summary) ? undefined : m.summary;
      // A qualified publisher-provided RSS summary is useful, but never
      // represents a verified full article. Other hard failures stay in the
      // candidate pool and are excluded only while the stored verdict is fresh.
      const qualifiedSummary = !!summary && failure?.summary_qualified === 1 && failure.summary_kind === m.summaryKind;
      if (failure && HARD_PREVIEW_FAILURES.has(failure.category ?? "") &&
          !qualifiedSummary && !linkOnly) continue;
      const displayedSummary = failure && !qualifiedSummary ? undefined : summary;
      groups.get(r.channel)?.push({
        rank:m.rank, title:r.title, source:r.source, storyId:r.fingerprint,
        url, canonicalUrl:url, sourceDomain:new URL(url).hostname,
        publishedAt:m.publishedAt,publishedAtKind:m.publishedAtKind,publishedAtPrecision:m.publishedAtPrecision,
        urlStatus:"resolved", urlSource:m.urlSource, readable:false, articleReadable:false,
        readerState:linkOnly ? "publisher-only" : limited ? (displayedSummary ? "summary-only" : "verified-failed") : "unverified",
        summary:displayedSummary, summaryKind:displayedSummary ? m.summaryKind : undefined,
        historical, lastSeenAt:new Date(r.seen).toISOString(),
        previewExpiresAt:new Date(historical ? r.seen+HISTORY_WINDOW :
          Math.min(r.seen+DAY,r.retry_at > now ? r.retry_at : Infinity,failure?.expires_at ?? Infinity)).toISOString(),
      });
    }
    const tier = (i:NewsItem) => i.historical ? 3 : i.publicationId ? 0 : i.readerState==="unverified" ? 1 : 2;
    for (const items of groups.values()) items.sort((a,b)=>tier(a)-tier(b)||a.rank-b.rank);
  }
  const clustered = clusterChannels(Array.from(groups,([channelId,items])=>({channelId,items})));
  return clustered.map(({channelId,items:all}) => { const items=all.slice(0,channelItemCap(channelId)); return {
    channelId, items:items.map((it,i)=>({...it,rank:i+1})),
    newUrls:channelId === "global" ? items.filter(i=>unread.has(i.publicationId!)).map(i=>normalizeUrl(i.url)) : [],
  }; });
}

export function readPublished(id:string,now=Date.now()) {
  const query = "SELECT c.*,m.channel,m.metadata,m.seen,p.*,b.body" + published + " AND p.id=?";
  const params = [POLICY,now,now,now-DAY,id] as const;
  type BodyRow = Publication & {body:string};
  const r = sql.query(query + " LIMIT 1").get(...params) as BodyRow | null;
  if (!r) return null;
  // The same verified body can have a second, valid channel membership.
  // Keep the usual read hot path unchanged; only look for alternatives when
  // the first stored membership is excluded by the new relevance policy.
  const selected = excludesMembership(r)
    ? (sql.query(query).all(...params) as BodyRow[]).find(valid)
    : valid(r) ? r : null;
  if (!selected) return null;
  if (digest(selected.body) !== JSON.parse(selected.proof).hash) {
    sql.transaction(() => {
      sql.run("DELETE FROM vf_publications WHERE id=?",[id]);
      sql.run("UPDATE vf_candidates SET reason='integrity',retry_at=0 WHERE fingerprint=?",[selected.fingerprint]);
    })();
    return null;
  }
  return {...JSON.parse(selected.body) as ArticleResult,fetchAttempts:["verified-cache"]};
}

export function exposure(page:string,id:string,now=Date.now()) {
  if (!/^[a-z0-9-]{12,64}$/i.test(page)) return false;
  return sql.run("INSERT OR IGNORE INTO vf_exposure VALUES(?,?,?)",[page,id,now]).changes === 1;
}
export function publicationStats(now=Date.now()) {
  const collected = sql.query("SELECT DISTINCT c.fingerprint,c.reason,c.url_key" + members + "WHERE m.seen>?").all(now-DAY) as Row[];
  const rows = collected.filter(r=>!isPublisherOnly(r.url_key));
  const failures:Record<string,number> = {};
  for(const r of rows) if(r.reason && r.reason!=="pass") failures[r.reason]=(failures[r.reason]??0)+1;
  const live = new Set(eligible(now).map(r=>r.fingerprint));
  const channels = publicChannels(now,true);
  const all = channels.flatMap(c=>c.items);
  const listed = all.filter(i=>i.publicationId);
  const history = all.filter(i=>i.historical).length;
  const degraded = channels.map(({channelId,items})=>{
    const current = items.filter(i=>!i.historical).length;
    const lastSeenAt = items.map(i=>i.lastSeenAt!).sort().at(-1) ?? null;
    return {channelId,current,history:items.length-current,lastSeenAt,
      status:!items.length ? "empty" : !current ? "history-only" : current<5 ? "low" : "ok"};
  });
  const exposed = new Set((sql.query("SELECT DISTINCT publication FROM vf_exposure WHERE seen>?").all(now-DAY) as {publication:string}[]).map(r=>r.publication));
  const aggregate = sql.query("SELECT COUNT(*) AS discovered,COUNT(DISTINCT url_key) AS distinctUrls FROM vf_candidates").get();
  return {policy:POLICY,scope:"active-24h",aggregate,headlines:all.length-history,originalLinks:all.length-history-listed.length,
    historyLinks:history,visibleWithHistory:all.length,channelHealth:degraded,
    unresolved:rows.filter(r=>r.reason==="unresolved").length,
    pending:rows.filter(r=>!r.reason).length,stale:rows.filter(r=>r.reason==="pass" && !live.has(r.fingerprint)).length,
    collected:collected.length,publisherOnly:collected.length-rows.length,checked:rows.filter(r=>r.reason && r.reason!=="unresolved").length,
    passed:rows.filter(r=>r.reason==="pass").length,publishable:live.size,listed:listed.length,
    displayed:listed.filter(i=>exposed.has(i.publicationId!)).length,failures};
}
