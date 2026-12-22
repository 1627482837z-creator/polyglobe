/**
 * 直连新闻源（2026-12-10 加，站内阅读彻底改造的一部分）。
 *
 * 为什么需要它：Google News RSS 只给加密跳转 URL（CBMi）；2026-12-12
 * 起签名解析（googleNews.ts）能换回真实 URL，但未公开接口可能失效，
 * 且解析有延迟/限流。本模块从媒体官方渠道直接拿真实原文 URL，补充进
 * 对应频道带“可读”标记，与签名解析互为补充、互为兜底。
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
import { hostOf, isPublisherOnly } from "./domainAliases";
import { fetchText, parseRssItems } from "./rss";
import type { NewsItem } from "./schema";
import { classifyPublishedTime, FUTURE_TOLERANCE_MS, type ClassifiedTime } from "./publishedTime";

/** 直连源 id：旧源为固定字符串，配置化 RSS 源用配置里的 id（如 "yonhap-rss"）。 */
export type DirectSourceId = string;

export type DirectItem = NewsItem & {
  encodedContent?: string;
  /** 真实原文 URL（与 url 相同，url 不再是 Google News 跳转链接） */
  originalUrl: string;
  canonicalUrl: string;
  urlSource: DirectSourceId | "google-news";
  urlStatus: "direct" | "google-news-unresolvable" | "resolved" | "failed";
  readable: boolean;
};

export const MAX_PER_SOURCE = 5;
export const MAX_SUPPLEMENT_PER_CHANNEL = 12;

/**
 * 通用数据源体系（2026-12-11 第一阶段，老大批准分批接入）：
 * 新频道直连源只加配置、不写逐国代码。每频道 2-3 个官方 RSS，
 * 字段：id / 媒体名 / URL / 语言 / 优先级（小者先追加）。
 * 接入标准（审计 2026-12-11 实测）：官方 RSS、HTTP 200、最新条目新鲜、
 * 正文抽样可读；robots 禁止或硬付费墙源不接（如 NHK xml Disallow、
 * NYT/WSJ），计量墙信号源排序靠后并靠健康记录监控衰减。
 *
 * 第一批（健康档 16 中风险最低 8 频道，每频道推荐前 2 源）：
 * kr/pk/id/au/tr/de/pl/us。cn/global/gb 维持既有直连不变。
 * 第二批（2026-12-11，老大批准）：fr/br（Railway 出口探针复测
 * France24/franceinfo/RFI/G1/Agência Brasil/BBC Brasil 均 200 新鲜）
 * + 健康档剩余 in/th/vn/nz/es，每频道审计推荐前 2 源；
 * us/au 各补第三源（ABC News/SMH，审计备选，Guardian AU/NPR
 * 对 Railway 出口 403 时兜底）。
 * 部分健康第一批（2026-12-11，老大确认“部分健康批次照做”）：
 * kz/ru/jp/ir/sa/eg/it 共 7 频道，每频道审计推荐 2-3 源。
 * 兼容项：Youm7 阿语日期（rss.ts parseArabicFeedDate）、RIA 正文在
 * div/JSON-LD（article.ts 结构化兜底）、ANSA /native/ 广告与
 * Al-Masry 信息图按 excludeUrlContains 过滤、计量墙信号源（朝日等）
 * 排序靠后靠健康记录 articleSuccessRate 监控衰减、沙特阿语优先
 * 英文源标注补充、伊朗/俄罗斯保留 Google 发现层兜底（架构默认）。
 * NHK robots 对 xml 路径 Disallow 不接；硬付费墙/正文 403 源不接不虚标。
 * 新接单源频道保留聚合候选，聚合故障时才扩充直供条数。
 */
export type DirectRssSourceConfig = {
  id: string;
  /** 媒体名（展示与标题匹配同源判断用） */
  name: string;
  url: string;
  language: string;
  priority: number;
  /** URL 含任一子串的条目不进候选池（广告/信息图等非正文条目） */
  excludeUrlContains?: string[];
};

