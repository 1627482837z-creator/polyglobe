/**
 * GDELT 备用新闻源（2026-12-10 加，“一个主来源 + 一个备用来源”结构里的备用）。
 *
 * 定位：只在主源 Google News RSS 失败时才用，平时绝不混用。见 server/src/news.ts
 * 的 fetchChannelItemsWithFallback。
 *
 * 接口：GDELT DOC 2.0 API，https://api.gdeltproject.org/api/v2/doc/doc，
 * 免费免 key，无需存任何密钥。统一参数 mode=ArtList、timespan=24h、
 * maxrecords=10、sort=DateDesc、format=json。
 *
 * 实测记录（2026-12-10，云电脑出口，见 docs/主备来源-1加1实现报告.md）：
 * - sourcecountry:US 成功返回 200，3 条均为美国来源、时间在 24h 内，
 *   但内容未经精选（有房贷通稿、娱乐八卦），质量明显低于 Google News 头条。
 * - 随后 sourcecountry:CN、Mongolia 连续返回 HTTP 429，即使间隔 70 秒
 *   也一样——这台共享出口 IP 已被 GDELT 限流。所以备用在云端不一定每次
 *   都能拉到；429 时本模块直接抛错，调用方记 failed、保留旧快照，绝不编造数据。
 * - global 的通用查询未及实测（同样被 429 挡住），query 先用 "world"，
 *   覆盖面有限，报告里如实写明，未硬编。
 *
 * 限流：GDELT 要求调用间隔至少 5 秒。本模块用一条串行链保证所有调用
 * （哪怕 6 个刷新 worker 同时触发备用）依次执行、间隔 ≥5 秒，绝不并发打。
 *
 * TimelineVol 没有接：备用模式下 rank 就是 DateDesc 顺序，报道量不参与
 * 排序；多调一次 TimelineVol 只会让本已紧张的限流更紧张（每次备用刷新
 * 最多 34 次调用已够多），收益为零，所以刻意不接。
 *
 * 代理：复用 rss.ts 的 fetchText（走 proxyFetch 的本地代理逻辑），
 * 不自己另写代理探测。
 */
import type { ChannelDef } from "./channels";
import { fetchText, isHttpUrl, normalizeUrl } from "./rss";
import type { NewsItem } from "./schema";
import { classifyPublishedTime } from "./publishedTime";

/** GDELT 调用之间最小间隔（毫秒），GDELT 要求至少 5 秒。 */
export const GDELT_MIN_INTERVAL_MS = 5_000;
/** 单次 GDELT 调用超时（毫秒），与 rss.ts 的 FETCH_TIMEOUT_MS 一致。 */
export const GDELT_TIMEOUT_MS = 20_000;

const GDELT_ENDPOINT = "https://api.gdeltproject.org/api/v2/doc/doc";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 距上次调用还需等待多久（纯函数，供单元测试）。 */
export function delayBeforeNextCall(lastCallAt: number, now: number): number {
  return Math.max(0, GDELT_MIN_INTERVAL_MS - (now - lastCallAt));
}

/**
 * 按频道类型构造 GDELT 查询（实测前先定的形式，实测结果见本文件头注释与报告）：
 * - edition 频道：sourcecountry:<ISO2>（频道 id 即 ISO2 小写，如 cn→CN、us→US），
 *   返回该国来源的文章；
 * - search 频道（mn/kz/ir）：英文国家名关键词（Mongolia / Kazakhstan / Iran）；
 * - global 频道：不加国家过滤，通用 query "world"，覆盖面有限、未经精选。
 */
export function buildGdeltQuery(ch: ChannelDef): string {
  if (ch.kind === "world") return "world";
  if (ch.kind === "search") {
    const en = ch.en.toLowerCase();
    return en.charAt(0).toUpperCase() + en.slice(1);
  }
  return `sourcecountry:${ch.id.toUpperCase()}`;
}

/** GDELT seendate（YYYYMMDDHHMMSSZ）转 ISO；解析失败返回 null。 */
export function parseGdeltSeendate(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const m = raw.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m
    .slice(1)
    .map((x) => Number(x));
  // Date.UTC 会把越界值自动进位（如 13 月变次年 1 月），必须先校验范围。
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59)
    return null;
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

type GdeltArticle = {
  url?: unknown;
  title?: unknown;
  seendate?: unknown;
  domain?: unknown;
};

