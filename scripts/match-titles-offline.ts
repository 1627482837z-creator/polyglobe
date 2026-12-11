/**
 * 只读离线匹配报告：拉线上 /api/globe-data + 各直连源实时候选，
 * 跑 mergeSupplements，打印每频道补链 / 未补清单。
 *
 * 不写库、不调刷新：只读线上快照和直连源。DATABASE_PATH 仍指向 /tmp
 * 隔离库，以防 news.ts 的 db 模块在 import 时建库文件。
 *
 * 用法：DATABASE_PATH=/tmp/match-offline.db bun scripts/match-titles-offline.ts
 */
import { fetchDirectCandidates } from "../server/src/directSources";
import { matchDirectLink, mergeSupplements } from "../server/src/news";
import type { NewsItem } from "../server/src/schema";

const res = await fetch("https://polyglobe.up.railway.app/api/globe-data");
if (!res.ok) throw new Error(`线上 globe-data 拉取失败：HTTP ${res.status}`);
const data = (await res.json()) as { channels: { id: string; items: NewsItem[] }[] };

for (const cid of ["cn", "global", "gb"]) {
  const ch = data.channels.find((c) => c.id === cid);
  if (!ch) {
    console.log(`\n=== ${cid}: 线上无此频道 ===`);
    continue;
  }
  const candidates = await fetchDirectCandidates(cid);
  const google = ch.items.filter(
    (i) => i.urlStatus === "google-news-unresolvable",
  );
  console.log(
    `\n=== ${cid}: Google 条目 ${google.length} 条，候选池 ${candidates.length} 条 ===`,
  );
  for (const g of google) {
    const m = matchDirectLink(g, candidates);
    if (m) {
      console.log(
        `  [补链 ${m.kind}] rank ${g.rank} [${g.source}] ${g.title} -> ${m.candidate.url}`,
      );
    } else {
      console.log(`  [未补] rank ${g.rank} [${g.source}] ${g.title}`);
    }
  }
  // 只拿主列表（rank ≤ 10）模拟一次全新刷新：线上快照里第 11 条以后
  // 已经是上一轮追加的补充，直接再合会重复追加、数字失真。
  const top10 = ch.items.filter((i) => i.rank <= 10);
  const merged = mergeSupplements(structuredClone(top10), candidates);
  console.log(
    `  合并后共 ${merged.length} 条，可读 ${merged.filter((i) => i.readable).length} 条（主列表原来可读 ${top10.filter((i) => i.readable).length} 条）`,
  );
}