export const DIRECT_RSS_SOURCES: Record<string, DirectRssSourceConfig[]> = {
  mn: [
    // 2026-12-22 cloud probe: MNB 3/3 passed the unchanged body gate.
    // iKon remains publisher-link-only, not a substitute for full text.
    { id: "mnb-rss", name: "МҮОНРТ", url: "https://www.mnb.mn/rss.xml", language: "mn", priority: 1 },
    { id: "ikon-mn-rss", name: "iKon.mn", url: "https://ikon.mn/rss", language: "mn", priority: 2 },
  ],
  za: [
    { id: "sanews-rss", name: "SAnews", url: "https://www.sanews.gov.za/rss.xml", language: "en", priority: 1 },
    { id: "techcentral-rss", name: "TechCentral", url: "https://techcentral.co.za/feed/", language: "en", priority: 2 },
  ],
  ke: [
    { id: "kbc-ke-rss", name: "KBC Digital", url: "https://www.kbc.co.ke/feed/", language: "en", priority: 1 },
    { id: "nairobi-wire-rss", name: "Nairobi Wire", url: "https://nairobiwire.com/feed", language: "en", priority: 2 },
  ],
  cl: [
    { id: "uchile-rss", name: "Diario y Radio Universidad Chile", url: "https://radio.uchile.cl/feed/", language: "es", priority: 1 },
    { id: "ciper-rss", name: "CIPER Chile", url: "https://www.ciperchile.cl/feed/", language: "es", priority: 2 },
  ],
  ua: [
    { id: "ukrinform-en-rss", name: "Ukrinform", url: "https://www.ukrinform.net/rss/block-lastnews", language: "en", priority: 1 },
  ],
  ca: [
    { id: "global-news-ca-rss", name: "Global News", url: "https://globalnews.ca/feed/", language: "en", priority: 1 },
  ],
  ng: [
    { id: "premium-times-rss", name: "Premium Times Nigeria", url: "https://www.premiumtimesng.com/feed", language: "en", priority: 1 },
  ],
  ar: [
    { id: "la-nacion-rss", name: "La Nación", url: "https://www.lanacion.com.ar/arc/outboundfeeds/rss/", language: "es", priority: 1 },
  ],
  kr: [
    { id: "yonhap-rss", name: "Yonhap", url: "https://www.yna.co.kr/rss/news.xml", language: "ko", priority: 1 },
    // Hankyoreh feed 无 pubDate，发布时间以抓取时间近似，新鲜度靠条目数/正文成功率监控
    { id: "hankyoreh-rss", name: "Hankyoreh", url: "https://www.hani.co.kr/rss/", language: "ko", priority: 2 },
  ],
  pk: [
    // 2026-12-22: Express Tribune 2/2 live body responses; Dawn 3/5.
    // Retain Dawn as a mixed-success source rather than blocking the entire host.
    { id: "express-tribune-rss", name: "Express Tribune", url: "https://tribune.com.pk/feed/home", language: "en", priority: 1 },
    { id: "dawn-rss", name: "Dawn", url: "https://www.dawn.com/feeds/home", language: "en", priority: 2 },
  ],
  id: [
    { id: "antara-rss", name: "ANTARA", url: "https://www.antaranews.com/rss/terkini.xml", language: "id", priority: 1 },
    { id: "detik-rss", name: "detikNews", url: "https://news.detik.com/rss", language: "id", priority: 2 },
  ],
  au: [
    { id: "abc-au-rss", name: "ABC News", url: "https://www.abc.net.au/news/feed/45910/rss.xml", language: "en", priority: 1 },
    // Replace the historically 403-prone direct Guardian AU feed, not
    // Guardian discovery articles (the live audit found mixed success).
    // SBS official Australia feed: fresh RSS + 3/3 strict local body checks.
    { id: "sbs-au-rss", name: "SBS News", url: "https://www.sbs.com.au/news/topic/australia/feed", language: "en", priority: 2 },
    // SMH 有付费墙迹象、正文偏短，作第三源兜底
    { id: "smh-rss", name: "The Sydney Morning Herald", url: "https://www.smh.com.au/rss/feed.xml", language: "en", priority: 3 },
  ],
  tr: [
    { id: "trt-haber-rss", name: "TRT Haber", url: "https://www.trthaber.com/sondakika.rss", language: "tr", priority: 1 },
    { id: "anadolu-rss", name: "Anadolu Ajansı", url: "https://www.aa.com.tr/tr/rss/default?cat=guncel", language: "tr", priority: 2 },
  ],
  de: [
    { id: "tagesschau-rss", name: "tagesschau", url: "https://www.tagesschau.de/xml/rss2", language: "de", priority: 1 },
    // DW 为 RDF 格式，日期在 dc:date（rss.ts 已兼容）
    { id: "dw-de-rss", name: "DW Deutsch", url: "https://rss.dw.com/rdf/rss-de-all", language: "de", priority: 2 },
  ],
  pl: [
    { id: "onet-rss", name: "Onet Wiadomości", url: "https://wiadomosci.onet.pl/.feed", language: "pl", priority: 1 },
    { id: "interia-rss", name: "Interia Fakty", url: "https://fakty.interia.pl/feed", language: "pl", priority: 2 },
  ],
  us: [
    { id: "npr-rss", name: "NPR", url: "https://feeds.npr.org/1001/rss.xml", language: "en", priority: 1 },
    // Guardian US 替代 USA Today（付费墙 402 已拉黑）：2026-12-19 审计
    // RSS 33 条全带摘要、正文抽样 5/5；Guardian AU 曾对 Railway 出口 403，
    // US 版上线后须复测正文，全 403 则撤下（见替代源审计报告）
    { id: "guardian-us-rss", name: "The Guardian US", url: "https://www.theguardian.com/us-news/rss", language: "en", priority: 2 },
    { id: "pbs-rss", name: "PBS NewsHour", url: "https://www.pbs.org/newshour/feeds/rss/headlines", language: "en", priority: 3 },
    // ABC 作兜底源（NPR 对 Railway 出口 403）；直播/视频条由 liveVideoFilter 过滤
    { id: "abc-us-rss", name: "ABC News", url: "https://abcnews.go.com/abcnews/topstories", language: "en", priority: 4 },
    // Roll Call 替代 Politico（整站对 Railway 出口 403 已拉黑）：2026-12-21
    // 审计 RSS 100 条、正文抽样 5/5 无付费墙，国会垂类与 Politico 国会线对位；
    // 摘要薄、周末更新慢，上线后须以 Railway 出口复测正文（见替代源审计报告）
    { id: "rollcall-rss", name: "Roll Call", url: "https://rollcall.com/feed/", language: "en", priority: 5 },
  ],
  fr: [
    // 线上实测只有 franceinfo 正文可读；France 24/RFI 的 RSS 虽 200，
    // 正文对 Railway 出口均 403，接入会虚标可读，故只接 franceinfo
    // 单源（次轮补满机制可补足 12 条），待正文可达再加第二源
    { id: "franceinfo-rss", name: "franceinfo", url: "https://www.francetvinfo.fr/titres.rss", language: "fr", priority: 1 },
  ],
  br: [
    { id: "g1-rss", name: "G1", url: "https://g1.globo.com/rss/g1/", language: "pt", priority: 1 },
    { id: "agencia-brasil-rss", name: "Agência Brasil", url: "https://agenciabrasil.ebc.com.br/rss/ultimasnoticias/feed.xml", language: "pt", priority: 2 },
  ],
  in: [
    { id: "indian-express-rss", name: "The Indian Express", url: "https://indianexpress.com/section/india/feed/", language: "en", priority: 1 },
    { id: "the-hindu-rss", name: "The Hindu", url: "https://www.thehindu.com/news/national/feeder/default.rss", language: "en", priority: 2 },
  ],
  th: [
    { id: "matichon-rss", name: "Matichon", url: "https://www.matichon.co.th/feed", language: "th", priority: 1 },
    // Thairath is already blocked and its feed repeatedly returns 403.
    // Bangkok Post Thailand feed returned fresh RSS and 3/3 body responses
    // (2/3 passed the strict gate) in the Dec 22 cloud probe.
    { id: "bangkok-post-rss", name: "Bangkok Post", url: "https://www.bangkokpost.com/rss/data/thailand.xml", language: "en", priority: 2 },
  ],
  vn: [
    { id: "tuoi-tre-rss", name: "Tuổi Trẻ", url: "https://tuoitre.vn/rss/tin-moi-nhat.rss", language: "vi", priority: 1 },
    { id: "vtv-rss", name: "VTV", url: "https://vtv.vn/rss/home.rss", language: "vi", priority: 2 },
  ],
  nz: [
    { id: "rnz-rss", name: "RNZ", url: "https://www.rnz.co.nz/rss/national.xml", language: "en", priority: 1 },
    // NZ Herald 有付费墙标记但审计样本正文可抓，健康记录监控衰减
    { id: "nz-herald-rss", name: "NZ Herald", url: "https://www.nzherald.co.nz/arc/outboundfeeds/rss/section/nz/?outputType=xml", language: "en", priority: 2 },
  ],
  es: [
    { id: "20minutos-rss", name: "20minutos", url: "https://www.20minutos.es/rss/", language: "es", priority: 1 },
    // El País 计量付费墙风险，排序靠后，健康记录监控可读率衰减
    { id: "el-pais-rss", name: "El País", url: "https://feeds.elpais.com/mrss-s/pages/ep/site/elpais.com/portada", language: "es", priority: 2 },
  ],
  // —— 部分健康第一批（2026-12-11）——
  kz: [
    { id: "tengrinews-en-rss", name: "Tengrinews", url: "https://en.tengrinews.kz/news.rss", language: "en", priority: 1 },
    { id: "astana-times-rss", name: "The Astana Times", url: "https://astanatimes.com/feed/", language: "en", priority: 2 },
  ],
  ru: [
    // 俄罗斯源稳定性靠熔断/健康记录监控，Google 发现层保留兜底
    { id: "interfax-rss", name: "Интерфакс", url: "https://www.interfax.ru/rss.asp", language: "ru", priority: 1 },
    { id: "meduza-rss", name: "Meduza", url: "https://meduza.io/rss/all", language: "ru", priority: 2 },
    // RIA 正文在 div.article__text / JSON-LD，无 <p>，靠 Readability +
    // article.ts 结构化兜底提取；TASS 正文存根页不接
    { id: "ria-rss", name: "РИА Новости", url: "https://ria.ru/export/rss2/archive/index.xml", language: "ru", priority: 3 },
  ],
  jp: [
    { id: "mainichi-rss", name: "毎日新聞", url: "https://mainichi.jp/rss/etc/mainichi-flash.rss", language: "ja", priority: 1 },
    // NHK robots 对 xml 路径 Disallow 不接；朝日审计时正文超时，
    // 2026-12-11 复测 3 篇正文可读（计量墙信号，排序靠后、健康监控衰减）
    { id: "asahi-rss", name: "朝日新聞", url: "https://rss.asahi.com/rss/asahi/newsheadlines.rdf", language: "ja", priority: 2 },
  ],
  ir: [
    // 线上实测（2026-12-11）：Tehran Times/Mehr/IRNA/Fars 对 Railway
    // 出口全部超时（制裁/地理封锁），Press TV 证书过期、Iran
    // International 正文 JS 渲染不可读。故以 BBC 波斯语（伦敦出口、
    // 正文实测可读）为主源并明示语言，伊朗本土源降为兜底保留，
    // 可达性恢复后自动补充；Google 发现层兜底不变。live 直播条过滤。
    { id: "bbc-persian-rss", name: "BBC فارسی（波斯语）", url: "https://feeds.bbci.co.uk/persian/rss.xml", language: "fa", priority: 1, excludeUrlContains: ["/persian/live/"] },
    { id: "tehran-times-rss", name: "Tehran Times", url: "https://www.tehrantimes.com/rss", language: "en", priority: 2 },
    { id: "mehr-en-rss", name: "Mehr News", url: "https://en.mehrnews.com/rss", language: "en", priority: 3 },
  ],
  sa: [
    // 阿语优先：Asharq 为泛阿拉伯媒体（本土阿语源 Al Arabiya/Sabq 反爬、
    // SPA 无官方 RSS）；Arab News 为英文补充，名称明示，不冒充阿语源
    { id: "asharq-rss", name: "الشرق الأوسط", url: "https://aawsat.com/feed", language: "ar", priority: 1 },
    { id: "arab-news-rss", name: "Arab News（英文补充）", url: "https://www.arabnews.com/rss.xml", language: "en", priority: 2 },
  ],
  eg: [
    // Youm7 pubDate 为阿拉伯语字符串，rss.ts parseArabicFeedDate 解析
    { id: "youm7-rss", name: "اليوم السابع", url: "https://www.youm7.com/rss/SectionRss?SectionID=65", language: "ar", priority: 1 },
    // 信息图条目正文 403，过滤后只留 details 正文条目
    { id: "almasryalyoum-rss", name: "المصري اليوم", url: "https://www.almasryalyoum.com/rss/rssfeeds", language: "ar", priority: 2, excludeUrlContains: ["/news/infographics/"] },
  ],
  // P0.1（2026-12-14 实测）：El Financiero/SinEmbargo 官方 RSS 200 且
  // 正文抽样可读；La Jornada 官方 edicion RSS 200 但只有摘要（原文 403），
  // 摘要严格 summary-only 不冒充全文，排序最后。robots 通用规则均未禁止。
  mx: [
    { id: "el-financiero-rss", name: "El Financiero", url: "https://www.elfinanciero.com.mx/arc/outboundfeeds/rss/?outputType=xml", language: "es", priority: 1 },
    { id: "sinembargo-rss", name: "SinEmbargo", url: "https://www.sinembargo.mx/feed", language: "es", priority: 2 },
    { id: "la-jornada-rss", name: "La Jornada", url: "https://www.jornada.com.mx/rss/edicion.xml", language: "es", priority: 3 },
  ],
  it: [
    { id: "rainews-rss", name: "RaiNews", url: "https://www.rainews.it/rss/tutti", language: "it", priority: 1 },
    { id: "repubblica-rss", name: "la Repubblica", url: "https://www.repubblica.it/rss/homepage/rss2.0.xml", language: "it", priority: 2 },
    // ANSA feed 混 native 广告文，过滤 /native/；新鲜度滞后靠分档降权
    { id: "ansa-rss", name: "ANSA", url: "https://www.ansa.it/sito/ansait_rss.xml", language: "it", priority: 3, excludeUrlContains: ["/native/"] },
  ],
};

