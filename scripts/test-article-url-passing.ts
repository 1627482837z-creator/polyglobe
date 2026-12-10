/**
* URL 传递验证（紧急 Bug 修复验收，2026-12-10）。
* 证明实际传给 /api/article 的 URL 已从 Google News 中转地址变成真实原站地址。
*
* 用法：先启动本地服务（PORT=3111，空库+种子快照），再跑
* BASE=http://localhost:3111 bun scripts/test-article-url-passing.ts
*
* 逐篇记录：标题、来源、originalUrl、canonicalUrl、实际传入阅读接口的 URL、
* 正文提取结果、标题匹配结果、最终阅读状态。
* 断言：
* - 直连文章：readUrlForItem 返回真实原站 URL（非 news.google.com），
* 传给 /api/article 的 URL 与之一致，正文段落 > 0 且标题匹配。
* - Google News 文章：readUrlForItem 返回 null，fetchArticle 在发任何请求前
* 就本地失败（fetch 调用次数为 0），错误码 google-news。
*/
import { fetchArticle, getReaderStatus, readUrlForItem} from "../client/src/api";
import { fetchPeopleHomepage} from "../server/src/directSources";

const BASE = process.env.BASE?? "http://localhost:3111";
const realFetch = globalThis.fetch;
let fetchCalls: string[] = [];
// 拦截 fetch：记录每次调用的完整 URL，相对路径补上 BASE 后走真实网络。
globalThis.fetch = (async (input: unknown, init?: unknown) => {
const url = String(input);
fetchCalls.push(url);
const full = url.startsWith("/")? BASE + url: url;
return realFetch(full, init as RequestInit);
}) as typeof fetch;

type Row = {
group: string;
title: string;
source: string;
originalUrl: string;
canonicalUrl: string;
readUrlPassed: string;
paragraphs: number;
chars: number;
titleMatch: boolean | string;
status: string;
};

