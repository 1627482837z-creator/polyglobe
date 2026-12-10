/**
 * 从当前 data/app.db 导出内置演示快照到 server/seed-snapshot.json。
 *
 * 用途：data/ 在 .gitignore 里，不进仓库；新克隆的机器首次启动时库是空的，
 * 若当时又连不上 Google News（老师电脑上没开代理），页面就是 0 条。
 * 这个快照随代码一起提交，启动时库为空就先用它顶上，保证演示时一定有内容。
 *
 * 用法（演示前，在一台能拉新闻的机器上）：
 *   bun scripts/export-seed.ts
 * 然后把 server/seed-snapshot.json 一起提交。
 * 快照里的 NEW 标记会被清掉（首次打开不应满屏 NEW），items 原样保留。
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const dbPath = join(root, "data", "app.db");
const outPath = join(root, "server", "seed-snapshot.json");

if (!existsSync(dbPath)) {
  console.error(`找不到数据库：${dbPath}，请先启动一次服务拉取新闻`);
  process.exit(1);
}

const db = new Database(dbPath, { readonly: true });
const rows = db
  .query(
    "SELECT channel_id AS channelId, fetched_at AS fetchedAt, items_json AS itemsJson FROM channel_snapshots ORDER BY channel_id",
  )
  .all() as { channelId: string; fetchedAt: number; itemsJson: string }[];

const channels = rows.map((r) => ({
  channelId: r.channelId,
  fetchedAt: r.fetchedAt,
  items: JSON.parse(r.itemsJson) as unknown[],
}));
const total = channels.reduce((n, c) => n + c.items.length, 0);
const readable = channels.reduce(
  (n, c) =>
    n +
    c.items.filter(
      (it) => (it as { readable?: boolean }).readable === true,
    ).length,
  0,
);
if (channels.length === 0 || total === 0) {
  console.error("库里没有快照，先启动服务拉一次新闻再导出");
  process.exit(1);
}
if (readable === 0) {
  console.error(
    "快照里 0 篇可读（没有直连源补充文章）：请先确认一次成功刷新（直连源在刷新时追加），再重新导出；不要导出 0 可读的快照",
  );
  process.exit(1);
}

await Bun.write(
  outPath,
  JSON.stringify(
    { exportedAt: new Date().toISOString(), channels },
    null,
    2,
  ) + "\n",
);
console.log(
  `已导出 ${channels.length} 个频道、${total} 条头条（其中可读 ${readable} 篇） -> server/seed-snapshot.json`,
);
