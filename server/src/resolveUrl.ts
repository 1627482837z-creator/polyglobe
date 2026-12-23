/**
* 统一文章 URL 解析服务（2026-12-10 加，站内阅读彻底改造的一部分）。
*
* 背景：Google News RSS 给的链接是加密跳转 URL
* （news.google.com/rss/articles/CBMi…），CBMi 令牌本身是加密的不透明
* 数据，解码后没有原文地址（2026-12-10 旧结论到此为止是对的）；但
* 2026-12-12 实测确认：中转页下发的签名参数（data-n-a-sg/ts）经
* batchexecute Fbv4je 接口可换回真实原文 URL（见 googleNews.ts，
* 机制参考 MIT 许可的 dariandanciu/google-news-url-decoder 并已用线上
* 真实条目验证）。所以 Google News 条目现在先经 googleNews.ts 解析出
* canonicalUrl，再按普通原文 URL 抓取校验；解析失败才明确标记失败
* 降级。直连源（媒体官方 RSS 等）仍直接给真实 URL，与解析互为补充。
* 本模块负责把候选 URL 解析、校验成可信原文地址，绝不靠标题模糊
* 搜索去“猜”原文，有真实 URL 时绝不再请求 CBMi 中转页抓正文。
*
* 职责：
* 1. 校验 URL（SSRF 防护：只 http/https、只 80/443、屏蔽内网/保留地址）；
* 2. 跟随 HTTP 重定向（手动跟随，每跳都校验，防恶意重定向到内网）；
* 3. Google News 中转链接先签名解析为真实 URL，失败明确标记不误判；
* 4. 处理 canonical 标签（只接受同站 canonical）；
* 5. 验证最终页面标题与期望新闻标题是否匹配（不匹配就失败，不编造）。
*
* 失败分类（failureCode）：'google-news' | 'invalid-url' | 'http-error' |
* 'timeout' | 'blocked' | 'title-mismatch' | 'no-content' | 'js-required' |
* 'paywall'。调用方按 code 降级展示，不得把失败伪装成成功。
*/
import net from "node:net";
import {
ProxyTunnelError,
ProxyTlsError,
ProxyHttpError,
parseRetryAfterMs,
fetchTextViaProxyDetailed,
invalidateProxyCache,
resolveProxyConfig,
} from "./proxyFetch";
import { decodeEntities } from "./decodeEntities";
import { decodeBuffer } from "./charset";
import {
BoundedSemaphore,
MAX_ARTICLE_BODY_BYTES,
MAX_ARTICLE_COMPRESSED_BYTES,
MAX_CONCURRENT_ARTICLE_FETCHES,
ResponseTooLargeError,
checkResponseHeaders,
readArticleBodyCapped,
} from "./limits";
import { resolveGoogleNewsUrl } from "./googleNews";

export type UrlFailureCode =
| "google-news"
| "invalid-url"
| "http-error"
| "timeout"
| "blocked"
| "rate-limited"
| "not-found"
| "server-error"
| "network"
| "title-mismatch"
| "no-content"
| "js-required"
| "paywall";

export type UrlResolution =
| {
status: "ok";
/** 请求的 URL（归一化后；Google News 条目保留原始中转链接） */
url: string;
/** 跟随重定向后的最终 URL */
finalUrl: string;
/** 同站 canonical（有则用它当规范地址）；Google News 条目为解析出的真实 URL */
canonicalUrl?: string;
/** 原始 Google News 中转链接（经签名解析进入时才有，字段分离不覆盖） */
googleNewsUrl?: string;
/** 真实原文所在域名（Google News 解析成功时才有） */
sourceDomain?: string;
/** Google News 解析状态（经签名解析进入时才有） */
urlResolveStatus?: "resolved" | "failed";
/** 页面标题（og:title 优先） */
title: string;
/** 抓到的 HTML（已按 charset 解码） */
html: string;
/** V2：页面超 6MB 被截断读取（正文质量校验在 article.ts，不过则降级） */
truncated?: boolean;
/** V2：实际读取的解压后字节数 */
bodyBytes?: number;
contentType: string | null;
}
| {
status: "failed";
url: string;
failureCode: UrlFailureCode;
failureReason: string;
/** 原文站 HTTP 状态（403/404/5xx 等，分类与 TTL 分级用） */
httpStatus?: number;
retryAfterMs?: number;
/** 原始 Google News 中转链接（经签名解析进入时才有） */
googleNewsUrl?: string;
/** 解析出的真实 URL（解析成功但正文抓取/校验失败时才有） */
canonicalUrl?: string;
sourceDomain?: string;
urlResolveStatus?: "resolved" | "failed";
urlResolveError?: string;
};