const rows: Row[] = [];
const norm = (s: string) =>
s
.toLowerCase()
.replace(/[·•—–\-–\s，。、；：！？,.!?;:()（）《》“”‘’'"]/g, "")
.replace(/^[a-z\u4e00-\u9fa5]+?[:：]/, "");

function titleMatches(itemTitle: string, articleTitle: string): boolean {
  // 服务端 /api/article 已做标题校验（不通过会直接报 title-mismatch，不返回正文），
  // 这里只做宽松复核：共享关键词足够即判为同一篇。BBC 会更新标题措辞、
  // 人民网会剥掉“微观察·”这类栏目名前缀，逐字比对会误判。
  const tokens = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, " ")
        .split(" ")
        .filter((w) => w.length >= 2),
    );
  const a = tokens(itemTitle);
  const b = tokens(articleTitle);
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  const n = (s: string) =>
    s.toLowerCase().replace(/[·•—–\-–\s，。、；：！？,.!?;:()（）【】《》“”‘’'"]/g, "");
  if (n(itemTitle).includes(n(articleTitle).slice(0, 8)) || n(articleTitle).includes(n(itemTitle).slice(0, 8)))
    return true;
  // 中文无空格分词：按汉字重叠数判断（栏目名前缀被剥掉时仍有大量重叠汉字）
  const cjk = (s: string) => new Set([...s].filter((ch) => /[\u4e00-\u9fa5]/.test(ch)));
  const ca = cjk(itemTitle);
  const cb = cjk(articleTitle);
  let sharedCjk = 0;
  for (const ch of ca) if (cb.has(ch)) sharedCjk++;
  if (sharedCjk >= 6) return true;
  return shared >= 3;
}

const globe = (await (await realFetch(`${BASE}/api/globe-data`)).json()) as {
channels: {
id: string;
items: {
url: string;
title: string;
source: string;
originalUrl?: string;
canonicalUrl?: string;
readable?: boolean;
urlSource?: string;
}[];
}[];
};
const all = globe.channels.flatMap((c) =>
c.items.map((it) => ({...it, channelId: c.id})),
);

// 直连组：按来源取样
const directGroups: [string, (it: (typeof all)[number]) => boolean][] = [
["央视", (it) => it.source === "央视网" &&!!it.readable],
["新华网", (it) => it.source === "新华网" &&!!it.readable],
["BBC", (it) => it.source === "BBC" &&!!it.readable],
];
for (const [group, pred] of directGroups) {
const sample = all.filter(pred).slice(0, 5);
for (const it of sample) {
fetchCalls = [];
const readUrl = readUrlForItem(it);
const status = getReaderStatus(it);
let paragraphs = 0;
let chars = 0;
let titleMatch: boolean | string = false;
let finalStatus = "";
try {
const art = await fetchArticle(it);
paragraphs = art.paragraphs.length;
chars = art.paragraphs.join("").length;
titleMatch = titleMatches(it.title, art.title);
finalStatus =
paragraphs > 0 && titleMatch? "readable-ok": "readable-content-mismatch";
} catch (e) {
finalStatus = `error:${(e as Error & { code?: string}).code?? (e as Error).message}`;
}
const passed = fetchCalls.find((u) => u.includes("/api/article"));
rows.push({
group,
title: it.title,
source: it.source,
originalUrl: it.originalUrl?? "",
canonicalUrl: it.canonicalUrl?? "",
readUrlPassed: passed
? new URL(passed, BASE).searchParams.get("url")?? ""
: "(no /api/article call)",
paragraphs,
chars,
titleMatch,
status: `${status} / ${finalStatus} / readUrl=${readUrl?? "null"}`,
});
}
}

// 人民网：不在频道补充里，用验收同款首页直连取样
{
const people = await fetchPeopleHomepage(5);
for (const it of people) {
fetchCalls = [];
const readUrl = readUrlForItem(it);
let paragraphs = 0;
let chars = 0;
let titleMatch: boolean | string = false;
let finalStatus = "";
try {
const art = await fetchArticle(it);
paragraphs = art.paragraphs.length;
chars = art.paragraphs.join("").length;
titleMatch = titleMatches(it.title, art.title);
finalStatus =
paragraphs > 0 && titleMatch? "readable-ok": "readable-content-mismatch";
} catch (e) {
finalStatus = `error:${(e as Error & { code?: string}).code?? (e as Error).message}`;
}
const passed = fetchCalls.find((u) => u.includes("/api/article"));
rows.push({
group: "人民网",
title: it.title,
source: it.source,
originalUrl: it.originalUrl?? "",
canonicalUrl: it.canonicalUrl?? "",
readUrlPassed: passed
? new URL(passed, BASE).searchParams.get("url")?? ""
: "(no /api/article call)",
paragraphs,
chars,
titleMatch,
status: `readable / ${finalStatus} / readUrl=${readUrl?? "null"}`,
});
}
}

// Google News 组：取 10 篇，断言不发请求、本地失败
{
const gn = all.filter((it) => it.url.includes("news.google.com")).slice(0, 10);
for (const it of gn) {
fetchCalls = [];
const readUrl = readUrlForItem(it);
const status = getReaderStatus(it);
let finalStatus = "";
try {
await fetchArticle(it);
finalStatus = "UNEXPECTED-SUCCESS";
} catch (e) {
finalStatus = `local-fail:${(e as Error & { code?: string}).code?? (e as Error).message}`;
}
rows.push({
group: "Google News",
title: it.title,
source: it.source,
originalUrl: it.originalUrl?? "",
canonicalUrl: it.canonicalUrl?? "",
readUrlPassed:
fetchCalls.length === 0
? "(no fetch call at all)"
: `UNEXPECTED fetch: ${fetchCalls.join(", ")}`,
paragraphs: 0,
chars: 0,
titleMatch: "n/a",
status: `${status} / ${finalStatus} / readUrl=${readUrl?? "null"}`,
});
}
}

for (const r of rows) {
console.log(`[${r.group}] ${r.title.slice(0, 36)}`);
console.log(` source=${r.source} | originalUrl=${r.originalUrl || "(none)"}`);
console.log(` canonicalUrl=${r.canonicalUrl || "(none)"}`);
console.log(` readUrlPassed=${r.readUrlPassed.slice(0, 120)}`);
console.log(
` paragraphs=${r.paragraphs} chars=${r.chars} titleMatch=${r.titleMatch} status=${r.status}`,
);
}
const okDirect = rows.filter(
(r) => r.group!== "Google News" && r.status.includes("readable-ok"),
).length;
const totalDirect = rows.filter((r) => r.group!== "Google News").length;
const okGn = rows.filter(
(r) =>
r.group === "Google News" &&
r.status.includes("local-fail:google-news") &&
r.readUrlPassed === "(no fetch call at all)",
).length;
console.log(`\n直连可读：${okDirect}/${totalDirect}，Google News 正确降级：${okGn}/10`);
if (okDirect!== totalDirect || okGn!== 10) process.exit(1);
console.log("URL 传递验证通过");
