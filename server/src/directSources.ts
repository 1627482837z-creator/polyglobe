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
 * 合并策略（实测结论）：直连源与 Google News Top 10 的精确标题匹配率
 * 是 0/26（两者选稿窗口不同），所以不做“标题合并替换”，而是把直连源
 * 文章作为补充条目追加到频道末尾（rank 顺延），url 即原文 URL，
 * urlSource 标明来源，urlStatus='direct'。Google News 原有条目不动，
 * 其 urlStatus='google-news-unresolvable'。
 */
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

const MAX_PER_SOURCE = 5;
const MAX_SUPPLEMENT_PER_CHANNEL = 12;

function decodeEntities(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) =>
      String.fromCodePoint(parseInt(n, 16)),
    );
}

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
  run: () => Promise<DirectItem[]>;
  label: string;
};

const SUPPLEMENTS: Record<string, SupplementSpec[]> = {
  cn: [
    {
      label: "cctv-jsonp/china",
      run: () => fetchCctv("china", MAX_PER_SOURCE),
    },
    {
      label: "xinhua-home",
      run: () =>
        fetchHomepageArticles(
          "https://www.xinhuanet.com/",
          "新华网",
          "xinhua-home",
          /^https:\/\/www\.xinhuanet\.com\/20\d{6}\/[0-9a-f]{32}\/c\.html$/,
          "https://www.xinhuanet.com/",
          MAX_PER_SOURCE,
        ),
    },
    {
      label: "chinanews-rss/china",
      run: () =>
        fetchRssSource(
          "https://www.chinanews.com.cn/rss/china.xml",
          "中国新闻网",
          "chinanews-rss",
          MAX_PER_SOURCE,
        ),
    },
  ],
  global: [
    {
      label: "cctv-jsonp/world",
      run: () => fetchCctv("world", 4),
    },
    {
      label: "chinanews-rss/world",
      run: () =>
        fetchRssSource(
          "https://www.chinanews.com.cn/rss/world.xml",
          "中国新闻网",
          "chinanews-rss",
          4,
        ),
    },
    {
      label: "bbc-rss/world",
      run: () =>
        fetchRssSource(
          "https://feeds.bbci.co.uk/news/world/rss.xml",
          "BBC",
          "bbc-rss",
          4,
        ),
    },
  ],
  gb: [
    {
      label: "bbc-rss/top",
      run: () =>
        fetchRssSource(
          "https://feeds.bbci.co.uk/news/rss.xml",
          "BBC",
          "bbc-rss",
          MAX_PER_SOURCE,
        ),
    },
    {
      label: "bbc-rss/world",
      run: () =>
        fetchRssSource(
          "https://feeds.bbci.co.uk/news/world/rss.xml",
          "BBC",
          "bbc-rss",
          MAX_PER_SOURCE,
        ),
    },
  ],
};

/**
 * 拉取某频道的直连源补充条目。单个源失败只记日志、不拖垮频道刷新。
 * 人民网首页源目前只在验收脚本里用（其首页更新较慢），不并入频道，
 * 避免把 20 天前的旧闻当成当日头条。
 */
export async function fetchDirectSupplements(
  channelId: string,
): Promise<DirectItem[]> {
  const specs = SUPPLEMENTS[channelId] ?? [];
  if (specs.length === 0) return [];
  const settled = await Promise.allSettled(specs.map((s) => s.run()));
  const out: DirectItem[] = [];
  settled.forEach((r, i) => {
    if (r.status === "fulfilled") {
      out.push(...r.value);
    } else {
      console.warn(
        `[direct] ${channelId} 补充源 ${specs[i].label} 失败：${(r.reason as Error).message}`,
      );
    }
  });
  const seen = new Set<string>();
  return out
    .filter((it) => {
      const k = it.url.toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, MAX_SUPPLEMENT_PER_CHANNEL);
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
