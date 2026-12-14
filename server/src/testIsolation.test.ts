/**
 * 测试隔离回归守卫：bun test 必须经 test-preload 把 DATABASE_PATH
 * 指向临时目录，绝不碰运行库 data/app.db。
 * 若此用例失败，说明 preload 没生效（bunfig.toml / test 脚本被改），
 * 其余用例的缓存前提都不可信，先修隔离再看失败名单。
 */
import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("测试数据库隔离", () => {
  test("DATABASE_PATH 指向临时目录而非运行库", () => {
    const p = process.env.DATABASE_PATH ?? "";
    expect(p.startsWith(tmpdir())).toBe(true);
    expect(p).not.toBe(join(process.cwd(), "data", "app.db"));
  });
});
