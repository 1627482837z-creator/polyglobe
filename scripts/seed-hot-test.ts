/**
 * 热点发现测试数据灌入脚本（测试数据，不是真实新闻）。
 *
 * 用途：往一个隔离库里灌入构造的 24 小时事件，再调 /api/hot-topics
 * 验证突发排序。默认写 /tmp/polyglobe-hot-test.db，绝不碰
 * data/app.db；只有显式传 --db <路径> 时才写指定库。
 * 用完可清：bun scripts/seed-hot-test.ts --clear（删掉本脚本灌入的
 * 测试行，url 前缀 https://hot-test.example.com/）。
 *
 * 构造场景（now 为运行时刻）：
 * - 芯片：基线 2 次（10 小时前），近期 12 次（1 小时前，cn+us 2 个频道）
 *   → 突发分数约 35，应排第 1；无浏览时理由为快速升温。
 * - 足球：基线 20 次，近期 4 次，累计 24 次比芯片多 → 分数约 1.5，不上榜。
 * - 电影：近期 2 次，<3，不上榜。
 * - 浏览：3 小时内 2 次科技类浏览（两篇不同芯片文章）→ 芯片理由变
 *   “你最近 3 小时内看了 2 条科技类新闻”。
 *
 * 用法：
 *   bun scripts/seed-hot-test.ts            # 灌入到 /tmp/polyglobe-hot-test.db
 *   DATABASE_PATH=/tmp/x.db bun scripts/seed-hot-test.ts
 *   bun scripts/seed-hot-test.ts --clear    # 清掉测试行
 * 然后另起一个终端：
 *   DATABASE_PATH=/tmp/polyglobe-hot-test.db PORT=3124 bun server/src/index.ts
 *   curl http://127.0.0.1:3124/api/hot-topics
 */
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { getHotTopics, recordSnapshotHistory, recordView } from "../server/src/hot";
import { snapshotHistory, viewEvents } from "../server/src/schema";

const args = process.argv.slice(2);
const clearOnly = args.includes("--clear");
// 自检发现的 bug：--db 不在参数里时 indexOf 返回 -1，args[0]（如 --clear）
// 会被误当成库路径，还会在当前目录建出一个叫 --clear 的文件。修为只有
// 显式传了 --db 时才取下一个参数。
const dbIdx = args.indexOf("--db");
const dbArg = dbIdx >= 0 ? args[dbIdx + 1] : undefined;
const DB_PATH =
  dbArg || process.env.DATABASE_PATH || "/tmp/polyglobe-hot-test.db";
if (DB_PATH.includes("data/app.db")) {
  console.error("拒绝写入生产库 data/app.db：请用 --db 指定隔离库。");
  process.exit(1);
}

// 在目标隔离库上直接跑全部迁移（不经过 server/src/db.ts 的全局库：
// 那个模块在 import 时就按启动时的 DATABASE_PATH 定死了库路径，
// 在脚本里改 env 是来不及的——之前因此把表建到了默认库，目标库是空的）。
// 必须同时把文件名写进 __drizzle_migrations，否则服务端启动时
// runMigrations 会以为 0003 等没跑过、重跑 ALTER TABLE 导致
// “duplicate column name: has_new”启动失败。
const sqlite = new Database(DB_PATH);
sqlite.exec(
  `CREATE TABLE IF NOT EXISTS __drizzle_migrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL, created_at INTEGER
  );`,
);
const applied = new Set(
  (sqlite.query("SELECT hash FROM __drizzle_migrations").all() as { hash: string }[]).map(
    (r) => r.hash,
  ),
);
for (const file of readdirSync(join(process.cwd(), "drizzle"))
  .filter((f) => /^\d{4}_.*\.sql$/.test(f))
  .sort()) {
  if (applied.has(file)) continue;
  sqlite.exec(readFileSync(join(process.cwd(), "drizzle", file), "utf-8"));
  sqlite.query("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)").run(file, Date.now());
}
const dbLike = drizzle(sqlite, { schema: { snapshotHistory, viewEvents } });
const PREFIX = "https://hot-test.example.com/";

if (clearOnly) {
  // 只清测试行：按 url 前缀删，绝不删全表。
  sqlite.run("DELETE FROM snapshot_history WHERE url LIKE 'https://hot-test.example.com/%'");
  sqlite.run("DELETE FROM view_events WHERE url LIKE 'https://hot-test.example.com/%'");
  console.log(`已清掉 ${DB_PATH} 里的热点测试数据`);
  process.exit(0);
}

const now = Date.now();
const h = 3600_000;
const item = (url: string, title: string) => ({
  rank: 1,
  title,
  url,
  source: "测试",
  publishedAt: new Date(now).toISOString(),
});

for (let i = 0; i < 2; i++) {
  await recordSnapshotHistory(dbLike, "cn", [item(`${PREFIX}chip-old-${i}`, "芯片厂扩产")], now - 10 * h);
}
for (let i = 0; i < 12; i++) {
  await recordSnapshotHistory(
    dbLike,
    i % 2 === 0 ? "cn" : "us",
    [item(`${PREFIX}chip-new-${i}`, "芯片价格大涨")],
    now - 1 * h,
  );
}
for (let i = 0; i < 20; i++) {
  await recordSnapshotHistory(dbLike, "gb", [item(`${PREFIX}foot-old-${i}`, "足球联赛开赛")], now - 10 * h);
}
for (let i = 0; i < 4; i++) {
  await recordSnapshotHistory(dbLike, "gb", [item(`${PREFIX}foot-new-${i}`, "足球比赛结果")], now - 1 * h);
}
for (let i = 0; i < 2; i++) {
  await recordSnapshotHistory(dbLike, "us", [item(`${PREFIX}movie-${i}`, "电影票房创新高")], now - 1 * h);
}
await recordView(dbLike, "cn", `${PREFIX}chip-new-0`, "芯片价格大涨", now - 30 * 60_000);
await recordView(dbLike, "cn", `${PREFIX}chip-new-1`, "芯片价格大涨", now - 20 * 60_000);

const topics = await getHotTopics(dbLike, now);
console.log(`测试数据已写入 ${DB_PATH}`);
console.log("预期：只有“芯片”上榜（分数约 35），足球累计多但不突发，电影近期 <3 不上榜。");
console.log("实际 /api/hot-topics 应返回：");
console.log(JSON.stringify(topics, null, 2));
console.log(
  "验证：另起终端跑 DATABASE_PATH=/tmp/polyglobe-hot-test.db PORT=3124 bun server/src/index.ts，再 curl http://127.0.0.1:3124/api/hot-topics",
);
