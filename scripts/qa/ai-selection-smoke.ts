/**
 * B2 真机冒烟（不碰生产库）：把 data/app.db 复制到临时路径 → 跑迁移 → 用真实 GLM 跑一轮 AI 精选
 * → 打印真实回执（批次数/耗时/入选/剔除/样例）。所有写入只发生在临时副本。
 * 用法：bun scripts/qa/ai-selection-smoke.ts
 */
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const src = join(root, "data", "app.db");
if (!existsSync(src)) {
  console.error("data/app.db 不存在，跳过真机冒烟");
  process.exit(2);
}
const tmpDir = join(root, "data", "smoke");
mkdirSync(tmpDir, { recursive: true });
const tmpDb = join(tmpDir, "ai-selection-smoke.db");
for (const ext of ["", "-wal", "-shm"]) rmSync(tmpDb + ext, { force: true });
copyFileSync(src, tmpDb);
if (existsSync(src + "-wal")) copyFileSync(src + "-wal", tmpDb + "-wal");
if (existsSync(src + "-shm")) copyFileSync(src + "-shm", tmpDb + "-shm");
if (tmpDb === src) throw new Error("拒绝在生产库上跑冒烟");
process.env.DATABASE_PATH = tmpDb;
process.env.ENTRY_REFRESH = "off";

const { sqliteDb, runMigrations } = await import("../../server/src/db");
runMigrations();
const { getGlobeData } = await import("../../server/src/news");
const { runSelectionJob, readSelection, buildSelectionResponse, liveKeysOf } = await import("../../server/src/ai/selection");
const { aiConfig } = await import("../../server/src/ai/config");

const cfg = aiConfig();
console.log("[smoke] db =", tmpDb);
console.log("[smoke] model =", cfg.model, "| enabled =", cfg.enabled, "| base =", cfg.baseUrl);

const g = getGlobeData();
if (g.unchanged) {
  console.error("[smoke] getGlobeData 返回 unchanged，无法取快照");
  process.exit(3);
}
const channels = g.channels;
const itemCount = channels.reduce((n, c) => n + c.items.length, 0);
console.log("[smoke] snapshot channels =", channels.length, "items =", itemCount);

const started = Date.now();
const result = await runSelectionJob({ sqlite: sqliteDb, snapshot: { channels } });
const elapsedMs = Date.now() - started;
console.log("[smoke] job result =", JSON.stringify(result));
console.log("[smoke] elapsedMs =", elapsedMs);

const calls = sqliteDb
  .query("SELECT state, error_kind, tokens_in, tokens_out, latency_ms, purpose FROM ai_calls ORDER BY id DESC LIMIT 20")
  .all();
console.log("[smoke] recent ai_calls =", JSON.stringify(calls, null, 0));

const items = readSelection(sqliteDb, { limit: 10, liveKeys: liveKeysOf(channels) });
console.log("[smoke] readSelection(10) =", items.length);
for (const it of items.slice(0, 5)) {
  console.log(`  [${it.score} ${it.category} ${it.source} T${it.sourceTier}] ${it.titleZh} | ${it.reasonZh}`);
}
const resp = buildSelectionResponse(sqliteDb, { liveKeys: liveKeysOf(channels), limit: 30 });
console.log("[smoke] api response =", JSON.stringify({
  available: resp.available,
  count: resp.items.length,
  generatedAt: resp.generatedAt,
  degraded: resp.available ? resp.degraded : undefined,
  reason: resp.available ? undefined : resp.reason,
  status: resp.available ? resp.status : undefined,
}));

const db = new Database(tmpDb, { readonly: true });
const total = (db.query("SELECT COUNT(*) AS n FROM ai_analyses").get() as { n: number }).n;
const selected = (db.query("SELECT COUNT(*) AS n FROM ai_analyses WHERE selected = 1").get() as { n: number }).n;
console.log("[smoke] ai_analyses rows =", total, "selected =", selected);
db.close();