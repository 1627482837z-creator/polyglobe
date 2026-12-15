/**
 * Currents API 影子源（2026-12-15 加，并行测试用）。
 *
 * 定位：影子记录，绝不参与页面新闻展示。主源仍是 Google News RSS，
 * 备用仍是 GDELT（见 gdelt.ts）；本模块只在每小时刷新之后顺手拉
 * cn/global/tech 三个频道，把条数/中文量/图片率/新鲜度记进
 * currents_shadow 表，供 /api/currents-shadow 与 RSS 同频道对比，
 * 测一天再决定要不要正式接入。
 *
 * 接口（2026-12-15 查官方文档 currentsapi.services/en/docs/latest_news 核对）：
 * - GET https://api.currentsapi.services/v1/latest-news
 * - 鉴权 Authorization: Bearer <key>（key 在环境变量 CURRENTS_API_KEY，
 *   只进请求头、绝不进 URL，避免日志泄漏；也因此不走 proxyFetch 的
 *   CONNECT 隧道——隧道助手不支持自定义请求头。Railway 出口直连可用；
 *   本地无直连时影子拉取失败只记 error 行，不影响主源刷新。）
 * - 参数：language（默认 en，中文 zh 在 34 种语言内）、country（2 字母）、
 *   category（v1 用 technology，science_technology 是 v2 的值）、
 *   page_size（免费档上限 20/次）。
 * - 响应 { status:"ok", page, news:[{id,title,description,url,author,
 *   image,language,category,published}] }，
 *   published 形如 "2026-03-24 11:10:00 +0000"。
 * - 免费档 250 次/天，00:00 UTC 重置，超额 HTTP 429。
 *
 * 频道映射：cn→language=zh（先不加 country=CN，看中文供给全貌，
 * 标题列表落盘后能看出来源构成）；global→language=en（与 RSS 全球
 * 频道 en-US 头条对位）；tech→language=en&category=technology
 * （RSS 没有科技频道，对比接口里 tech 的 rss 侧为 null）。
 *
 * 配额保护：三频道每小时 3 次 = 72 次/天；另加每日硬上限 200 次
 * （按 currents_shadow 当日 UTC 已记行数计，含失败行，重启不丢计数），
 * 防手动刷新连点或死循环把免费额度打爆。
 *
 * 无 key 时静默跳过（本地开发不报错、不记行）。
 */
import { gte, lt } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/bun-sqlite";
import { isHttpUrl } from "./rss";
import {
  channelSnapshots,
  currentsShadow,
  type NewsItem,
} from "./schema";
import type * as schema from "./schema";

export type CurrentsDB = ReturnType<typeof drizzle<typeof schema>>;

export const CURRENTS_ENDPOINT =
  "https://api.currentsapi.services/v1/latest-news";
/** 单次拉取超时（毫秒），与 rss.ts / gdelt.ts 一致。 */
export const CURRENTS_TIMEOUT_MS = 20_000;
/** 免费档每次条数上限。 */
export const CURRENTS_PAGE_SIZE = 20;
/** 每日硬上限（免费档 250，留 50 余量）。 */
export const CURRENTS_DAILY_CAP = 200;
/** 影子记录保留 7 天。 */
export const CURRENTS_RETENTION_MS = 7 * 24 * 3600_000;
/** titles_json 截断上限（字符）。 */
export const TITLES_JSON_MAX_CHARS = 8_000;

export type CurrentsChannel = {
  id: "cn" | "global" | "tech";
  params: Record<string, string>;
};

export const CURRENTS_CHANNELS: CurrentsChannel[] = [
  { id: "cn", params: { language: "zh" } },
  { id: "global", params: { language: "en" } },
  { id: "tech", params: { language: "en", category: "technology" } },
];

export function buildCurrentsUrl(ch: CurrentsChannel): string {
  const params = new URLSearchParams({
    ...ch.params,
    page_size: String(CURRENTS_PAGE_SIZE),
  });
  return `${CURRENTS_ENDPOINT}?${params.toString()}`;
}

/**
 * 中文标题判定（纯函数）：汉字数 >=2，且汉字占（汉字+拉丁字母）比例 >=0.3。
 * 英文标题里偶尔夹两个中文词不会误判；中文标题带英文专名仍算中文。
 */
export function isChineseTitle(title: string): boolean {
  const cjk = (title.match(/[㐀-鿿豈-﫿]/g) ?? []).length;
  if (cjk < 2) return false;
  const latin = (title.match(/[A-Za-z]/g) ?? []).length;
  return cjk / (cjk + latin) >= 0.3;
}