export function hasDirectRssConfig(channelId: string): boolean {
  return (DIRECT_RSS_SOURCES[channelId]?.length ?? 0) > 0;
}

/** 配置校验（纯函数，供测试与启动自检）：返回问题列表，空 = 通过。 */
export function validateDirectRssConfig(
  config: Record<string, DirectRssSourceConfig[]> = DIRECT_RSS_SOURCES,
): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const [channelId, sources] of Object.entries(config)) {
    // us 例外 5 源：NPR 对 Railway 出口 403 只作摘要补充，Guardian US
    // 2026-12-19 审计后加入替代 USA Today，Roll Call 2026-12-21 审计后
    // 加入替代 Politico（均 Ethan 批准），其余频道仍 1-3 源
    const maxSources = channelId === "us" ? 5 : 3;
    if (sources.length < 1 || sources.length > maxSources)
      problems.push(`${channelId}: 每频道应配置 1-${maxSources} 个源，实际 ${sources.length}`);
    const priorities = new Set<number>();
    for (const src of sources) {
      if (!src.id || ids.has(src.id)) problems.push(`${channelId}: 源 id 缺失或重复 ${src.id}`);
      ids.add(src.id);
      if (!src.name.trim()) problems.push(`${channelId}/${src.id}: 媒体名为空`);
      if (!src.language.trim()) problems.push(`${channelId}/${src.id}: 语言为空`);
      try {
        const u = new URL(src.url);
        if (u.protocol !== "https:") problems.push(`${channelId}/${src.id}: URL 须为 https`);
      } catch {
        problems.push(`${channelId}/${src.id}: URL 无效 ${src.url}`);
      }
      if (priorities.has(src.priority))
        problems.push(`${channelId}: 优先级重复 ${src.priority}`);
      priorities.add(src.priority);
      for (const pat of src.excludeUrlContains ?? [])
        if (!pat.trim())
          problems.push(`${channelId}/${src.id}: excludeUrlContains 含空串`);
    }
  }
  return problems;
}

