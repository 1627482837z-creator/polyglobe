import { eq } from "drizzle-orm";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CHANNELS, CHANNEL_MAP } from "./channels";
import { db } from "./db";
import { fetchDirectSupplements } from "./directSources";
import { fetchChannelTop10, normalizeUrl } from "./rss";
import { channelSnapshots, translations, type NewsItem } from "./schema";
import { itemKey } from "./translate";

export type ChannelPayload = {
  id: string;
  name: string;
  en: string;
  kind: string;
  lat: number;
  lon: number;
  lang: string;
  fetchedAt: string;
  hasNew: boolean;
  /** 未读新内容键（归一化 URL），按当前 Top 10 顺序排列。 */
  newUrls: string[];
  /** 未读新内容条数。 */
  newCount: number;
  items: NewsItem[];
};

export type GlobeData =
  | {
      unchanged: false;
      version: string;
      asOf: string;
      hasData: boolean;
      channels: ChannelPayload[];
    }
  | { unchanged: true; version: string };

function versionFrom(fetchedAtMs: number): string {
  return new Date(fetchedAtMs).toISOString();
}

/** 安全解析 new_urls_json：损坏或缺失时返回 []，不让一条坏数据拖垮整个频道。 */
function parseNewUrls(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v)
      ? v.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

/** 读库拼装当前快照。hasNew 以未读新内容集合为准（单点事实来源）。 */
export async function getGlobeData(since?: string): Promise<GlobeData> {
  const rows = await db.select().from(channelSnapshots);
  const byId = new Map(rows.map((r) => [r.channelId, r]));
  const maxFetched = rows.reduce((m, r) => Math.max(m, r.fetchedAt), 0);
  const version = versionFrom(maxFetched || Date.now());
  if (since && since === version) {
    return { unchanged: true, version };
  }
  const channels: ChannelPayload[] = CHANNELS.map((ch) => {
    const row = byId.get(ch.id);
    const items: NewsItem[] = row
      ? (JSON.parse(row.itemsJson) as NewsItem[])
      : [];
    const newUrls = row ? parseNewUrls(row.newUrlsJson) : [];
    return {
      id: ch.id,
      name: ch.name,
      en: ch.en,
      kind: ch.kind,
      lat: ch.lat,
      lon: ch.lon,
      lang: ch.lang,
      fetchedAt: row ? new Date(row.fetchedAt).toISOString() : "",
      hasNew: newUrls.length > 0,
      newUrls,
      newCount: newUrls.length,
      items,
    };
  });
  return {
    unchanged: false,
    version,
    asOf: version,
    hasData: rows.length > 0,
    channels,
  };
}

/**
 * 刷新全部 34 个频道：拉 RSS → 对比归一化链接产生未读新内容集合 → 写库 → 剪枝过期翻译缓存。
 * 未读集合是粘性的：上次未读且仍在当前 Top 10 里的继续保留，加上本次新出现的；
 * 只有用户读了（markChannelRead）才清空，再刷新也不会悄悄抹掉。
 * 首次拉取（库中无旧快照）的频道新内容集合为空，避免全新安装时全部标 NEW。
 * 单个频道失败不影响其他频道，失败 id 记入 failed，不编造数据。
 */