/** Currents published（"2026-03-24 11:10:00 +0000"）转毫秒；解析失败 null。 */
export function parseCurrentsPublished(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const m = raw
    .trim()
    .match(
      /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\s*([+-])(\d{2}):?(\d{2}))?$/,
    );
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map((x) => Number(x));
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59)
    return null;
  let ms = Date.UTC(y, mo - 1, d, h, mi, s);
  if (m[7]) {
    const offsetMs = (Number(m[8]) * 60 + Number(m[9])) * 60_000;
    ms += m[7] === "+" ? -offsetMs : offsetMs;
  }
  return Number.isNaN(ms) ? null : ms;
}

/** 带图判定：image 是 http(s) URL。Currents 无图时可能给空串或字符串 "None"。 */
export function currentsHasImage(image: unknown): boolean {
  return (
    typeof image === "string" &&
    image.trim() !== "" &&
    image.trim().toLowerCase() !== "none" &&
    isHttpUrl(image.trim())
  );
}

export type CurrentsSummary = {
  itemCount: number;
  chineseTitleCount: number;
  imageCount: number;
  latestPublishedAt: number | null;
  avgAgeMinutes: number | null;
  titles: { t: string; u: string; p: string | null; img: boolean }[];
};

type CurrentsArticle = {
  title?: unknown;
  url?: unknown;
  image?: unknown;
  published?: unknown;
};

/**
 * Currents 原始 JSON → 对比统计（纯函数，供单元测试与拉取共用）。
 * 无标题的条目丢弃；发布时间解析不了的不进新鲜度统计（不编造）。
 */
export function summarizeCurrentsItems(
  raw: unknown,
  nowMs: number,
): CurrentsSummary {
  const news: unknown[] =
    raw !== null &&
    typeof raw === "object" &&
    Array.isArray((raw as { news?: unknown }).news)
      ? ((raw as { news: unknown[] }).news as unknown[])
      : [];
  const titles: CurrentsSummary["titles"] = [];
  let chineseTitleCount = 0;
  let imageCount = 0;
  let latestPublishedAt: number | null = null;
  let ageSumMinutes = 0;
  let ageCount = 0;
  for (const a of news) {
    const art = a as CurrentsArticle;
    const title = typeof art.title === "string" ? art.title.trim() : "";
    if (!title) continue;
    const url = typeof art.url === "string" ? art.url.trim() : "";
    const img = currentsHasImage(art.image);
    if (isChineseTitle(title)) chineseTitleCount++;
    if (img) imageCount++;
    const publishedMs = parseCurrentsPublished(art.published);
    if (publishedMs !== null) {
      if (latestPublishedAt === null || publishedMs > latestPublishedAt)
        latestPublishedAt = publishedMs;
      ageSumMinutes += (nowMs - publishedMs) / 60_000;
      ageCount++;
    }
    titles.push({
      t: title.slice(0, 200),
      u: url,
      p: publishedMs !== null ? new Date(publishedMs).toISOString() : null,
      img,
    });
  }
  return {
    itemCount: titles.length,
    chineseTitleCount,
    imageCount,
    latestPublishedAt,
    avgAgeMinutes:
      ageCount > 0 ? Math.round((ageSumMinutes / ageCount) * 10) / 10 : null,
    titles,
  };
}

/** titles 列表序列化并截断到上限内（从尾部丢条目，不切半截 JSON）。 */
export function titlesToJson(titles: CurrentsSummary["titles"]): string {
  let list = titles;
  let json = JSON.stringify(list);
  while (json.length > TITLES_JSON_MAX_CHARS && list.length > 0) {
    list = list.slice(0, -1);
    json = JSON.stringify(list);
  }
  return json;
}

export type CurrentsFetchFn = (
  url: string,
  init: { headers: Record<string, string> },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

const defaultFetch: CurrentsFetchFn = async (url, init) => {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CURRENTS_TIMEOUT_MS);
  try {
    return await fetch(url, { signal: ctrl.signal, headers: init.headers });
  } finally {
    clearTimeout(timer);
  }
};

/**
 * 拉取一个影子频道并汇总。失败抛错（由 runCurrentsShadow 记 error 行），
 * 错误信息绝不带 key。fetchFn 可注入 mock 供测试。
 */