/** 新鲜度分档：验收目标最新条目 <6h；>48h 降权（排到新鲜源之后）；>7 天停用本轮。 */
export type FreshnessTier = "fresh" | "aging" | "stale" | "dead";
export const FRESH_MS = 6 * 3600_000;
export const STALE_MS = 48 * 3600_000;
export const DEAD_MS = 7 * 24 * 3600_000;
/** 单条候选年龄上限：超过 72 小时的条目不进候选池，避免旧闻被追加成头条。 */
export const MAX_ITEM_AGE_MS = 72 * 3600_000;

export function classifyFreshness(latestMs: number, nowMs: number): FreshnessTier {
  const age = nowMs - latestMs;
  // 阶段1.2：负年龄（未来时间）不得判 fresh
  if (Number.isFinite(latestMs) && age < -FUTURE_TOLERANCE_MS) return "stale";
  if (!Number.isFinite(latestMs) || age > DEAD_MS) return "dead";
  if (age > STALE_MS) return "stale";
  if (age > FRESH_MS) return "aging";
  return "fresh";
}

/**
 * 源健康记录（内存版，进程重启清零；/api/source-health 可读）。
 * 每源记录最近一次拉取的 HTTP 状态、条目数、最新条目时间、新鲜度分档、
 * 连续失败与熔断状态，以及站内阅读正文抓取的成功率（按媒体名累计）。
 */
