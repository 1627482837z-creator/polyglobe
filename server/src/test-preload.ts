/**
 * 测试数据库隔离（bun test preload，在任何测试文件 import 之前执行）。
 *
 * 背景：db.ts 在 import 时按 DATABASE_PATH（缺省 data/app.db）打开数据库，
 * translate/news/article 等模块都传递依赖它。此前隔离靠跑测试时手动设
 * DATABASE_PATH，忘了设就直连运行库：正文翻译用例依赖「缓存未命中」，
 * 首跑写入的缓存让二跑 10 条用例 mock fetch 不被调用而失败
 * （2026-12-13 留档：干净环境 58/58，脏库 48/58）。
 *
 * 本 preload 无条件把 DATABASE_PATH 指向每次运行新建的临时目录，
 * 与运行数据彻底分离、缓存状态每次可控。smoke.test.ts 自行给子进程
 * 传 DATABASE_PATH，不受影响。
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "polyglobe-test-"));
process.env.DATABASE_PATH = join(dir, "app.db");
// Disable proxy discovery before the first resolver call caches a transport.
// The network tests replace global fetch and require the direct path.
process.env.RSS_PROXY_URL = "";