export class UrlResolveError extends Error {
code: UrlFailureCode;
status: number;
httpStatus?: number;
constructor(code: UrlFailureCode, status: number, message: string, httpStatus?: number, readonly retryAfterMs?: number) {
super(message);
this.code = code;
this.status = status;
this.httpStatus = httpStatus;
}
}

const FETCH_TIMEOUT_MS = 15_000;
/** 阶段3：连接（建连+响应头）与读取（响应体）分开计时。 */
export const CONNECT_TIMEOUT_MS = 15_000; // 朝日/华邮等慢站响应头 >8s（2026-12-19 审计）
export const READ_TIMEOUT_MS = 12_000;
/** 有上限重试判定：仅 timeout/network/5xx、最多2次、首败耗时<8s才重试
 * （WaPo式15s超时不再叠加等待）；403/429/付费墙永不重试。 */
export function shouldRetryFetch(code: string, attempt: number, elapsedMs: number): boolean {
  return attempt < 2 && elapsedMs < 8_000 && ["timeout", "network", "server-error"].includes(code);
}
export const retryBackoffMs = (attempt: number) => 600 * 2 ** (attempt - 1);
// V2：文章页解压后硬上限 6MB（默认 2MB 口径不变，见 limits.ts 文件头依据）
const MAX_BYTES = MAX_ARTICLE_BODY_BYTES;
/** 文章抓取并发上限（4 × 6MB 缓冲），排队超时如实降级 */
const articleFetchSemaphore = new BoundedSemaphore(MAX_CONCURRENT_ARTICLE_FETCHES);
/** P0.2-2 信号量让行：队列派发前读全局抓取占用，active>=3 暂停派发，
 * 始终尽可能保留一个抓取槽给用户主动阅读；等待队列非空同样让行（FIFO 不插队）。 */
export function articleFetchLoad(): { active: number; waiting: number } {
  return { active: articleFetchSemaphore.activeCount, waiting: articleFetchSemaphore.waitingCount };
}
const SEMAPHORE_WAIT_MS = 10_000;
const MAX_REDIRECTS = 5;
const BROWSER_UA =
"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

/** 内网/保留地址段：IPv4 与 IPv6。 */
export function isPrivateIp(host: string): boolean {
if (net.isIP(host) === 4) {
const [a, b] = host.split(".").map(Number);
return (
a === 10 ||
a === 127 ||
a === 0 ||
(a === 172 && b >= 16 && b <= 31) ||
(a === 192 && b === 168) ||
(a === 169 && b === 254)
);
}
if (net.isIP(host) === 6) {
const h = host.toLowerCase();
return (
h === "::1" ||
h === "::" ||
h.startsWith("fe8") ||
h.startsWith("fe9") ||
h.startsWith("fea") ||
h.startsWith("feb") ||
h.startsWith("fc") ||
h.startsWith("fd")
);
}
return false;
}

/**
* 校验一个待抓 URL：缺失/非法/非 http(s)/非标准端口/内网主机一律拒绝。
* 每跳重定向都调一次。
*/
export function validateArticleUrl(raw: string | null): URL {
if (!raw ||!raw.trim()) {
throw new UrlResolveError("invalid-url", 400, "缺少 url 参数");
}
let u: URL;
try {
u = new URL(raw.trim());
} catch {
throw new UrlResolveError("invalid-url", 400, "url 不是合法地址");
}
if (u.username || u.password) throw new UrlResolveError("invalid-url", 400, "不允许含凭据的链接");
if (u.protocol!== "http:" && u.protocol!== "https:") {
throw new UrlResolveError("invalid-url", 400, "只支持 http/https 链接");
}
if (u.port!== "" && u.port!== "80" && u.port!== "443") {
throw new UrlResolveError("invalid-url", 400, "不允许非标准端口");
}
const host = u.hostname.toLowerCase();
if (
host === "localhost" ||
host.endsWith(".localhost") ||
host.endsWith(".local") ||
isPrivateIp(host)
) {
throw new UrlResolveError("invalid-url", 400, "不允许访问内网地址");
}
return u;
}