export async function fetchCurrentsChannel(
  ch: CurrentsChannel,
  apiKey: string,
  fetchFn: CurrentsFetchFn = defaultFetch,
  nowMs: number = Date.now(),
): Promise<CurrentsSummary> {
  const res = await fetchFn(buildCurrentsUrl(ch), {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
    },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      res.status === 429
        ? "Currents 限流/配额用完（HTTP 429）"
        : `Currents HTTP ${res.status}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error("Currents 返回不是合法 JSON");
  }
  const status = (parsed as { status?: unknown } | null)?.status;
  if (status !== undefined && status !== "ok") {
    throw new Error(`Currents 返回 status=${String(status)}`);
  }
  return summarizeCurrentsItems(parsed, nowMs);
}

/** 当日（UTC）已记录的影子拉取次数（含失败行），配额计数用。 */
export async function currentsCallsTodayUtc(
  dbLike: CurrentsDB,
  nowMs: number,
): Promise<number> {
  const dayStart = new Date(nowMs);
  dayStart.setUTCHours(0, 0, 0, 0);
  const rows = await dbLike
    .select({ id: currentsShadow.id })
    .from(currentsShadow)
    .where(gte(currentsShadow.createdAt, dayStart.getTime()));
  return rows.length;
}

export async function pruneCurrentsShadow(
  dbLike: CurrentsDB,
  nowMs: number,
): Promise<void> {
  await dbLike
    .delete(currentsShadow)
    .where(lt(currentsShadow.createdAt, nowMs - CURRENTS_RETENTION_MS));
}

export type CurrentsShadowDeps = {
  /** 默认读 process.env.CURRENTS_API_KEY；测试可注入。 */
  apiKey?: string;
  fetchFn?: CurrentsFetchFn;
  nowMs?: number;
};

export type CurrentsShadowResult = {
  skipped: "no-key" | "daily-cap" | null;
  recorded: { channelId: string; itemCount: number; error: string | null }[];
};

/**
 * 影子拉取一轮：三频道串行拉取、逐行落盘、剪枝 7 天前记录。
 * 永不抛错——任何失败只记 error 行/日志，绝不影响主源刷新。
 * 无 key 静默跳过；当日计数达硬上限后剩余频道不再拉。
 */
export async function runCurrentsShadow(
  dbLike: CurrentsDB,
  deps: CurrentsShadowDeps = {},
): Promise<CurrentsShadowResult> {
  const apiKey = (deps.apiKey ?? process.env.CURRENTS_API_KEY ?? "").trim();
  if (!apiKey) return { skipped: "no-key", recorded: [] };
  const nowMs = deps.nowMs ?? Date.now();
  const recorded: CurrentsShadowResult["recorded"] = [];
  try {
    let callsToday = await currentsCallsTodayUtc(dbLike, nowMs);
    for (const ch of CURRENTS_CHANNELS) {
      if (callsToday >= CURRENTS_DAILY_CAP) {
        console.warn(
          `[currents] 当日影子拉取已达硬上限 ${CURRENTS_DAILY_CAP} 次，跳过 ${ch.id}`,
        );
        return { skipped: "daily-cap", recorded };
      }
      callsToday++;
      try {
        const s = await fetchCurrentsChannel(
          ch,
          apiKey,
          deps.fetchFn ?? defaultFetch,
          nowMs,
        );
        await dbLike.insert(currentsShadow).values({
          channelId: ch.id,
          itemCount: s.itemCount,
          chineseTitleCount: s.chineseTitleCount,
          imageCount: s.imageCount,
          latestPublishedAt: s.latestPublishedAt,
          avgAgeMinutes: s.avgAgeMinutes,
          titlesJson: titlesToJson(s.titles),
          error: null,
          createdAt: nowMs,
        });
        recorded.push({
          channelId: ch.id,
          itemCount: s.itemCount,
          error: null,
        });
        console.log(
          `[currents] ${ch.id} 影子记录 ${s.itemCount} 条（中文 ${s.chineseTitleCount}，带图 ${s.imageCount}）`,
        );
      } catch (err) {
        const msg = (err as Error).message || "未知错误";
        await dbLike.insert(currentsShadow).values({
          channelId: ch.id,
          itemCount: 0,
          chineseTitleCount: 0,
          imageCount: 0,
          latestPublishedAt: null,
          avgAgeMinutes: null,
          titlesJson: "[]",
          error: msg.slice(0, 300),
          createdAt: nowMs,
        });
        recorded.push({ channelId: ch.id, itemCount: 0, error: msg });
        console.warn(`[currents] ${ch.id} 影子拉取失败：${msg}`);
      }
    }
    await pruneCurrentsShadow(dbLike, nowMs);
  } catch (err) {
    // 计数/落盘/剪枝层面的意外也不能冒泡到主刷新。
    console.warn(
      `[currents] 影子记录异常（不影响主源）：${(err as Error).message}`,
    );
  }
  return { skipped: null, recorded };
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * 最近 24 小时 Currents vs RSS 对比汇总（GET /api/currents-shadow 用）。
 * Currents 侧按影子记录聚合；RSS 侧读当前快照（cn/global），
 * RSS 条目本身不带图片字段，imageRate 如实给 null 不编造；
 * tech 无 RSS 对应频道，rss 为 null。
 */
export async function getCurrentsShadowComparison(
  dbLike: CurrentsDB,
  nowMs: number = Date.now(),
) {
  const since = nowMs - 24 * 3600_000;
  const rows = await dbLike
    .select()
    .from(currentsShadow)
    .where(gte(currentsShadow.createdAt, since));
  const snapshots = await dbLike.select().from(channelSnapshots);
  const snapshotById = new Map(snapshots.map((s) => [s.channelId, s]));

  const channels = CURRENTS_CHANNELS.map((ch) => {
    const mine = rows.filter((r) => r.channelId === ch.id);
    const ok = mine.filter((r) => !r.error);
    const totalItems = ok.reduce((n, r) => n + r.itemCount, 0);
    const totalChinese = ok.reduce((n, r) => n + r.chineseTitleCount, 0);
    const totalImages = ok.reduce((n, r) => n + r.imageCount, 0);
    const latestMs = ok.reduce<number | null>(
      (acc, r) =>
        r.latestPublishedAt !== null &&
        (acc === null || r.latestPublishedAt > acc)
          ? r.latestPublishedAt
          : acc,
      null,
    );
    const ages = ok
      .map((r) => r.avgAgeMinutes)
      .filter((v): v is number => v !== null);
    const last = mine.length
      ? mine.reduce((a, b) => (b.createdAt > a.createdAt ? b : a))
      : null;

    let rss: {
      itemCount: number;
      chineseRatio: number | null;
      imageRate: null;
      latestPublishedAt: string | null;
      fetchedAt: string;
    } | null = null;
    const snap = snapshotById.get(ch.id);
    if (snap) {
      let items: NewsItem[] = [];
      try {
        const parsed = JSON.parse(snap.itemsJson) as unknown;
        if (Array.isArray(parsed)) items = parsed as NewsItem[];
      } catch {
        items = [];
      }
      const chinese = items.filter((it) => isChineseTitle(it.title ?? ""))
        .length;
      const latestRssMs = items.reduce<number | null>((acc, it) => {
        const ms = Date.parse(it.publishedAt ?? "");
        return Number.isNaN(ms) || (acc !== null && acc >= ms) ? acc : ms;
      }, null);
      rss = {
        itemCount: items.length,
        chineseRatio: items.length ? round3(chinese / items.length) : null,
        imageRate: null,
        latestPublishedAt:
          latestRssMs !== null ? new Date(latestRssMs).toISOString() : null,
        fetchedAt: new Date(snap.fetchedAt).toISOString(),
      };
    }

    return {
      channelId: ch.id,
      currents: {
        runs: mine.length,
        failedRuns: mine.length - ok.length,
        avgItemCount: ok.length ? round3(totalItems / ok.length) : null,
        chineseRatio: totalItems ? round3(totalChinese / totalItems) : null,
        imageRate: totalItems ? round3(totalImages / totalItems) : null,
        latestPublishedAt:
          latestMs !== null ? new Date(latestMs).toISOString() : null,
        avgAgeMinutes: ages.length
          ? Math.round((ages.reduce((a, b) => a + b, 0) / ages.length) * 10) /
            10
          : null,
        lastRunAt: last ? new Date(last.createdAt).toISOString() : null,
        lastError: last?.error ?? null,
      },
      rss,
    };
  });

  return {
    generatedAt: new Date(nowMs).toISOString(),
    windowHours: 24,
    hasKey: Boolean((process.env.CURRENTS_API_KEY ?? "").trim()),
    callsTodayUtc: await currentsCallsTodayUtc(dbLike, nowMs),
    dailyCap: CURRENTS_DAILY_CAP,
    note: "影子对比数据，不参与页面新闻展示；RSS 条目不带图片字段，rss.imageRate 为 null；tech 无 RSS 对应频道。",
    channels,
  };
}