export type SourceHealth = {
  channelId: string;
  sourceLabel: string;
  sourceName: string;
  url: string | null;
  language: string | null;
  lastCheckedAt: string | null;
  lastHttpStatus: number | null;
  itemCount: number;
  latestPublishedAt: string | null;
  freshness: FreshnessTier | null;
  consecutiveFailures: number;
  lastError: string | null;
  circuitOpenUntil: string | null;
  articleAttempts: number;
  articleSuccesses: number;
  articleSuccessRate: number | null;
};

const healthByLabel = new Map<string, SourceHealth>();

function healthEntry(
  channelId: string,
  label: string,
  name: string,
  url: string | null,
  language: string | null,
): SourceHealth {
  let h = healthByLabel.get(label);
  if (!h) {
    h = {
      channelId, sourceLabel: label, sourceName: name, url, language,
      lastCheckedAt: null, lastHttpStatus: null, itemCount: 0,
      latestPublishedAt: null, freshness: null, consecutiveFailures: 0,
      lastError: null, circuitOpenUntil: null,
      articleAttempts: 0, articleSuccesses: 0, articleSuccessRate: null,
    };
    healthByLabel.set(label, h);
  }
  return h;
}

export function getSourceHealth(): SourceHealth[] {
  return [...healthByLabel.values()].sort(
    (a, b) => a.channelId.localeCompare(b.channelId) || a.sourceLabel.localeCompare(b.sourceLabel),
  );
}

/** 站内阅读正文抓取结果回填（index.ts /api/article 调用，按媒体名匹配）。 */
export function recordArticleOutcome(sourceName: string | undefined, ok: boolean): void {
  if (!sourceName) return;
  for (const h of healthByLabel.values()) {
    if (h.sourceName === sourceName) {
      h.articleAttempts++;
      if (ok) h.articleSuccesses++;
      h.articleSuccessRate = h.articleAttempts
        ? Math.round((h.articleSuccesses / h.articleAttempts) * 1000) / 1000
        : null;
    }
  }
}

/** 测试用：清空健康记录与熔断状态。 */
export function resetSourceHealthForTest(): void {
  healthByLabel.clear();
  circuitByLabel.clear();
}

/** 熔断：连续失败 3 次后停用 2 小时；单次失败指数退避（1/2/4…分钟，上限 30 分钟）。
 * 退避/熔断期间该源本轮跳过，频道靠其余直连源 + Google 发现层兜底。 */
export const CIRCUIT_FAILURE_THRESHOLD = 3;
export const CIRCUIT_OPEN_MS = 2 * 3600_000;
const circuitByLabel = new Map<string, { failures: number; nextRetryAt: number; openUntil: number }>();

export function circuitState(label: string, nowMs: number): "closed" | "backoff" | "open" {
  const c = circuitByLabel.get(label);
  if (!c) return "closed";
  if (nowMs < c.openUntil) return "open";
  if (nowMs < c.nextRetryAt) return "backoff";
  return "closed";
}

function recordCircuitFailure(label: string, nowMs: number): void {
  const c = circuitByLabel.get(label) ?? { failures: 0, nextRetryAt: 0, openUntil: 0 };
  c.failures++;
  const backoff = Math.min(30 * 60_000, 60_000 * 2 ** (c.failures - 1));
  c.nextRetryAt = nowMs + backoff;
  if (c.failures >= CIRCUIT_FAILURE_THRESHOLD) c.openUntil = nowMs + CIRCUIT_OPEN_MS;
  circuitByLabel.set(label, c);
}

function recordCircuitSuccess(label: string): void {
  circuitByLabel.delete(label);
}

/** 直连源全局并发上限：34 频道刷新时不把源站打爆（与频道级并发 6 叠加后仍封顶）。 */
export const MAX_DIRECT_CONCURRENCY = 4;
let directInFlight = 0;
const directWaiters: (() => void)[] = [];
async function withDirectSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (directInFlight >= MAX_DIRECT_CONCURRENCY) {
    await new Promise<void>((resolve) => directWaiters.push(resolve));
  }
  directInFlight++;
  try {
    return await fn();
  } finally {
    directInFlight--;
    directWaiters.shift()?.();
  }
}