/**
 * GDELT ArtList 原始 JSON → NewsItem[]（纯函数，供单元测试与拉取共用）：
 * 标题短于 6 字、无 http(s) URL 的丢弃；按归一化链接 + 标题去重，取前 10，rank 1-10。
 * 字段约定（诚实标注，不冒充已验证可读）：GDELT 给的就是原文链接，
 * originalUrl=url，canonicalUrl 不填（未验证），urlSource="gdelt"，
 * urlStatus="direct"，readable=false，readerStatus="unknown"，articleReadable=false。
 * 这样站内阅读入口能拿到真实 URL 去尝试，但前端不会谎称已验证可读。
 */
export function gdeltArticlesToItems(raw: unknown): NewsItem[] {
  const articles: unknown[] =
    raw !== null &&
    typeof raw === "object" &&
    Array.isArray((raw as { articles?: unknown }).articles)
      ? ((raw as { articles: unknown[] }).articles as unknown[])
      : [];
  const seen = new Set<string>();
  const out: NewsItem[] = [];
  for (const a of articles) {
    const art = a as GdeltArticle;
    const title = typeof art.title === "string" ? art.title.trim() : "";
    const url = typeof art.url === "string" ? art.url.trim() : "";
    if (title.length < 6) continue;
    if (!isHttpUrl(url)) continue;
    const key = `${normalizeUrl(url)}\n${title.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: normalizeUrl(url),
      rank: out.length + 1,
      title,
      url,
      originalUrl: url,
      source:
        typeof art.domain === "string" && art.domain.trim()
          ? art.domain.trim()
          : new URL(url).hostname,
      ...classifyPublishedTime({
        sourceId: "gdelt",
        raw: typeof art.seendate === "string" ? art.seendate : null,
        parsedMs: (() => { const v = parseGdeltSeendate(art.seendate); return v ? Date.parse(v) : NaN; })(),
        seen: true,
      }),
      urlSource: "gdelt",
      urlStatus: "direct",
      readable: false,
      readerStatus: "unknown",
      articleReadable: false,
    });
    if (out.length >= 10) break;
  }
  return out;
}

// ---- 限流串行链：所有 GDELT 调用排队依次执行，间隔 ≥5 秒 ----
let lastGdeltCallAt = 0;
let gdeltChain: Promise<unknown> = Promise.resolve();

/** 仅供单元测试重置限流状态。 */
export function resetGdeltRateLimitForTest(): void {
  lastGdeltCallAt = 0;
  gdeltChain = Promise.resolve();
}

async function fetchGdeltTop10Once(
  ch: ChannelDef,
  fetchFn: (url: string) => Promise<string>,
): Promise<NewsItem[]> {
  const params = new URLSearchParams({
    query: buildGdeltQuery(ch),
    mode: "ArtList",
    timespan: "24h",
    maxrecords: "10",
    sort: "DateDesc",
    format: "json",
  });
  const url = `${GDELT_ENDPOINT}?${params.toString()}`;
  let text: string;
  try {
    text = await fetchFn(url);
  } catch (err) {
    const msg = (err as Error).message;
    if (/429/.test(msg)) {
      throw new Error(
        `GDELT 限流（HTTP 429）：调用过于频繁或出口 IP 被限流，备用失败：${msg}`,
      );
    }
    throw err;
  }
  if (text.trimStart().startsWith("Please limit requests")) {
    throw new Error(
      "GDELT 限流（429）：返回限流提示文本，调用过于频繁或出口 IP 被限流，备用失败",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error("GDELT 返回不是合法 JSON，备用失败");
  }
  return gdeltArticlesToItems(parsed);
}

/**
 * 拉取一个频道的 GDELT 备用 Top 10。fetchFn 默认用 rss.ts 的 fetchText
 * （走本地代理，单次 20 秒超时）；测试可注入 mock。
 * 失败时抛错（由调用方记入 failed、保留旧快照）；返回 [] 表示 0 条有效新闻，
 * 调用方同样按失败处理。
 */
export async function fetchGdeltTop10(
  ch: ChannelDef,
  fetchFn: (url: string) => Promise<string> = fetchText,
): Promise<NewsItem[]> {
  const run = gdeltChain.then(async () => {
    const wait = delayBeforeNextCall(lastGdeltCallAt, Date.now());
    if (wait > 0) {
      console.log(`[gdelt] ${ch.id} 限流等待 ${wait}ms 再调 GDELT`);
      await sleep(wait);
    }
    lastGdeltCallAt = Date.now();
    return fetchGdeltTop10Once(ch, fetchFn);
  });
  // 链上挂住本次调用的结果（无论成功失败），下一调排在它后面；返回原 run 给调用方。
  gdeltChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}
