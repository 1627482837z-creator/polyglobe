import type { ChannelDef } from "./channels";
import type { CoverageLink, NewsItem } from "./schema";
import { parseHTML } from "linkedom";
import { decodeEntities } from "./decodeEntities";
import { normalizeHtmlText } from "./htmlNormalize";
import { classifyPublishedTime } from "./publishedTime";
import { isTitleEchoSummary, isLivePromoSummary } from "./summaryGovernance";
import { readBodyCapped } from "./limits";
import {
  ProxyTunnelError,
  describeProxy,
  fetchTextViaProxy,
  invalidateProxyCache,
  resolveProxyConfig,
} from "./proxyFetch";

export { describeProxy, resolveProxyConfig };

const FETCH_TIMEOUT_MS = 20_000;

/** 只接受 http(s) 链接，其他协议直接丢弃（与原项目一致）。 */
export function isHttpUrl(url: string): boolean {
  try {
    const u = new URL(url.trim());
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * 不标识文章的查询参数：去掉后同一篇文章不会因跳转/展示/追踪参数不同而被误判为新内容。
 * `oc` 是 Google News 链接上的固定展示参数，文章标识在路径里（/rss/articles/CBMi…）。
 */
const TRACKING_PARAMS = new Set([
  "oc",
  "fbclid",
  "gclid",
  "gclsrc",
  "dclid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "_ga",
  "_gl",
  "yclid",
  "twclid",
  "igshid",
  "vero_id",
  "vero_conv",
  "pk_campaign",
  "pk_kwd",
]);

/**
 * 链接归一化（服务端与前端共用同一规则，见 client/src/api.ts）：
 * 统一 https、小写 host、去 www. 前缀、去末尾斜杠、去 fragment；
 * 查询参数只去掉追踪/展示参数，其余参数保留并按 key 排序。
 * 解析失败时返回 trim 后的原字符串，不抛错。
 */
export function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return trimmed;
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  let path = u.pathname;
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  const kept = [...u.searchParams.entries()]
    .filter(
      ([k]) =>
        !TRACKING_PARAMS.has(k.toLowerCase()) &&
        !k.toLowerCase().startsWith("utm_"),
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const params = new URLSearchParams();
  for (const [k, v] of kept) params.append(k, v);
  const qs = params.toString();
  return `https://${host}${path}${qs ? `?${qs}` : ""}`;
}

function pickTag(block: string, tag: string): string | null {
  const m = block.match(
    new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i"),
  );
  return m ? decodeEntities(m[1]).trim() : null;
}

/** Canonical, query-free Google News group member. Reject arbitrary URLs. */
export function groupId(url: string): string {
  return /^https:\/\/news\.google\.com\/rss\/articles\/[\w-]{8,2048}(?:\?[^#\s]*)?$/.test(url)
    ? url.split("?")[0] : "";
}

/** Preserve editor/aggregator links separately from summaries. Only a group
 * led by the exact Google News item is eligible. No raw publisher targets,
 * tracking parameters, embedded HTML or additional anchor actions survive. */
export function coverageLinks(raw: string | null, lead: CoverageLink): CoverageLink[] {
  if (!raw || raw.length > 32_000 || !/<ol\b/i.test(raw)) return [];
  const key = groupId(lead.url);
  if (!key) return [];
  const label = (s: string) => s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
  const seen = new Set([key]);
  const outlets = new Set([label(lead.source)]);
  const links: CoverageLink[] = [];
  try {
    const root = parseHTML(raw).document.querySelector("ol");
    if (!root) return [];
    const rows = Array.from(root.children).slice(0, 8);
    for (const [i, row] of rows.entries()) {
      const anchors = row.querySelectorAll("a[href]");
      const a = anchors[0];
      const url = groupId(a?.getAttribute("href") ?? "");
      const title = (a?.textContent ?? "").replace(/\s+/g, " ").trim();
      const source = (row.querySelector("font")?.textContent ?? "").replace(/\s+/g, " ").trim();
      const valid = row.tagName === "LI" && anchors.length === 1 && url && source &&
        source.length <= 100 && title.length >= 6 && title.length <= 400;
      if (i === 0) {
        if (!valid || url !== key || label(title) !== label(lead.title) ||
            label(source) !== label(lead.source)) return [];
        continue;
      }
      if (!valid || seen.has(url) || outlets.has(label(source))) continue;
      seen.add(url);
      outlets.add(label(source));
      links.push({ url, title, source });
      if (links.length === 4) break;
    }
  } catch { return []; }
  return links;
}

type RssOptions = { sourceId?: string; fetchedAtMs?: number; captureContent?: boolean };
type RssItem = NewsItem & { encodedContent?: string };
export function parseRssItems(
  xml: string,
  opts: RssOptions = {},
): RssItem[] {
  return parseRss(xml, opts);
}

/**
 * 阿拉伯语本地化日期（Youm7 实测格式，2026-12-11）：
 * “الجمعة، 11 ديسمبر 2026 04:00 ص” / “الخميس، 10 ديسمبر 2026 10:18 م”，
 * ص=上午、م=下午，埃及月名（يناير…ديسمبر），时区开罗（冬 +02、夏令时约 +03）。
 * Date.parse 解不了这种串，旧逻辑会以抓取时间近似——新鲜度判断随之失真，
 * 故单独解析。阿拉伯-印度数字（٠١٢٣…）一并归一。解不了返回 NaN。
 */
const ARABIC_MONTHS: Record<string, number> = {
  "يناير": 0, "فبراير": 1, "مارس": 2, "أبريل": 3, "ابريل": 3,
  "مايو": 4, "يونيو": 5, "يوليو": 6, "أغسطس": 7, "اغسطس": 7,
  "سبتمبر": 8, "أكتوبر": 9, "اكتوبر": 9, "نوفمبر": 10, "ديسمبر": 11,
};

export function parseArabicFeedDate(raw: string): number {
  const s = raw.replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));
  const m = s.match(/(\d{1,2})\s+(\S+)\s+(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([صم])?/);
  if (!m) return NaN;
  const month = ARABIC_MONTHS[m[2]];
  if (month === undefined) return NaN;
  let hour = Number(m[4]);
  if (m[7] === "م" && hour < 12) hour += 12;
  if (m[7] === "ص" && hour === 12) hour = 0;
  // 开罗夏令时近似：5-9 月 +03，其余 +02（4 月底/10 月底切换周误差 1 小时，
  // 只影响新鲜度分档边界，不影响条目取舍）
  const offsetH = month >= 4 && month <= 8 ? 3 : 2;
  return Date.UTC(
    Number(m[3]), month, Number(m[1]), hour - offsetH,
    Number(m[5]), Number(m[6] ?? 0),
  );
}

/** Tuổi Trẻ pubDate 无时区本地串（M/D/YYYY h:mm:ss AM/PM，越南 +07）：
 * 当 UTC 解析会未来 4-5h（1.1 实证），按登记时区解析。 */
export function parseTuoiTreFeedDate(raw: string): number {
  const m = raw.replace(/\u202f/g, " ").match(
    /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)$/i,
  );
  if (!m) return NaN;
  let hour = Number(m[4]) % 12;
  if (/pm/i.test(m[7])) hour += 12;
  return Date.UTC(Number(m[3]), Number(m[1]) - 1, Number(m[2]),
    hour - 7, Number(m[5]), Number(m[6] ?? 0));
}

/** feed 日期统一入口：标准格式走 Date.parse，失败再试阿拉伯语本地化格式。 */
export function parseFeedDate(raw: string): number {
  const std = Date.parse(raw);
  return Number.isFinite(std) ? std : parseArabicFeedDate(raw);
}

/** RSS 摘要清洗：去标签/实体、限长；链接列表型 description
 * （Google News 常把相关报道链接塞进 description）直接拒绝，
 * 避免把推荐列表当摘要（阶段2）。 */
export function cleanFeedSummary(
  raw: string | null,
  title: string,
  source?: string,
): string | undefined {
  if (!raw) return undefined;
  const anchorCount = (raw.match(/<a\s/gi) ?? []).length;
  if (anchorCount > 3) return undefined;
  const text = normalizeHtmlText(raw);
  if (text.length < 30 || text === title) return undefined;
  // 阶段1.3第三批：标题回声（标题+媒体名/样板尾巴）不入库、不下发，
  // 避免 SUCCESS_SUMMARY 虚高；纠正虚假指标，非摘要能力退步。
  if (isTitleEchoSummary(text, title, source)) return undefined;
  if (isLivePromoSummary(text)) return undefined;
  if (/^(相关阅读|推荐阅读|related)/i.test(text)) return undefined;
  return text.slice(0, 2000);
}

function parseRss(xml: string, opts: RssOptions = {}): RssItem[] {
  const items: RssItem[] = [];
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) ?? [];
  for (const block of blocks) {
    const titleRaw = pickTag(block, "title");
    const link = pickTag(block, "link");
    if (!titleRaw || !link || !isHttpUrl(link)) continue;
    const source = pickTag(block, "source") ?? "";
    // Google News RSS 标题常带 " - 来源" 后缀（如 "标题 - 中国新闻网"），与原项目一致去掉它
    const suffix = source ? ` - ${source}` : "";
    const title =
      suffix && titleRaw.endsWith(suffix)
        ? titleRaw.slice(0, -suffix.length).trim()
        : titleRaw;
    // pubDate 为主，RDF 源（如 DW）日期在 dc:date；无日期或日期不可解析
    // （如 Hankyoreh 无 pubDate、个别源本地化日期串）时以抓取时间近似，
    // 绝不因一条坏日期让整个 feed 解析抛错。
    const pubDate = pickTag(block, "pubDate") ?? pickTag(block, "dc:date");
    const parsed = !pubDate ? NaN
      : opts.sourceId === "tuoi-tre-rss" ? parseTuoiTreFeedDate(pubDate)
      : parseFeedDate(pubDate);
    // 阶段1.2：缺失/非法不再用抓取时刻冒充，标 unknown 且展示时间为 null
    const time = classifyPublishedTime({
      sourceId: opts.sourceId, raw: pubDate, parsedMs: parsed,
      fetchedAtMs: opts.fetchedAtMs,
    });
    const encoded = pickTag(block, "content:encoded");
    const summaryFromContent = cleanFeedSummary(encoded, title, source);
    const description = pickTag(block, "description");
    const isGroup = opts.sourceId === "google-news" && /<ol\b/i.test(description ?? "");
    const summary = summaryFromContent ?? (isGroup ? undefined : cleanFeedSummary(description, title, source));
    items.push({
      rank: 0, title, url: link, source, ...time,
      ...(opts.sourceId === "google-news" ? {
        claimedPublisherUrl: block.match(/<source\b[^>]*\burl=["'](https?:\/\/[^"']+)["']/i)?.[1],
        coverage: isGroup ? coverageLinks(description, { title, url: link, source }) : [],
      } : {}),
      // Keep the publisher's body out of the short description and public snapshot.
      ...(opts.captureContent && encoded && encoded.length <= 120_000 ? { encodedContent: encoded } : {}),
      ...(summary
        ? { summary, summaryKind: summaryFromContent ? "rss-content" as const : "rss-description" as const }
        : {}),
    });
  }
  return items;
}

/**
 * 拉取一个 URL 的全文。优先走本地代理（自动识别本机代理端口，见
 * server/src/proxyFetch.ts）：Bun 的 fetch 不走 Windows 系统代理，直连
 * news.google.com 在国内会一直挂起直到超时；只有代理隧道本身建不起来时
 * 才回退直连（代理没开的机器上回退几乎不花时间，因为连代理是立即拒绝的）。
 * 隧道已建但目标拉取失败时不回退直连——直连大概率同样不通。
 * 隧道失败会清空代理缓存，下次拉取重新识别端口（代理软件可能刚打开/刚换端口）。
 * R-04：响应体 2MB / 响应头 64KB 上限。
 */
export async function fetchText(url: string): Promise<string> {
  const proxy = await resolveProxyConfig();
  if (proxy) {
    try {
      return await fetchTextViaProxy(url, proxy, FETCH_TIMEOUT_MS);
    } catch (err) {
      if (err instanceof ProxyTunnelError) {
        invalidateProxyCache();
        console.warn(
          `[rss] 代理 ${describeProxy(proxy)} 不可用（${(err as Error).message}），回退直连`,
        );
      } else {
        throw err;
      }
    }
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
        Accept: "application/rss+xml, application/xml, text/xml, */*",
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // R-04：流式限长读，不用无上限的 res.text()
    const buf = await readBodyCapped(res, "RSS 响应体");
    return buf.toString("utf8");
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 拉取一个频道的 Top 10。失败时抛错（由调用方记入 failed，不编造数据）。
 * search 频道按 excludeTitleContains 过滤标题（如蒙古排除 inner mongolia）。
 *
 * 偶发失败会重试：Google News RSS 偶尔返回非 200 / 超时（2026-12-04 11:00
 * 定时刷新曾一次性失败 global/mn/nz/za 四个频道，2 分钟后手动刷新即全部成功）。
 * 单次失败不重试会让该频道数据过期一整小时，所以失败后隔 1.5s 再试，最多 3 次；
 * 3 次都失败才记入 failed，旧快照继续保留展示，不编造数据。
 */
export async function fetchChannelTop10(ch: ChannelDef): Promise<NewsItem[]> {
  const MAX_ATTEMPTS = 3;
  const RETRY_DELAY_MS = 1500;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const items = await fetchChannelTop10Once(ch);
      if (attempt > 1)
        console.log(`[rss] ${ch.id} 第 ${attempt} 次尝试成功`);
      return items;
    } catch (err) {
      lastErr = err;
      if (attempt < MAX_ATTEMPTS) {
        console.warn(
          `[rss] ${ch.id} 第 ${attempt} 次拉取失败（${(err as Error).message}），${RETRY_DELAY_MS}ms 后重试`,
        );
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      }
    }
  }
  throw lastErr;
}

async function fetchChannelTop10Once(ch: ChannelDef): Promise<NewsItem[]> {
  const xml = await fetchText(ch.feedUrl);
  let items = parseRss(xml, { sourceId: "google-news" });
  if (ch.excludeTitleContains) {
    const needle = ch.excludeTitleContains.toLowerCase();
    items = items.filter((it) => !it.title.toLowerCase().includes(needle));
  }
  // 按归一化链接 + 标题去重（同一篇文章换个跳转链接不算两条），取前 10，补 rank
  const seen = new Set<string>();
  const top: NewsItem[] = [];
  for (const it of items) {
    const key = `${normalizeUrl(it.url)}\n${it.title.trim().toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    top.push({ ...it, rank: top.length + 1 });
    if (top.length >= 10) break;
  }
  return top;
}