export function isGoogleNewsUrl(raw: string): boolean {
try {
return new URL(raw).hostname.toLowerCase().endsWith("news.google.com");
} catch {
return false;
}
}

// charset 解码统一走 ./charset 的 decodeBuffer（与代理路径共用，
// meta 嗅探 16KB、� 异常时试东亚编码，2026-12-11）。

function stripTags(s: string): string {
return decodeEntities(s.replace(/<[^>]*>/g, " "))
.replace(/\s+/g, " ")
.trim();
}

/** 取 <title> 或 og:title。 */
export function extractPageTitle(html: string): string {
// content 引号须成对匹配：旧正则 [^"'] 会被标题里的撇号截断
//（2026-12-12 ANSA 意大利语标题 "Morto l'attentatore…" 被截成 "Morto l"
// 造成标题校验误杀），双引号值内允许单引号、反之亦然。
const og = html.match(
/<meta[^>]+property=["']og:title["'][^>]+content="([^"]+)"/i,
) ?? html.match(
/<meta[^>]+property=["']og:title["'][^>]+content='([^']+)'/i,
);
const m =
og??
html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
if (!m) return "";
let t = stripTags(m[1]).trim();
// 反复剥站点后缀："标题 --时政--人民网"、"标题 | BBC News"、"标题 - 新华社"
for (let i = 0; i < 3; i++) {
const cut = t.split(/\s--/)[0].split(" | ")[0].replace(/\s+[-|—–]\s+[^-|—–]{1,40}$/, "").trim();
if (cut === t) break;
t = cut;
}
return t;
}

/** 取 <link rel="canonical" href="...">，只接受同站（同 eTLD+1 近似判断：后两段相同）。 */
export function extractCanonical(html: string, finalUrl: string): string | undefined {
const m = html.match(
/<link[^>]+rel=["']canonical["'][^>]+href="([^"]+)"/i,
)?? html.match(
/<link[^>]+rel=["']canonical["'][^>]+href='([^']+)'/i,
)?? html.match(
/<link[^>]+href="([^"]+)"[^>]+rel=["']canonical["']/i,
)?? html.match(
/<link[^>]+href='([^']+)'[^>]+rel=["']canonical["']/i,
);
if (!m) return undefined;
let c: URL;
try {
c = new URL(m[1], finalUrl);
} catch {
return undefined;
}
if (c.protocol!== "http:" && c.protocol!== "https:") return undefined;
const hostOf = (h: string) => h.toLowerCase().split(".").slice(-2).join(".");
let finalHost = "";
try {
finalHost = new URL(finalUrl).hostname;
} catch {
return undefined;
}
if (hostOf(c.hostname)!== hostOf(finalHost)) return undefined;
return c.toString();
}

/** 标题归一化：去空白、去标点、去站点后缀，小写。 */
export function normalizeTitle(t: string): string {
return t
.toLowerCase()
.replace(/\s+[-|—–]\s+[^-|—–]{1,40}$/, "")
.replace(/[\s，。、；：！？,.!?;:·\-—_()（）《》“”‘’'"]/g, "")
.trim();
}

/** 字符 bigram Dice 相似度（中英文都适用）。 */
function bigramDice(a: string, b: string): number {
const grams = (s: string) => {
const set = new Set<string>();
for (let i = 0; i + 1 < s.length; i++) set.add(s.slice(i, i + 2));
return set;
};
const ga = grams(a);
const gb = grams(b);
if (ga.size === 0 || gb.size === 0) return 0;
let inter = 0;
for (const g of ga) if (gb.has(g)) inter++;
return (2 * inter) / (ga.size + gb.size);
}

/**
* 标题匹配分数（阶段1.3第二批留痕）：只记录不判定，阈值冻结不变，
* titlesMatch 逻辑不因此改变。归一化后相等=1；包含关系取长度比与
* Dice 的较大者；栏目名前缀分段同理取最大；任一为空返回 null（未校验）。
*/
export function titleMatchScore(expected: string, actual: string): number | null {
const e = normalizeTitle(expected);
const a = normalizeTitle(actual);
if (!e || !a) return null;
const pair = (x: string, y: string): number => {
if (x === y) return 1;
let score = bigramDice(x, y);
if (x.length >= 6 && (y.includes(x) || x.includes(y))) {
score = Math.max(score, Math.min(x.length, y.length) / Math.max(x.length, y.length));
}
return score;
};
let best = pair(e, a);
const eSegs = expected.split(/[·丨：:—]/).map((x) => normalizeTitle(x)).filter((x) => x.length >= 4);
for (const es of eSegs) best = Math.max(best, pair(es, a));
return Math.round(best * 10000) / 10000;
}

/**
* 标题是否匹配：归一化后相等、一方包含另一方（长度≥6）、或 bigram Dice ≥ 0.45。
* 期望标题为空时跳过校验（调用方自行承担）。
*/
export function titlesMatch(expected: string, actual: string): boolean {
const e = normalizeTitle(expected);
const a = normalizeTitle(actual);
if (!e ||!a) return false;
if (e === a) return true;
if (e.length >= 6 && (a.includes(e) || e.includes(a))) return true;
if (bigramDice(e, a) >= 0.45) return true;
// 栏目名前缀：首页链接常带“微观察·副标题：真正标题”，页标题只有后半段；
// 取期望标题按 ·/丨/：切分的最后一段（≥4 字）再比一次。
const eSegs = expected.split(/[·丨：:—]/).map((x) => normalizeTitle(x)).filter((x) => x.length >= 4);
for (const es of eSegs) {
if (es === a) return true;
if (es.length >= 6 && (a.includes(es) || es.includes(a))) return true;
if (bigramDice(es, a) >= 0.5) return true;
}
return false;
}

/**
* 原站改稿兜底（2026-12-23）：同一篇文章发布后被原站改了标题——RSS 快照里
* 拿到的还是旧标题、页面已是新标题，两串字面相似度会掉到阈值以下
* （Hankyoreh 实测 bigram Dice 0.375 < 0.45），被 titlesMatch 误判成
* "张冠李戴"。判定"其实是同一篇"须同时满足：
* 1) 新旧标题本身有一定字面重叠（归一化后 Dice ≥ 0.30）：同一事件改稿，
*    主语/核心词通常保留，完全无关的两篇新闻 Dice 接近 0；
* 2) 正文（或摘要/描述）确实在讲快照标题那件事：旧标题的字符二元组有
*    ≥50% 出现在正文文本里（Hankyoreh 实测 10/19 = 0.526）。
* 两条都满足才放行，否则照旧按 title-mismatch 拒绝，不张冠李戴。
*/
export function titlesRenamedSameStory(
  expected: string,
  actual: string,
  pageText: string | null | undefined,
): boolean {
  const e = normalizeTitle(expected);
  const a = normalizeTitle(actual);
  if (e.length < 8 || a.length < 6) return false;
  if (bigramDice(e, a) < 0.3) return false;
  const body = normalizeTitle(pageText ?? "");
  // 正文太短（摘要缺失、验证页等）无从核验，不兜底
  if (body.length < 40) return false;
  const grams = new Set<string>();
  for (let i = 0; i + 1 < e.length; i++) grams.add(e.slice(i, i + 2));
  if (grams.size === 0) return false;
  let hit = 0;
  for (const g of grams) if (body.includes(g)) hit++;
  return hit / grams.size >= 0.5;
}

/**
* 直连抓取：手动跟随重定向，每跳都校验；超时 15 秒。
* V2：文章页有界流式读取，解压后硬上限 6MB、压缩上限 2MB（双上限
* 见 limits.ts），读到上限即停并标记 truncated，不再因超 2MB 整页
* 失败；401/403/429 照旧如实失败，不绕访问控制。
*/
async function fetchDirect(
startUrl: string,
): Promise<{ html: string; finalUrl: string; contentType: string | null; truncated: boolean; bodyBytes: number}> {
let current = startUrl;
for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
const ctrl = new AbortController();
let phase: "connect" | "read" = "connect";
let timer = setTimeout(() => ctrl.abort(), CONNECT_TIMEOUT_MS);
try {
const res = await fetch(current, {
signal: ctrl.signal,
redirect: "manual",
headers: {
"User-Agent": BROWSER_UA,
Accept:
"text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
"Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
},
});
// R-04：响应头超过 64KB 直接失败
if (!res.ok) await res.body?.cancel().catch(() => {});
checkResponseHeaders(res.headers);
if (res.status >= 300 && res.status < 400) {
const loc = res.headers.get("location");
if (!loc) {
throw new UrlResolveError(
"http-error",
502,
`原文站返回 HTTP ${res.status} 且无跳转地址`,
);
}
const next = new URL(loc, current);
validateArticleUrl(next.toString()); // 每跳校验，防重定向到内网
current = next.toString();
continue;
}
if (res.status === 402) {
throw new UrlResolveError("paywall", 502, "原文站要求付费或授权访问（HTTP 402）", 402,
parseRetryAfterMs(res.headers.get("retry-after")) ?? undefined);
}
if (res.status === 401 || res.status === 403) {
throw new UrlResolveError(
"blocked",
502,
`原文站拒绝访问（HTTP ${res.status}，可能需 JS 验证或有反爬）`,
res.status,
parseRetryAfterMs(res.headers.get("retry-after")) ?? undefined,
);
}
if (res.status === 429) {
throw new UrlResolveError(
"rate-limited",
502,
"原文站限流（HTTP 429），稍后重试",
429,
parseRetryAfterMs(res.headers.get("retry-after")) ?? undefined,
);
}
if (res.status === 404 || res.status === 410) {
throw new UrlResolveError(
"not-found",
502,
`原文不存在（HTTP ${res.status}，可能已被删除或链接失效）`,
res.status,
);
}
if (res.status === 408 || res.status === 504) {
throw new UrlResolveError("timeout",502,"原文站响应超时",res.status,
parseRetryAfterMs(res.headers.get("retry-after")) ?? undefined);
}
if (res.status >= 500) {
throw new UrlResolveError(
"server-error",
502,
`原文站服务器错误（HTTP ${res.status}），稍后重试`,
res.status,
parseRetryAfterMs(res.headers.get("retry-after")) ?? undefined,
);
}
if (!res.ok) {
throw new UrlResolveError(
"http-error",
502,
`原文站返回 HTTP ${res.status}`,
res.status,
);
}
const contentType = res.headers.get("content-type");
if (
contentType &&
!/text\/html|application\/xhtml|text\/plain/i.test(contentType)
) {
throw new UrlResolveError(
"http-error",
502,
`原文不是网页内容（Content-Type: ${contentType}）`,
);
}
if (!res.body) {
throw new UrlResolveError("http-error", 502, "原文站返回空响应");
}
phase = "read";
clearTimeout(timer);
timer = setTimeout(() => ctrl.abort(), READ_TIMEOUT_MS);
let capped;
try {
capped = await readArticleBodyCapped(res);
} catch (err) {
if (err instanceof ResponseTooLargeError) {
throw new UrlResolveError(
"http-error",
502,
`原文页面压缩后超过 ${MAX_ARTICLE_COMPRESSED_BYTES / 1_000_000}MB，未抓取`,
);
}
throw err;
}
return {
html: decodeBuffer(capped.buf, contentType),
finalUrl: current,
contentType,
truncated: capped.truncated,
bodyBytes: capped.bytes,
};
} catch (err) {
if (err instanceof UrlResolveError) throw err;
if (
(err as Error).name === "AbortError" ||
(err as Error).message === "The operation was aborted"
) {
throw new UrlResolveError(
"timeout",
502,
phase === "connect"
? `抓取原文连接超时（${CONNECT_TIMEOUT_MS / 1000} 秒未收到响应头），原文站可能打不开或被墙`
: `抓取原文读取超时（${READ_TIMEOUT_MS / 1000} 秒未读完正文），原文站响应过慢`,
);
}
throw new UrlResolveError(
"network",
502,
`抓取原文失败（网络错误：${(err as Error).message}）`,
);
} finally {
clearTimeout(timer);
}
}
throw new UrlResolveError(
"http-error",
502,
`重定向次数超过 ${MAX_REDIRECTS} 次，疑似跳转循环`,
);
}

async function fetchDirectWithRetry(startUrl: string) {
let attempt = 0;
for (;;) {
attempt++;
const started = Date.now();
try {
return await fetchDirect(startUrl);
} catch (err) {
const code = err instanceof UrlResolveError ? err.code : "network";
if (err instanceof UrlResolveError && err.retryAfterMs) throw err;
if (!shouldRetryFetch(code, attempt, Date.now() - started)) throw err;
await new Promise((r) => setTimeout(r, retryBackoffMs(attempt)));
}
}
}

/**
* 解析一个候选文章 URL。返回 html 供正文提取复用，避免二次抓取。
* Google News 中转链接先经 googleNews.ts 签名解析为真实 URL 再抓正文
* （缓存命中时不再请求中转页）；解析失败明确失败，不抓中转页、不猜。
*
* 直连和代理均逐跳检查文章地址，保留最终地址供正文来源核对。
*/
export async function resolveArticleUrl(
rawUrl: string | null,
expected?: { title?: string; source?: string},
): Promise<UrlResolution> {
let u: URL;
try {
u = validateArticleUrl(rawUrl);
} catch (err) {
if (err instanceof UrlResolveError) {
return { status: "failed", url: rawUrl?? "", failureCode: err.code, failureReason: err.message, httpStatus: err.httpStatus};
}
throw err;
}
const target = u.toString();
if (isGoogleNewsUrl(target)) {
// Google News 中转链接：先签名解析出真实原文 URL（googleNews.ts，
// 缓存优先），再按普通原文 URL 递归抓取校验；有真实 URL 后绝不再
// 请求 CBMi 中转页。解析失败明确降级，保留原始链接供“打开原文”。
const gn = await resolveGoogleNewsUrl(target);
if (gn.status === "failed") {
return {
status: "failed",
url: target,
failureCode: "google-news",
failureReason:
`Google News 中转链接解析失败（${gn.error}），请点“打开原文”在浏览器里看，或看本频道带“已解析/直连”标记的文章`,
googleNewsUrl: target,
urlResolveStatus: "failed",
urlResolveError: gn.error,
};
}
const inner = await resolveArticleUrl(gn.canonicalUrl, expected);
if (inner.status === "ok") {
return {
...inner,
url: target,
canonicalUrl: inner.canonicalUrl?? gn.canonicalUrl,
googleNewsUrl: target,
sourceDomain: gn.sourceDomain,
urlResolveStatus: "resolved",
};
}
return {
...inner,
url: target,
googleNewsUrl: target,
canonicalUrl: gn.canonicalUrl,
sourceDomain: gn.sourceDomain,
urlResolveStatus: "resolved",
};
}

let html: string;
let finalUrl = target;
let contentType: string | null = null;
let truncated = false;
let bodyBytes: number | undefined;
// V2 并发保护：同时最多 4 个文章抓取（每份缓冲 ≤6MB），排队 10 秒
// 仍无空位如实降级，不无限堆积。
const release = await articleFetchSemaphore.acquire(SEMAPHORE_WAIT_MS);
if (!release) {
return {
status: "failed",
url: target,
failureCode: "timeout",
failureReason: "同时抓取的文章过多，请稍后重试",
};
}
try {
const proxy = await resolveProxyConfig();
// 代理只支持 https（fetchTextViaProxy 对 http 会直接报错），http 链接走直连。
if (proxy && u.protocol === "https:") {
try {
const detailed = await fetchTextViaProxyDetailed(target, proxy, FETCH_TIMEOUT_MS, {
validateRedirect: validateArticleUrl,
article: true,
maxBodyBytes: MAX_BYTES,
compressedMaxBytes: MAX_ARTICLE_COMPRESSED_BYTES,
allowTruncate: true,
acceptEncoding: true,
});
html = detailed.text;
finalUrl = detailed.finalUrl;
contentType = detailed.contentType;
if (contentType && !/text\/html|application\/xhtml|text\/plain/i.test(contentType))
throw new UrlResolveError("http-error",502,"原文不是网页内容");
truncated = detailed.truncated;
bodyBytes = detailed.bytes;
} catch (err) {
if (err instanceof UrlResolveError) throw err;
if (err instanceof ProxyTunnelError) {
invalidateProxyCache();
console.warn(`[resolve] 代理不可用（${err.message}），回退直连`);
({ html, finalUrl, contentType, truncated, bodyBytes} = await fetchDirectWithRetry(target));
} else if (err instanceof ProxyTlsError) {
// 代理隧道本身通（CONNECT 200），只是隧道上到目标站的 TLS 握手失败/超时
// （截图里 The Hindu 的 "The operation was aborted"）：多为代理出口到该站
// TLS 被重置，本地代理没坏，不清代理缓存；回退直连再试一次，直连也失败
// 就如实报直连的错（下面外层 catch / UrlResolveError 照旧处理）。
console.warn(`[resolve] ${err.message}，回退直连`);
({ html, finalUrl, contentType, truncated, bodyBytes} = await fetchDirectWithRetry(target));
} else {
const msg = (err as Error).message;
const httpStatus = Number(msg.match(/HTTP (\d{3})/)?.[1]) || undefined;
const failureCode: UrlFailureCode =
httpStatus === 402 ? "paywall"
: httpStatus === 401 || httpStatus === 403 ? "blocked"
: httpStatus === 429 ? "rate-limited"
: httpStatus === 404 || httpStatus === 410 ? "not-found"
: httpStatus === 408 || httpStatus === 504 ? "timeout"
: httpStatus !== undefined && httpStatus >= 500 ? "server-error"
: /timeout|timed out|超时/i.test(msg) ? "timeout"
: "network";
return {
status: "failed",
url: target,
failureCode,
httpStatus,
retryAfterMs: err instanceof ProxyHttpError ? err.retryAfterMs ?? undefined : undefined,
failureReason:
failureCode === "blocked"
? `原文站拒绝访问（${msg}，可能需 JS 验证或有反爬）`
: failureCode === "rate-limited"
? `原文站限流（${msg}），稍后重试`
: `抓取原文失败（${msg}）`,
};
}
}
} else {
({ html, finalUrl, contentType, truncated, bodyBytes} = await fetchDirectWithRetry(target));
}
} catch (err) {
if (err instanceof UrlResolveError) {
return { status: "failed", url: target, failureCode: err.code, failureReason: err.message, httpStatus: err.httpStatus, retryAfterMs: err.retryAfterMs };
}
return { status: "failed", url: target, failureCode: "network", failureReason: `抓取原文失败（网络错误：${(err as Error).message}）`};
} finally {
release();
}

// 两种传输路径都复核最终落地地址。
try {
validateArticleUrl(finalUrl);
} catch (err) {
if (err instanceof UrlResolveError) {
return { status: "failed", url: target, failureCode: err.code, failureReason: err.message};
}
throw err;
}
if (isGoogleNewsUrl(finalUrl)) {
return {
status: "failed",
url: target,
failureCode: "google-news",
failureReason: "最终地址仍是 Google News 中转页，未到达原站文章",
};
}

const title = extractPageTitle(html);
// Some verification pages respond with 200 and enough help text to pass the JS heuristic.
if (/<title[^>]*>\s*Bloomberg\s*[-–|]\s*Are you a robot\??\s*<\/title>/i.test(html) &&
    /(^|\.)bloomberg\.com$/i.test(new URL(finalUrl).hostname)) {
return { status: "failed", url: target, failureCode: "blocked", failureReason: "Bloomberg 要求浏览器验证" };
}
// 疑似 JS 渲染 / 验证页：几乎无可见文本且含典型提示
const visibleText = stripTags(html).length;
if (
visibleText < 200 &&
/enable (javascript|js)|请启用?javascript|Please enable JS|just a moment|checking your browser/i.test(html)
) {
return {
status: "failed",
url: target,
failureCode: "js-required",
failureReason:
"该页面依赖 JavaScript 或需通过浏览器验证，服务端纯抓取拿不到正文（需无头浏览器方案，见部署成本评估）",
};
}
if (expected?.title && title &&!titlesMatch(expected.title, title) &&
!titlesRenamedSameStory(expected.title, title, stripTags(html))) {
return {
status: "failed",
url: target,
failureCode: "title-mismatch",
failureReason: `最终页面标题与新闻标题不一致（页面标题：“${title.slice(0, 60)}”），为防止张冠李戴，不展示该文`,
};
}
const canonicalUrl = extractCanonical(html, finalUrl);
return { status: "ok", url: target, finalUrl, canonicalUrl, title, html, contentType, truncated, bodyBytes};
}
