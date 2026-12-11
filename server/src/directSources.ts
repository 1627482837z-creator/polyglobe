/**
 * 直连新闻源（2026-12-10 加，站内阅读彻底改造的一部分）。
 *
 * 为什么需要它：Google News RSS 只给加密跳转 URL（CBMi），解不出原文，
 * 所以 Google News 只能做“新闻发现”，不能做“原文入口”。本模块从媒体
 * 官方渠道直接拿真实原文 URL，补充进对应频道，带“可读”标记。
 *
 * 实测过的源（2026-12-10，云电脑出口）：
 * - 央视网官方 JSONP：news.cctv.com/2019/07/gaiban/cmsdatainterface/page/
 *   china_1.jsonp / world_1.jsonp，200，80 条，直接给 news.cctv.com 文章 URL。
 * - 新华网官网首页：www.xinhuanet.com，200，文章链接是相对地址
 *   `20261210/<hash>/c.html`，拼成绝对 URL 即为原文。
 *   注意：新华网旧 RSS 子域 rss.xinhuanet.com 已不通（空回复），不用它。
 * - 人民网首页：www.people.com.cn，200，文章链接是
 *   `http(s)://*.people.com.cn/n1/…/*.html`，直接可用。
 *   注意：人民网官方 RSS（www.people.com.cn/rss/politics.xml 等）已停更，
 *   最新一条停留在 2025-06-05，18 个月没更新，不用它。
 * - 中新网官方 RSS：www.chinanews.com.cn/rss/china.xml / world.xml，
 *   200，当天更新，直接给原文 URL。
 * - BBC 官方 RSS：feeds.bbci.co.uk/news/rss.xml / world/rss.xml，200，
 *   当天更新，直接给 www.bbc.co.uk/news/articles/… URL。
 *
 * 明确不用的源：
 * - 路透社：无官方 RSS（2020 年停更）；reuters.com 全站 401（JS 验证），
 *   robots.txt 明确禁止未经书面同意的自动采集。本项目不抓路透社直连，
 *   验收里“BBC 或 Reuters”以 BBC 为准，路透社记为未解决。
 * - 标题模糊搜索（Bing 等）：实测返回随机无关结果，禁止用它认定原文。
 *
 * 合并策略（2026-12-10 标题匹配补链后）：
 * 1）先匹配：Google News Top 10 里标题与直连源候选完全相同的，补上原文
 *    链接（见 news.ts mergeSupplements，urlStatus='title-matched'）；
 * 2）再追加：没匹配上的直连源文章追加到频道末尾（rank 顺延），
 *    url 即原文 URL，urlSource 标明来源，urlStatus='direct'。
 * 实测（2026-12-10 23:30，线上真实数据）：只拿每源前 5 条做池子时严格
 * 匹配率是 0/30——不是标题写得不一样，是池子太小（央视 JSONP 本来有
 * 80 条，第 1 条央视文章就在第 6 条之后）。所以匹配用的候选池取源的
 * 完整列表（每源最多 80 条），追加仍按每源 5 条、每频道 12 条封顶，
 * 追加条数与旧行为一致。
 */
import { decodeEntities } from "./decodeEntities";
import { fetchText, parseRssItems } from "./rss";
import type { NewsItem } from "./schema";

export type DirectSourceId =
  | "cctv-jsonp"
  | "xinhua-home"
  | "people-home"
  | "chinanews-rss"
  | "bbc-rss";

export type DirectItem = NewsItem & {
  /** 真实原文 URL（与 url 相同，url 不再是 Google News 跳转链接） */
  originalUrl: string;
  canonicalUrl: string;
  urlSource: DirectSourceId | "google-news";
  urlStatus: "direct" | "google-news-unresolvable" | "resolved" | "failed";
  readable: boolean;
};

export const MAX_PER_SOURCE = 5;
export const MAX_SUPPLEMENT_PER_CHANNEL = 12;

function cleanTitle(t: string): string {
  return decodeEntities(t).replace(/\s+/g, " ").trim();
}

function toDirectItem(
  title: string,
  url: string,
  source: string,
  publishedAt: string,
  urlSource: DirectSourceId,
): DirectItem | null {
  const t = cleanTitle(title);
  if (t.length < 6 || !url.startsWith("http")) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const abs = u.toString();
  return {
    rank: 0,
    title: t,
    url: abs,
    source,
    publishedAt: publishedAt || new Date().toISOString(),
    originalUrl: abs,
    canonicalUrl: abs,
    urlSource,
    urlStatus: "direct",
    readable: true,
    id: abs,
    readerStatus: "readable",
    articleReadable: true,
  };
}

