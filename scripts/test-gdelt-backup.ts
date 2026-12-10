/**
 * GDELT 备用源实测脚本（诊断用，不是测试门禁）：
 *   bun scripts/test-gdelt-backup.ts
 * 依次实测 global、cn、us 三个频道，打印每频道条数、第一条标题/来源/时间、
 * 耗时、是否触发限流等待。某频道返回 0 条、429 或无关内容时如实打印，
 * 不换 query 凑数、不退出码造假（汇总里写明成功/失败数，全部失败也退出 0，
 * 因为这是在探外部服务的可用性，不是代码回归）。
 */
import { CHANNEL_MAP } from "../server/src/channels";
import {
  buildGdeltQuery,
  fetchGdeltTop10,
} from "../server/src/gdelt";

const ids = ["global", "cn", "us"] as const;

let ok = 0;
let failed = 0;
for (const id of ids) {
  const ch = CHANNEL_MAP[id];
  const query = buildGdeltQuery(ch);
  console.log(`\n=== ${id}（${ch.name}） query=${JSON.stringify(query)} ===`);
  const t0 = Date.now();
  try {
    const items = await fetchGdeltTop10(ch);
    const ms = Date.now() - t0;
    console.log(`条数：${items.length}，耗时：${ms}ms`);
    if (items.length === 0) {
      console.log("结果：0 条有效新闻（备用失败口径）");
      failed++;
    } else {
      ok++;
      const first = items[0];
      console.log(`第一条：${first.title}`);
      console.log(`来源：${first.source}，时间：${first.publishedAt}`);
      console.log(`链接：${first.url}`);
      console.log(`前 3 条标题：`);
      for (const it of items.slice(0, 3)) console.log(`  - [${it.rank}] ${it.title}`);
    }
  } catch (err) {
    console.log(`结果：抛错，耗时：${Date.now() - t0}ms`);
    console.log(`错误：${(err as Error).message}`);
    failed++;
  }
}
console.log(`\n汇总：成功 ${ok} / 失败 ${failed}（共 ${ids.length} 个频道）`);
console.log(
  "注意：GDELT 会对调用频繁或共享出口 IP 限流 429；本机失败不代表用户电脑 / Railway 上也失败，见 docs/主备来源-1加1实现报告.md。",
);
