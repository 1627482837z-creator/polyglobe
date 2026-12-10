/**
 * 站内阅读验收脚本（2026-12-10）：bun scripts/test-article-acceptance.ts
 *
 * 按任务验收标准跑 5 组，每篇验证：标题与原文一致、最终 URL 指向真实媒体、
 * 正文确实来自对应文章、不会把搜索结果/Google News 页/无关文章当正文、
 * 失败时正确降级。只打印真实结果，不伪造通过。
 *
 * 注意：本脚本直接调服务端函数（不走 HTTP），运行前会执行迁移
 * （url_resolutions 表）。不要在生产库上跑——默认 DATABASE_PATH
 * 仍指向项目 data/app.db，解析记录写入是幂等的 upsert。
 */
import { fetchArticle } from "../server/src/article";
import {
  fetchDirectSupplements,
  fetchPeopleHomepage,
  type DirectItem,
} from "../server/src/directSources";
import { runMigrations } from "../server/src/db";
import { fetchText, parseRssItems } from "../server/src/rss";
import { titlesMatch } from "../server/src/resolveUrl";
import { readFileSync } from "node:fs";

runMigrations();

type Row = {
  group: string;
  title: string;
  url: string;
  expectedHost: string;
  result: "PASS" | "FAIL" | "EXPECTED-FAIL";
  detail: string;
};

const rows: Row[] = [];

async function checkDirect(group: string, item: DirectItem, expectedHost: string) {
  const short = item.title.slice(0, 40);
  try {
    const a = await fetchArticle(item.url, { title: item.title, source: item.source });
    const host = new URL(a.finalUrl).hostname;
    const titleOk = titlesMatch(item.title, a.title);
    const chars = a.paragraphs.join("").length;
    const hostOk = host.endsWith(expectedHost);
    if (!titleOk) {
      rows.push({ group, title: short, url: item.url, expectedHost, result: "FAIL", detail: `标题不一致：页面标题“${a.title.slice(0, 50)}”` });
    } else if (!hostOk) {
      rows.push({ group, title: short, url: item.url, expectedHost, result: "FAIL", detail: `最终 URL 宿主不是 ${expectedHost}：${host}` });
    } else if (a.paragraphs.length < 1 || chars < 60) {
      rows.push({ group, title: short, url: item.url, expectedHost, result: "FAIL", detail: `正文太短：${a.paragraphs.length} 段 / ${chars} 字` });
    } else if (a.paragraphs.length === 1) {
      rows.push({ group, title: short, url: item.url, expectedHost, result: "PASS", detail: `短讯 1 段 / ${chars} 字 / ${host} / 图 ${a.images.length} 张${a.publishedAt ? ` / 发表 ${a.publishedAt.slice(0, 10)}` : ""}` });
    } else {
      rows.push({ group, title: short, url: item.url, expectedHost, result: "PASS", detail: `${a.paragraphs.length} 段 / ${chars} 字 / ${host} / 图 ${a.images.length} 张${a.publishedAt ? ` / 发表 ${a.publishedAt.slice(0, 10)}` : ""}` });
    }
  } catch (err) {
    rows.push({ group, title: short, url: item.url, expectedHost, result: "FAIL", detail: `抛错：${(err as Error).message}` });
  }
}

async function checkExpectedFail(group: string, url: string, title: string, wantCode: string) {
  try {
    await fetchArticle(url, { title });
    rows.push({ group, title: title.slice(0, 40), url, expectedHost: "-", result: "FAIL", detail: "本应失败却返回了正文（可能误判）" });
  } catch (err) {
    const e = err as Error & { code?: string };
    const ok = e.code === wantCode;
    rows.push({
      group, title: title.slice(0, 40), url, expectedHost: "-",
      result: ok ? "EXPECTED-FAIL" : "FAIL",
      detail: ok ? `正确降级：${e.code} / ${e.message.slice(0, 80)}` : `失败码不符：期望 ${wantCode}，实际 ${e.code ?? "?"} / ${e.message.slice(0, 80)}`,
    });
  }
}

const cn = await fetchDirectSupplements("cn");
const gb = await fetchDirectSupplements("gb");
console.log(`[test] cn 补充 ${cn.length} 条，gb 补充 ${gb.length} 条`);

// 央视 5
for (const it of cn.filter((i) => i.urlSource === "cctv-jsonp").slice(0, 5)) {
  await checkDirect("央视", it, "cctv.com");
}
// 新华网 5
for (const it of cn.filter((i) => i.urlSource === "xinhua-home").slice(0, 5)) {
  await checkDirect("新华网", it, "xinhuanet.com");
}
// 人民网 5（首页直连；其官方 RSS 已停更，见 directSources.ts）
const people = await fetchPeopleHomepage(5);
console.log(`[test] 人民网首页 ${people.length} 条`);
for (const it of people) {
  await checkDirect("人民网", it, "people.com.cn");
}
// BBC 5
for (const it of gb.filter((i) => i.urlSource === "bbc-rss").slice(0, 5)) {
  await checkDirect("BBC", it, "bbc.co.uk");
}
// 路透社 5：无官方 RSS、reuters.com 全站 401 + robots 禁止自动采集，
// 用 Google News site:reuters.com 发现的 5 条做“正确降级”验证。
{
  const xml = await fetchText(
    "https://news.google.com/rss/search?q=site:reuters.com&hl=en-US&gl=US&ceid=US:en",
  );
  const items = parseRssItems(xml).slice(0, 5);
  console.log(`[test] 路透社 Google News 发现 ${items.length} 条`);
  for (const it of items) {
    await checkExpectedFail("路透社", it.url, it.title, "google-news");
  }
  // 再直接试一次 reuters.com 首页，确认 blocked/js-required 降级
  await checkExpectedFail("路透社", "https://www.reuters.com/world/", "Reuters world", "blocked");
}
// Google News RSS 10：种子快照里的 cn/global 各 5 条，期望全部正确降级
{
  const seed = JSON.parse(
    readFileSync(new URL("../server/seed-snapshot.json", import.meta.url), "utf-8"),
  ) as { channels: { channelId: string; items: { title: string; url: string }[] }[] };
  const picks = [
    ...seed.channels.find((c) => c.channelId === "cn")!.items.slice(0, 5),
    ...seed.channels.find((c) => c.channelId === "global")!.items.slice(0, 5),
  ];
  for (const it of picks) {
    await checkExpectedFail("GoogleNews", it.url, it.title, "google-news");
  }
}

console.log("\n==== 验收结果 ====");
for (const r of rows) {
  console.log(`[${r.result}] ${r.group} | ${r.title} | ${r.detail}`);
}
const summary = new Map<string, { pass: number; fail: number; expFail: number; total: number }>();
for (const r of rows) {
  const s = summary.get(r.group) ?? { pass: 0, fail: 0, expFail: 0, total: 0 };
  s.total++;
  if (r.result === "PASS") s.pass++;
  else if (r.result === "EXPECTED-FAIL") s.expFail++;
  else s.fail++;
  summary.set(r.group, s);
}
console.log("\n==== 分组汇总 ====");
for (const [g, s] of summary) {
  console.log(`${g}: 通过 ${s.pass} / 正确降级 ${s.expFail} / 失败 ${s.fail} / 共 ${s.total}`);
}
const totalFail = rows.filter((r) => r.result === "FAIL").length;
console.log(`\n总计：${rows.length} 篇，失败 ${totalFail} 篇`);
process.exit(totalFail > 0 ? 1 : 0);