/** 单源超时：fetchText 自身 20 秒，这里 12 秒先行放弃本轮（底层请求自然结束，不重试）。 */
export const DIRECT_SOURCE_TIMEOUT_MS = 12_000;
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`直连源 ${label} 超时（${ms}ms）`)), ms),
    ),
  ]);
}

function cleanTitle(t: string): string {
  return decodeEntities(t).replace(/\s+/g, " ").trim();
}

function toDirectItem(
  title: string,
  url: string,
  source: string,
  time: ClassifiedTime,
  urlSource: DirectSourceId,
  summary?: { summary: string; summaryKind: "rss-description" | "rss-content" },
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
    ...time,
    originalUrl: abs,
    canonicalUrl: abs,
    // 阶段1.5：直连条目补真实文章域名（此前缺失致域名核对不可核 295 条量级）
    sourceDomain: u.hostname.toLowerCase().replace(/^www\./, ""),
    urlSource,
    urlStatus: "direct",
    readable: true,
    id: abs,
    readerStatus: "readable",
    articleReadable: true,
    // P0.1：RSS 摘要随直连条目透传落 feed_bodies，全文失败时诚实降级
    // summary-only；摘要存在不阻止后续全文抓取（fetchArticle 先抓全文）。
    ...(summary ? { summary: summary.summary, summaryKind: summary.summaryKind } : {}),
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
    const parsed = it.focus_date
      ? Date.parse(it.focus_date.replace(" ", "T") + "+08:00")
      : NaN;
    const time = classifyPublishedTime({
      sourceId: "cctv-jsonp", raw: it.focus_date ?? null, parsedMs: parsed,
    });
    const d = toDirectItem(it.title, it.url, "央视网", time, "cctv-jsonp");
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
    // 阶段1.2：URL 日期段只有日期，标 date-only 只展示日期；无日期段标 unknown
    const time = dm
      ? classifyPublishedTime({
          sourceId: urlSource,
          raw: `${2000 + Number(dm[1])}-${dm[2]}-${dm[3]}`,
          parsedMs: Date.UTC(2000 + Number(dm[1]), Number(dm[2]) - 1, Number(dm[3])),
          dateOnly: true,
        })
      : classifyPublishedTime({ sourceId: urlSource, raw: null });
    const d = toDirectItem(titleRaw, abs, source, time, urlSource);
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
  excludeUrlContains: string[] = [],
): Promise<DirectItem[]> {
  const xml = await fetchText(feedUrl);
  const linkOnly = isPublisherOnly(feedUrl);
  const items = parseRssItems(xml, { sourceId: urlSource, captureContent: !linkOnly });
  const out: DirectItem[] = [];
  for (const it of items) {
    // 广告/信息图等非正文条目（ANSA /native/、Al-Masry infographics）
    // 不进候选池，避免虚标可读
    if (excludeUrlContains.some((pat) => it.url.includes(pat))) continue;
    const d = toDirectItem(it.title, it.url, source, {
      publishedAt: it.publishedAt, publishedAtKind: it.publishedAtKind ?? "unknown",
      publishedAtRaw: it.publishedAtRaw ?? null,
      publishedAtParsed: it.publishedAtParsed ?? null,
      publishedAtPrecision: it.publishedAtPrecision ?? "unknown",
      publishedAtDowngradeReason: it.publishedAtDowngradeReason ?? null,
      publishedAtEvidenceSource: it.publishedAtEvidenceSource ?? urlSource,
    }, urlSource, !linkOnly && it.summary ? { summary: it.summary, summaryKind: it.summaryKind ?? "rss-description" } : undefined);
    if (d) {
      if (!linkOnly && it.encodedContent && hostOf(it.url) === hostOf(feedUrl)) d.encodedContent = it.encodedContent;
      out.push(d);
    }
    if (out.length >= limit) break;
  }
  return out;
}

export type SupplementSpec = {
  run: (limit: number) => Promise<DirectItem[]>;
  label: string;
  /** 媒体名（健康记录与正文成功率回填用）；旧源缺省用 label */
  name?: string;
  url?: string;
  language?: string;
  priority?: number;
};

/** 配置化 RSS 源 → 补充源规格（新频道只加 DIRECT_RSS_SOURCES 配置）。 */
function configSpecs(channelId: string): SupplementSpec[] {
  return [...(DIRECT_RSS_SOURCES[channelId] ?? [])]
    .sort((a, b) => a.priority - b.priority)
    .map((cfg) => ({
      label: cfg.id,
      name: cfg.name,
      url: cfg.url,
      language: cfg.language,
      priority: cfg.priority,
      run: (limit: number) =>
        fetchRssSource(cfg.url, cfg.name, cfg.id, limit, cfg.excludeUrlContains ?? []),
    }));
}

function specsForChannel(channelId: string): SupplementSpec[] {
  const legacy = (SUPPLEMENTS[channelId] ?? []).map((spec, i) => ({
    ...spec,
    priority: spec.priority ?? i + 1,
  }));
  return [...legacy, ...configSpecs(channelId)];
}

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
  staleFeed?: boolean;
  /** Refresh-only. Never spread into a NewsItem or channel snapshot. */
  encodedContent?: string;
  /** 候选来自哪个补充源（追加时按源封顶用，与旧行为一致） */
  sourceLabel: string;
};