export async function refreshNews(): Promise<{
  updated: string[];
  failed: { id: string; error: string }[];
  version: string;
  fetchedAt: string;
}> {
  const fetchedAt = Date.now();
  const updated: string[] = [];
  const failed: { id: string; error: string }[] = [];

  // 并发上限 6，避免同时打 34 个请求
  const queue = [...CHANNELS];
  const workers = Array.from({ length: 6 }, async () => {
    while (queue.length > 0) {
      const ch = queue.shift()!;
      try {
        const gnItems = await fetchChannelTop10(ch);
        if (gnItems.length === 0) {
          failed.push({ id: ch.id, error: "feed 返回 0 条有效新闻" });
          continue;
        }
        // Google News 条目：url 是 CBMi 加密跳转链接，解不出原文，明确标记；
        // 站内阅读绝不拿它当原文（见 resolveUrl.ts）。
        const items: NewsItem[] = gnItems.map((it) => ({
          ...it,
          urlSource: "google-news",
          urlStatus: "google-news-unresolvable" as const,
          readable: false,
        }));
        // 直连源补充：媒体官方渠道直接给真实原文 URL，追加到频道末尾
        // （不做标题合并替换——实测精确标题匹配率 0/26，选稿窗口不同）。
        // 单个源失败不影响频道；补充条目按原文 URL / 标题去重，总数封顶。
        try {
          const supplements = await fetchDirectSupplements(ch.id);
          const normTitle = (t: string) =>
            t.toLowerCase().replace(/[\s，。、；：！？,.!?;:·\-—_()（）【】《》“”‘’'"]/g, "");
          const seenUrls = new Set(items.map((i) => normalizeUrl(i.url)));
          const seenTitles = new Set(items.map((i) => normTitle(i.title)));
          for (const s of supplements) {
            if (items.length >= 22) break;
            if (seenUrls.has(normalizeUrl(s.url))) continue;
            if (seenTitles.has(normTitle(s.title))) continue;
            seenUrls.add(normalizeUrl(s.url));
            seenTitles.add(normTitle(s.title));
            items.push({ ...s, rank: items.length + 1 });
          }
        } catch (err) {
          console.warn(
            `[news] ${ch.id} 直连源补充失败（不影响 Google News 条目）：${(err as Error).message}`,
          );
        }
        const old = await db
          .select()
          .from(channelSnapshots)
          .where(eq(channelSnapshots.channelId, ch.id));
        const oldRow = old[0];
        const oldItems: NewsItem[] = oldRow
          ? (JSON.parse(oldRow.itemsJson) as NewsItem[])
          : [];
        const oldNorm = new Set(oldItems.map((i) => normalizeUrl(i.url)));
        const currentNorm = items.map((it) => normalizeUrl(it.url));
        const currentSet = new Set(currentNorm);
        // 粘住未读：上次未读且仍在当前 Top 10 里的，继续保留
        const prevUnread = oldRow ? parseNewUrls(oldRow.newUrlsJson) : [];
        const kept = prevUnread.filter((u) => currentSet.has(u));
        // 本次新出现：旧快照里没有的归一化链接（首次拉取时 oldRow 为空，不标 NEW）
        const fresh = oldRow
          ? currentNorm.filter((u) => !oldNorm.has(u))
          : [];
        // 按当前 Top 10 顺序排列并去重
        const wanted = new Set([...kept, ...fresh]);
        const newUrls = currentNorm.filter(
          (u, i) => wanted.has(u) && currentNorm.indexOf(u) === i,
        );
        const hasNew = newUrls.length > 0 ? 1 : 0;
        await db
          .insert(channelSnapshots)
          .values({
            channelId: ch.id,
            fetchedAt,
            itemsJson: JSON.stringify(items),
            hasNew,
            newUrlsJson: JSON.stringify(newUrls),
          })
          .onConflictDoUpdate({
            target: channelSnapshots.channelId,
            set: {
              fetchedAt,
              itemsJson: JSON.stringify(items),
              hasNew,
              newUrlsJson: JSON.stringify(newUrls),
            },
          });
        updated.push(ch.id);
      } catch (err) {
        failed.push({ id: ch.id, error: (err as Error).message });
      }
    }
  });
  await Promise.all(workers);

  // 剪枝：删除已不在任何快照中的标题对应的翻译缓存
  try {
    const rows = await db.select().from(channelSnapshots);
    const liveKeys = new Set<string>();
    for (const row of rows) {
      const items = JSON.parse(row.itemsJson) as NewsItem[];
      for (const it of items) liveKeys.add(itemKey(row.channelId, it.url));
    }
    const cached = await db.select({ itemKey: translations.itemKey }).from(translations);
    const stale = [...new Set(cached.map((c) => c.itemKey))].filter(
      (k) => !liveKeys.has(k),
    );
    for (const k of stale) {
      await db.delete(translations).where(eq(translations.itemKey, k));
    }
    if (stale.length > 0) console.log(`[news] pruned ${stale.length} stale translation keys`);
  } catch (err) {
    console.warn("[news] prune translations failed:", (err as Error).message);
  }

  return {
    updated,
    failed,
    version: versionFrom(fetchedAt),
    fetchedAt: new Date(fetchedAt).toISOString(),
  };
}

/** 阅读后清除某频道的 NEW 标记与未读新内容集合（服务端持久化）。 */
export async function markChannelRead(channelId: string): Promise<boolean> {
  if (!CHANNEL_MAP[channelId]) return false;
  await db
    .update(channelSnapshots)
    .set({ hasNew: 0, newUrlsJson: "[]" })
    .where(eq(channelSnapshots.channelId, channelId));
  return true;
}

export async function hasAnySnapshot(): Promise<boolean> {
  const rows = await db.select({ id: channelSnapshots.channelId }).from(channelSnapshots);
  return rows.length > 0;
}

/**
 * 内置演示快照兜底（2026-12-10 加，应对“老师电脑上没代理、首次启动 0 条”的致命场景）。
 *
 * 背景：data/ 在 .gitignore 里不进仓库，新克隆的机器首次启动时库是空的；
 * 若当时又没开代理（老师电脑上不会开 Clash），首次拉取 34 个频道全失败，
 * 页面就是一个空地球。server/seed-snapshot.json 随代码提交（见
 * scripts/export-seed.ts，演示前在一台能拉新闻的机器上重新导出），
 * 库为空时先把它写入库：演示一定有内容，刷新失败也继续显示这份快照。
 * NEW 标记清零（首次打开不应满屏 NEW）；快照损坏/缺失时只记日志、不让启动崩掉。
 * 库里已有数据时什么都不做——绝不覆盖老师/用户已有的新快照。
 */
export async function loadSeedSnapshot(): Promise<{
  loaded: boolean;
  channels: number;
  items: number;
  exportedAt: string;
}> {
  const empty = { loaded: false, channels: 0, items: 0, exportedAt: "" };
  if (await hasAnySnapshot()) return empty;
  const seedPath = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "seed-snapshot.json",
  );
  if (!existsSync(seedPath)) {
    console.log("[boot] 无内置快照（server/seed-snapshot.json 不存在），按原流程首次拉取");
    return empty;
  }
  try {
    const raw = JSON.parse(readFileSync(seedPath, "utf-8")) as {
      exportedAt?: string;
      channels?: {
        channelId: string;
        fetchedAt: number;
        items: NewsItem[];
      }[];
    };
    const list = (raw.channels ?? []).filter(
      (c) =>
        CHANNEL_MAP[c.channelId] &&
        typeof c.fetchedAt === "number" &&
        Array.isArray(c.items) &&
        c.items.length > 0,
    );
    if (list.length === 0) {
      console.warn("[boot] 内置快照为空或损坏，跳过");
      return empty;
    }
    for (const c of list) {
      await db
        .insert(channelSnapshots)
        .values({
          channelId: c.channelId,
          fetchedAt: c.fetchedAt,
          itemsJson: JSON.stringify(c.items),
          hasNew: 0,
          newUrlsJson: "[]",
        })
        .onConflictDoNothing();
    }
    const items = list.reduce((n, c) => n + c.items.length, 0);
    console.log(
      `[boot] 已从内置快照恢复 ${list.length} 个频道、${items} 条头条（快照更新于 ${raw.exportedAt ?? "未知"}）；无代理也能演示，刷新失败时仍显示该快照`,
    );
    return {
      loaded: true,
      channels: list.length,
      items,
      exportedAt: raw.exportedAt ?? "",
    };
  } catch (err) {
    console.warn("[boot] 内置快照读取失败，跳过：", (err as Error).message);
    return empty;
  }
}
