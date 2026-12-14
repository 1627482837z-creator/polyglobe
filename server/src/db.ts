import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as schema from "./schema";

const DB_PATH =
  process.env.DATABASE_PATH || join(process.cwd(), "data", "app.db");

mkdirSync(dirname(DB_PATH), { recursive: true });
const sqlite = new Database(DB_PATH);
sqlite.exec("PRAGMA journal_mode = WAL;");
sqlite.exec("PRAGMA foreign_keys = ON;");

export const db = drizzle(sqlite, { schema });
/** 原生 sqlite 句柄：解释层落库等加法表写入用（2.1b）。 */
export const sqliteDb = sqlite;

/**
 * 按顺序执行 drizzle/*.sql 迁移（幂等：用 __drizzle_migrations 记录已应用的迁移）。
 * 与 drizzle-kit 的 journal 格式兼容思路一致，但不需要 drizzle-kit 运行时。
 */
export function runMigrations(): void {
  sqlite.exec(
    `CREATE TABLE IF NOT EXISTS __drizzle_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hash TEXT NOT NULL,
      created_at INTEGER
    );`,
  );
  const dir = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "drizzle",
  );
  const files = readdirSync(dir)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort();
  const applied = new Set(
    (sqlite
      .query("SELECT hash FROM __drizzle_migrations")
      .all() as { hash: string }[]).map((r) => r.hash),
  );
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(join(dir, file), "utf-8");
    sqlite.exec("BEGIN;");
    try {
      sqlite.exec(sql);
      sqlite
        .query(
          "INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)",
        )
        .run(file, Date.now());
      sqlite.exec("COMMIT;");
      console.log(`[migrate] applied ${file}`);
    } catch (err) {
      sqlite.exec("ROLLBACK;");
      throw err;
    }
  }
}

export function dbFileExists(): boolean {
  return existsSync(DB_PATH);
}