// Publisher directories: https://www.scmp.com/rss and https://news.sky.com/info/rss.
// These feeds only supplement existing stories, never add or reorder headlines.
const READER_FEEDS = [
  // Only publisher-supplied text, matched back to the exact article URL.
  // A section feed is shared across all channels and individual reader clicks.
  ...[
    ["NYRegion", "nyregion/"], ["Politics", "us/politics/"], ["US", "us/(?!politics/)"],
    ["World", "world/"], ["Business", "business/"], ["Technology", "technology/"],
  ].map(([section, path]) => ({
    label: "nyt-" + section.toLowerCase() + "-rss", source: "The New York Times",
    url: "https://rss.nytimes.com/services/xml/rss/nyt/" + section + ".xml",
    article: new RegExp("^https://(?:www\\.)?nytimes\\.com/\\d{4}/\\d{2}/\\d{2}/" + path, "i"),
  })),
  ...["us-news", "world", "uk-news", "media", "technology", "business", "music"].map(section => ({
    label: "guardian-" + section + "-rss", source: "The Guardian",
    url: "https://www.theguardian.com/" + section + "/rss",
    article: new RegExp("^https://(?:www\\.)?theguardian\\.com/" + section + "/\\d{4}/", "i"),
  })),
  { label: "scmp-diplomacy-rss", source: "South China Morning Post", url: "https://www.scmp.com/rss/318199/feed",
    article: /^https:\/\/(?:www\.)?scmp\.com\/news\/china\/diplomacy\/article\/\d+\//i },
  { label: "sky-uk-rss", source: "Sky News", url: "https://feeds.skynews.com/feeds/rss/uk.xml",
    article: /^https:\/\/news\.sky\.com\/story\//i },
];
const readerFeedCache = new Map<string, { expires: number; request: Promise<DirectCandidate[]> }>();
export async function supplementalFeed(items: NewsItem[], deadline: number): Promise<DirectCandidate[]> {
  const now = Date.now();
  if (deadline - now < 4000) return [];
  const needed = READER_FEEDS.filter(f => items.some(it => !it.summary && it.source === f.source
    && f.article.test(it.canonicalUrl || it.originalUrl || it.url)));
  const groups = await Promise.all(needed.map(({ label, source, url, article }) => {
    const cached = readerFeedCache.get(label);
    if (cached && now < cached.expires) return cached.request;
    const pull = withDirectSlot(async () => Date.now() >= now + 4000 ? [] : fetchRssSource(url, source, label, 50));
    const request = withTimeout(pull, 4000, label)
      .then(rows => rows.filter(row => article.test(row.url))
        .map(({ encodedContent, ...item }) => ({ item, encodedContent, sourceLabel: label })))
      .catch(err => {
        console.warn("[rss] 补充源暂不可用", label, (err as Error).message);
        return [];
      });
    readerFeedCache.set(label, { expires: now + 15 * 60_000, request });
    return request;
  }));
  return groups.flat();
}

/**
 * 各源拉取的公共实现：单源失败/超时/熔断只跳过该源，频道靠其余直连源
 * 与 Google 发现层兜底，绝不拖垮频道刷新。拉取结果写入源健康记录；
 * 新鲜度过滤：单条 >72h 丢弃，源最新条目 >48h 降权（排后），>7 天停用本轮。
 * 导出供单元测试注入规格验证降级/熔断/新鲜度。
 */
export async function fetchCandidatesFromSpecs(
  channelId: string,
  specs: SupplementSpec[],
  perSourceLimit: number,
  nowMs: number = Date.now(),
): Promise<DirectCandidate[]> {
  const settled = await Promise.allSettled(
    specs.map(async (spec) => {
      const health = healthEntry(
        channelId, spec.label, spec.name ?? spec.label,
        spec.url ?? null, spec.language ?? null,
      );
      if (circuitState(spec.label, nowMs) !== "closed") {
        health.lastCheckedAt = new Date(nowMs).toISOString();
        health.lastError = `熔断/退避中（${circuitState(spec.label, nowMs)}），本轮跳过`;
        return { spec, items: [] as DirectItem[], tier: "dead" as FreshnessTier };
      }
      try {
        const items = await withDirectSlot(() =>
          withTimeout(spec.run(perSourceLimit), DIRECT_SOURCE_TIMEOUT_MS, spec.label),
        );
        // 阶段1.2：新鲜度只认有证据且非未来的时间；unknown/date-only 不冒充 fresh，
        // 无证据时间时 aging（可用但不虚标新鲜），一条未来时间不掩盖整源陈旧
        const latestMs = items.reduce((m, it) => {
          if (it.publishedAtKind && it.publishedAtKind !== "exact" && it.publishedAtKind !== "seen") return m;
          const t = Date.parse(it.publishedAtParsed ?? it.publishedAt ?? "");
          return Number.isFinite(t) && t <= nowMs + FUTURE_TOLERANCE_MS
            ? Math.max(m, t) : m;
        }, 0);
        const tier = !items.length ? "dead"
          : latestMs ? classifyFreshness(latestMs, nowMs) : "aging";
        health.lastCheckedAt = new Date(nowMs).toISOString();
        health.lastHttpStatus = 200;
        health.itemCount = items.length;
        health.latestPublishedAt = latestMs ? new Date(latestMs).toISOString() : null;
        health.freshness = tier;
        health.consecutiveFailures = 0;
        health.lastError = null;
        health.circuitOpenUntil = null;
        recordCircuitSuccess(spec.label);
        // 停用：最新条目超过 7 天（僵尸 feed）本轮一条不用；单条过旧同样丢弃
        const usable = tier === "dead"
          ? []
          : items.filter((it) => {
              const t = Date.parse(it.publishedAtParsed ?? it.publishedAt ?? "");
              // unknown 无时间证据不因年龄被误删；有解析时间的按原 72h 上限
              return !Number.isFinite(t) || nowMs - t <= MAX_ITEM_AGE_MS;
            });
        return { spec, items: usable, tier };
      } catch (err) {
        const msg = (err as Error).message;
        recordCircuitFailure(spec.label, nowMs);
        const c = circuitByLabel.get(spec.label);
        health.lastCheckedAt = new Date(nowMs).toISOString();
        const httpMatch = msg.match(/HTTP (\d{3})/);
        health.lastHttpStatus = httpMatch ? Number(httpMatch[1]) : null;
        health.itemCount = 0;
        health.consecutiveFailures = c?.failures ?? 1;
        health.lastError = msg;
        health.circuitOpenUntil =
          c && c.openUntil > nowMs ? new Date(c.openUntil).toISOString() : null;
        throw err;
      }
    }),
  );
  const groups: { spec: SupplementSpec; items: DirectItem[]; tier: FreshnessTier }[] = [];
  settled.forEach((r, i) => {
    if (r.status === "fulfilled") groups.push(r.value);
    else
      console.warn(
        `[direct] ${channelId} 补充源 ${specs[i].label} 失败：${(r.reason as Error).message}`,
      );
  });
  // 降权：stale 源排到 fresh/aging 之后；同档按配置优先级
  const tierRank = (t: FreshnessTier) => (t === "stale" ? 1 : 0);
  groups.sort(
    (a, b) =>
      tierRank(a.tier) - tierRank(b.tier) ||
      (a.spec.priority ?? 99) - (b.spec.priority ?? 99),
  );
  const out: DirectCandidate[] = [];
  for (const g of groups) {
    for (const { encodedContent, ...item } of g.items) {
      out.push({ item, sourceLabel: g.spec.label, ...(g.tier==="stale" ? {staleFeed:true} : {}),
        ...(encodedContent ? { encodedContent } : {}) });
    }
  }
  const seen = new Set<string>();
  return out.filter((c) => {
    const k = c.item.url.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

async function fetchDirectRaw(
  channelId: string,
  perSourceLimit: number,
): Promise<DirectCandidate[]> {
  const specs = specsForChannel(channelId);
  if (specs.length === 0) return [];
  return fetchCandidatesFromSpecs(channelId, specs, perSourceLimit);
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

/**
 * 待复测源探针：只对固定白名单官方 RSS 做只读拉取统计，不并入任何
 * 频道、不抓正文，经 /api/source-health?probe=pending 在 Railway 出口
 * 复测。fr/br 六源已于 2026-12-11 复测通过并接入配置，白名单清空；
 * 后续待复测源（如 za 的 SABC）按需加回。结果缓存 10 分钟。
 */
export const PENDING_PROBE_SOURCES: { channelId: string; name: string; url: string }[] = [];

export type ProbeResult = {
  channelId: string;
  name: string;
  url: string;
  ok: boolean;
  httpStatus: number | null;
  itemCount: number;
  latestPublishedAt: string | null;
  freshness: FreshnessTier | null;
  error: string | null;
};

let probeCache: { at: number; results: ProbeResult[] } | null = null;

export async function probePendingSources(nowMs: number = Date.now()): Promise<ProbeResult[]> {
  if (probeCache && nowMs - probeCache.at < 10 * 60_000) return probeCache.results;
  const results = await Promise.all(
    PENDING_PROBE_SOURCES.map(async (src): Promise<ProbeResult> => {
      try {
        const xml = await withDirectSlot(() =>
          withTimeout(fetchText(src.url), DIRECT_SOURCE_TIMEOUT_MS, src.name),
        );
        const items = parseRssItems(xml, { sourceId: src.name, fetchedAtMs: nowMs });
        const latestMs = items.reduce(
          (m, it) => Math.max(m, Date.parse(it.publishedAt ?? "") || 0), 0,
        );
        return {
          ...src, ok: items.length > 0, httpStatus: 200,
          itemCount: items.length,
          latestPublishedAt: latestMs ? new Date(latestMs).toISOString() : null,
          freshness: items.length ? classifyFreshness(latestMs, nowMs) : null,
          error: items.length ? null : "RSS 可达但 0 条",
        };
      } catch (err) {
        const msg = (err as Error).message;
        const httpMatch = msg.match(/HTTP (\d{3})/);
        return {
          ...src, ok: false,
          httpStatus: httpMatch ? Number(httpMatch[1]) : null,
          itemCount: 0, latestPublishedAt: null, freshness: null, error: msg,
        };
      }
    }),
  );
  probeCache = { at: nowMs, results };
  return results;
}