/** 央视 JSONP：world({...}) / china({...}) 包裹的 JSON，list[].{title,url,focus_date} */
async function fetchCctv(
  page: "china" | "world",
  limit: number,
): Promise<DirectItem[]> {
  const raw = await fetchText(
    `https://news.cctv.com/2019/07/gaiban/cmsdatainterface/page/${page}_1.jsonp`,
  );
  const m = raw.match(/^[a-zA-Z_]+\(([\s\S]*)\)\s*;?\s*$/);
  const data = JSON.parse(m ? m[1] : raw) as {
    data?: { list?: { title?: string; url?: string; focus_date?: string }[] };
  };
  const list = data.data?.list ?? [];
  const out: DirectItem[] = [];
  for (const it of list) {
    if (!it.title || !it.url) continue;
    const pub = it.focus_date
      ? new Date(it.focus_date.replace(" ", "T") + "+08:00").toISOString()
      : new Date().toISOString();
    const d = toDirectItem(it.title, it.url, "央视网", pub, "cctv-jsonp");
    if (d) out.push(d);
    if (out.length >= limit) break;
  }
  return out;
}

/** 官网首页文章链接提取（新华网 / 人民网）：只认本站文章 URL 形态，拒绝导航/专题页。 */
async function fetchHomepageArticles(
  homeUrl: string,
  source: string,
  urlSource: DirectSourceId,
  pattern: RegExp,
  base: string,
  limit: number,
): Promise<DirectItem[]> {
  const html = await fetchText(homeUrl);
  const out: DirectItem[] = [];
  const seen = new Set<string>();
  for (const m of html.matchAll(
    /<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi,
  )) {
    const href = m[1].trim();
    const titleRaw = m[2].replace(/<[^>]*>/g, " ").trim();
    if (!href || titleRaw.length < 6) continue;
    let abs: string;
    try {
      abs = new URL(href, base).toString();
    } catch {
      continue;
    }
    if (!pattern.test(abs)) continue;
    if (seen.has(abs)) continue;
    seen.add(abs);
    // 链接里的日期（/20261210/ 或 /n1/2026/1120/）当发布时间近似值
    const dm = abs.match(/\/20(\d{2})(\d{2})(\d{2})\//) ??
      abs.match(/\/n1\/20(\d{2})\/(\d{2})(\d{2})\//);
    const pub = dm
      ? new Date(
          Date.UTC(2000 + Number(dm[1]), Number(dm[2]) - 1, Number(dm[3])),
        ).toISOString()
      : new Date().toISOString();
    const d = toDirectItem(titleRaw, abs, source, pub, urlSource);
    if (d) out.push(d);
    if (out.length >= limit) break;
  }
  return out;
}

/** 官方 RSS（中新网 / BBC）：复用 rss.ts 的解析，link 即原文 URL。 */
async function fetchRssSource(
  feedUrl: string,
  source: string,
  urlSource: DirectSourceId,
  limit: number,
): Promise<DirectItem[]> {
  const xml = await fetchText(feedUrl);
  const items = parseRssItems(xml);
  const out: DirectItem[] = [];
  for (const it of items) {
    const d = toDirectItem(it.title, it.url, source, it.publishedAt, urlSource);
    if (d) out.push(d);
    if (out.length >= limit) break;
  }
  return out;
}

type SupplementSpec = {
  run: (limit: number) => Promise<DirectItem[]>;
  label: string;
};

/** 标题匹配用的候选池上限（每源）：央视 JSONP 本身 80 条，BBC/中新 RSS
 *  30 条上下，首页源按文章 URL 形态过滤后也不会超过这个数。 */
export const MATCH_POOL_PER_SOURCE = 80;

const SUPPLEMENTS: Record<string, SupplementSpec[]> = {
  cn: [
    {
      label: "cctv-jsonp/china",
      run: (limit) => fetchCctv("china", limit),
    },
    {
      label: "xinhua-home",
      run: (limit) =>
        fetchHomepageArticles(
          "https://www.xinhuanet.com/",
          "新华网",
          "xinhua-home",
          /^https:\/\/www\.xinhuanet\.com\/20\d{6}\/[0-9a-f]{32}\/c\.html$/,
          "https://www.xinhuanet.com/",
          limit,
        ),
    },
    {
      label: "chinanews-rss/china",
      run: (limit) =>
        fetchRssSource(
          "https://www.chinanews.com.cn/rss/china.xml",
          "中国新闻网",
          "chinanews-rss",
          limit,
        ),
    },
  ],
  global: [
    {
      label: "cctv-jsonp/world",
      run: (limit) => fetchCctv("world", limit),
    },
    {
      label: "chinanews-rss/world",
      run: (limit) =>
        fetchRssSource(
          "https://www.chinanews.com.cn/rss/world.xml",
          "中国新闻网",
          "chinanews-rss",
          limit,
        ),
    },
    {
      label: "bbc-rss/world",
      run: (limit) =>
        fetchRssSource(
          "https://feeds.bbci.co.uk/news/world/rss.xml",
          "BBC",
          "bbc-rss",
          limit,
        ),
    },
  ],
  gb: [
    {
      label: "bbc-rss/top",
      run: (limit) =>
        fetchRssSource(
          "https://feeds.bbci.co.uk/news/rss.xml",
          "BBC",
          "bbc-rss",
          limit,
        ),
    },
    {
      label: "bbc-rss/world",
      run: (limit) =>
        fetchRssSource(
          "https://feeds.bbci.co.uk/news/world/rss.xml",
          "BBC",
          "bbc-rss",
          limit,
        ),
    },
  ],
};

export type DirectCandidate = {
  item: DirectItem;
  /** 候选来自哪个补充源（追加时按源封顶用，与旧行为一致） */
  sourceLabel: string;
};

/** 各源拉取的公共实现：单个源失败只记日志、不拖垮频道刷新。 */
async function fetchDirectRaw(
  channelId: string,
  perSourceLimit: number,
): Promise<DirectCandidate[]> {
  const specs = SUPPLEMENTS[channelId] ?? [];
  if (specs.length === 0) return [];
  const settled = await Promise.allSettled(
    specs.map((s) => s.run(perSourceLimit)),
  );
  const out: DirectCandidate[] = [];
  settled.forEach((r, i) => {
    if (r.status === "fulfilled") {
      for (const item of r.value) {
        out.push({ item, sourceLabel: specs[i].label });
      }
    } else {
      console.warn(
        `[direct] ${channelId} 补充源 ${specs[i].label} 失败：${(r.reason as Error).message}`,
      );
    }
  });
  const seen = new Set<string>();
  return out.filter((c) => {
    const k = c.item.url.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * 拉取某频道的直连源补充条目（追加用：每源 5 条、每频道 12 条封顶）。
 * 人民网首页源目前只在验收脚本里用（其首页更新较慢），不并入频道，
 * 避免把 20 天前的旧闻当成当日头条。
 */
export async function fetchDirectSupplements(
  channelId: string,
): Promise<DirectItem[]> {
  const raw = await fetchDirectRaw(channelId, MAX_PER_SOURCE);
  return raw.map((c) => c.item).slice(0, MAX_SUPPLEMENT_PER_CHANNEL);
}

/**
 * 拉取某频道的标题匹配候选池（匹配用：每源最多 MATCH_POOL_PER_SOURCE 条，
 * 不截成 5 条）。news.ts 的 mergeSupplements 用同一份候选先做标题匹配、
 * 再把没匹配上的按旧规则追加，避免同一篇文章出现两次，也避免为匹配
 * 和追加各拉一次源导致两次快照不一致。
 */
export async function fetchDirectCandidates(
  channelId: string,
): Promise<DirectCandidate[]> {
  return fetchDirectRaw(channelId, MATCH_POOL_PER_SOURCE);
}

/** 验收用：人民网首页直连（不并入频道刷新）。 */
export async function fetchPeopleHomepage(limit = 5): Promise<DirectItem[]> {
  return fetchHomepageArticles(
    "https://www.people.com.cn/",
    "人民网",
    "people-home",
    /^https?:\/\/[^/]+\.people\.com\.cn\/n1\/20\d{2}\/\d{4}\/c\d+-\d+\.html$/,
    "https://www.people.com.cn/",
    limit,
  );
}
