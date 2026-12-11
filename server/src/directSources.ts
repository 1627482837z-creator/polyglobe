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

/** 直连源 id：旧源为固定字符串，配置化 RSS 源用配置里的 id（如 "yonhap-rss"）。 */
export type DirectSourceId = string;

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
 * 部分健康第二批（2026-12-11，老大确认继续）：ua/ng/ke/ca/mx/ar/cl
 * 共 7 频道，每频道审计推荐 2-3 源。兼容项：SinEmbargo 西语日期
 * （rss.ts parseSpanishFeedDate）、Clarín 占星条目按 excludeUrlContains
 * 过滤、计量墙信号源（Globe and Mail/La Nación/Clarín/La Tercera）
 * 排序靠后靠健康记录 articleSuccessRate 监控衰减、
 * Kyiv Independent 英文/BBC Mundo 国际补充名称明示、乌克兰战时
 * 保留 Google 发现层兜底（架构默认）。正文 403 源（Channels TV/
 * Nation/Capital，及线上实测正文对 Railway 出口 403 的
 * Українська правда/The Standard）不接不虚标，ke 因此为 KBC 单源。
 * 未接：严重不足 mn（先定语言）/za（待复测 SABC）；th/fr/ir 遗留不扩大。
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
  /** 正文页对生产出口不可达、但 feed 带 content:encoded 全文：启用 feed 正文兜底，
   * 无合格全文条目 readable 降为 false，不虚标（th Matichon） */
  feedBodyFallback?: boolean;
};

export const DIRECT_RSS_SOURCES: Record<string, DirectRssSourceConfig[]> = {
  kr: [
    { id: "yonhap-rss", name: "Yonhap", url: "https://www.yna.co.kr/rss/news.xml", language: "ko", priority: 1 },
    // Hankyoreh feed 无 pubDate，发布时间以抓取时间近似，新鲜度靠条目数/正文成功率监控
    { id: "hankyoreh-rss", name: "Hankyoreh", url: "https://www.hani.co.kr/rss/", language: "ko", priority: 2 },
  ],
  pk: [
    { id: "dawn-rss", name: "Dawn", url: "https://www.dawn.com/feeds/home", language: "en", priority: 1 },
    { id: "express-tribune-rss", name: "Express Tribune", url: "https://tribune.com.pk/feed/home", language: "en", priority: 2 },
  ],
  id: [
    { id: "antara-rss", name: "ANTARA", url: "https://www.antaranews.com/rss/terkini.xml", language: "id", priority: 1 },
    { id: "detik-rss", name: "detikNews", url: "https://news.detik.com/rss", language: "id", priority: 2 },
  ],
  au: [
    { id: "abc-au-rss", name: "ABC News", url: "https://www.abc.net.au/news/feed/45910/rss.xml", language: "en", priority: 1 },
    { id: "guardian-au-rss", name: "The Guardian Australia", url: "https://www.theguardian.com/australia-news/rss", language: "en", priority: 2 },
    // SMH 有付费墙迹象、正文偏短，作第三源兜底（Guardian AU 对 Railway 出口 403）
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
    { id: "pbs-rss", name: "PBS NewsHour", url: "https://www.pbs.org/newshour/feeds/rss/headlines", language: "en", priority: 2 },
    // ABC 作第三源兜底（NPR 对 Railway 出口 403）；直播条由正文抽取自然过滤
    { id: "abc-us-rss", name: "ABC News", url: "https://abcnews.go.com/abcnews/topstories", language: "en", priority: 3 },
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
    // 正文页对 Railway 出口 403，feed 带 content:encoded 全文，启用兜底
    { id: "matichon-rss", name: "Matichon", url: "https://www.matichon.co.th/feed", language: "th", priority: 1, feedBodyFallback: true },
    { id: "thairath-rss", name: "Thairath", url: "https://www.thairath.co.th/rss/news", language: "th", priority: 2 },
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
  it: [
    { id: "rainews-rss", name: "RaiNews", url: "https://www.rainews.it/rss/tutti", language: "it", priority: 1 },
    { id: "repubblica-rss", name: "la Repubblica", url: "https://www.repubblica.it/rss/homepage/rss2.0.xml", language: "it", priority: 2 },
    // ANSA feed 混 native 广告文，过滤 /native/；新鲜度滞后靠分档降权
    { id: "ansa-rss", name: "ANSA", url: "https://www.ansa.it/sito/ansait_rss.xml", language: "it", priority: 3, excludeUrlContains: ["/native/"] },
  ],
  // —— 部分健康第二批（2026-12-11）——
  ua: [
    // 战时源更新分钟级；公共广播 Suspilne 反爬 403 不接，
    // Google 发现层保留兜底应对战时断连。Українська правда 的 RSS
    // 虽 200，正文对 Railway 出口系统性 403（2026-12-11 线上实测
    // 7 篇全 blocked），接入会虚标可读，故不接
    { id: "ukrinform-rss", name: "Укрінформ", url: "https://www.ukrinform.ua/rss/block-lastnews", language: "uk", priority: 1 },
    // 英文补充，名称明示，不冒充乌语源
    { id: "kyiv-independent-rss", name: "Kyiv Independent（英文补充）", url: "https://kyivindependent.com/news-archive/rss", language: "en", priority: 2 },
  ],
  ng: [
    { id: "premium-times-rss", name: "Premium Times", url: "https://www.premiumtimesng.com/feed", language: "en", priority: 1 },
    { id: "punch-rss", name: "Punch", url: "https://punchng.com/feed/", language: "en", priority: 2 },
    // Channels TV RSS 有效但正文 403，不接不虚标
  ],
  ke: [
    // 单源：The Standard RSS 虽 200，正文对 Railway 出口系统性 403
    // （2026-12-11 线上实测 5 篇全 blocked），Nation/Capital 正文
    // 同样 403，均不接不虚标；KBC 单源靠次轮补满机制补足条目，
    // 待正文可达的第二源出现再加
    { id: "kbc-rss", name: "KBC", url: "https://www.kbc.co.ke/feed/", language: "en", priority: 1 },
    // 2026-12-11 新发现：Citizen Digital 官方 feed，正文抽样可读
    { id: "citizen-digital-rss", name: "Citizen Digital", url: "https://citizen.digital/feed.xml", language: "en", priority: 2 },
  ],
  // —— 遗留处理（2026-12-11，老大批准；蒙古用英语）——
  mn: [
    // 英语供给硬上限：News.mn 英文约1条/天、滞后约20h，72h新鲜度过滤后
    // 仅约2条可读，达不到70%如实呈现，Google英语兜底明示不可读。
    // iKon 蒙古语不接（老大决定蒙古用英语）。
    { id: "news-mn-en-rss", name: "News.mn（英文，更新较慢）", url: "https://news.mn/en/feed/", language: "en", priority: 1 },
    // Montsame 英文通讯社本地出口403，条件候选：Railway通则补充，
    // 不通则熔断跳过不虚标，部署后按正文实测决定去留
    { id: "montsame-en-rss", name: "Montsame（英文）", url: "https://montsame.mn/en/rss", language: "en", priority: 2 },
  ],
  za: [
    { id: "citizen-za-rss", name: "The Citizen", url: "https://www.citizen.co.za/news/south-africa/feed/", language: "en", priority: 1 },
    // 政府通讯社，滞后约14h，新鲜度分档降权，署名使用
    { id: "sanews-rss", name: "SAnews", url: "https://www.sanews.gov.za/rss.xml", language: "en", priority: 2 },
    // SABC 证书链问题，条件候选：Railway通则补充，不通熔断跳过，
    // 不用不安全绕过，部署后按正文实测决定去留
    { id: "sabc-rss", name: "SABC News", url: "https://www.sabcnews.com/sabcnews/feed/", language: "en", priority: 3 },
  ],
  ca: [
    { id: "cbc-rss", name: "CBC", url: "https://www.cbc.ca/webfeed/rss/rss-topstories", language: "en", priority: 1 },
    { id: "global-news-rss", name: "Global News", url: "https://globalnews.ca/feed/", language: "en", priority: 2 },
    // 计量付费墙信号，排序靠后，健康记录监控衰减
    { id: "globe-and-mail-rss", name: "The Globe and Mail", url: "https://www.theglobeandmail.com/arc/outboundfeeds/rss/category/canada/?outputType=xml", language: "en", priority: 3 },
  ],
  mx: [
    { id: "el-financiero-rss", name: "El Financiero", url: "https://www.elfinanciero.com.mx/rss/", language: "es", priority: 1 },
    // pubDate 为西语格式（Jue, 10 Dic 2026…），rss.ts parseSpanishFeedDate 解析
    { id: "sinembargo-rss", name: "SinEmbargo", url: "https://www.sinembargo.mx/feed", language: "es", priority: 2 },
    // 国际补充（非墨西哥本地源），名称明示
    { id: "bbc-mundo-rss", name: "BBC News Mundo（国际补充）", url: "https://feeds.bbci.co.uk/mundo/rss.xml", language: "es", priority: 3 },
  ],
  ar: [
    { id: "infobae-rss", name: "Infobae", url: "https://www.infobae.com/arc/outboundfeeds/rss/?outputType=xml", language: "es", priority: 1 },
    // 计量付费墙信号，排序靠后，健康记录监控衰减
    { id: "la-nacion-rss", name: "La Nación", url: "https://www.lanacion.com.ar/arc/outboundfeeds/rss/?outputType=xml", language: "es", priority: 2 },
    // 计量墙信号 + feed 混占星条目，过滤 /astrologia/
    { id: "clarin-rss", name: "Clarín", url: "https://www.clarin.com/rss/lo-ultimo/", language: "es", priority: 3, excludeUrlContains: ["/astrologia/"] },
  ],
  cl: [
    { id: "biobiochile-rss", name: "BioBioChile", url: "https://www.biobiochile.cl/static/feed-rss", language: "es", priority: 1 },
    // 计量付费墙信号，排序靠后，健康记录监控衰减
    { id: "la-tercera-rss", name: "La Tercera", url: "https://www.latercera.com/arc/outboundfeeds/rss/?outputType=xml", language: "es", priority: 2 },
    // 调查媒体更新较慢，新鲜度分档自动降权
    { id: "ciper-rss", name: "CIPER Chile", url: "https://www.ciperchile.cl/feed/", language: "es", priority: 3 },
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
    if (sources.length < 1 || sources.length > 3)
      problems.push(`${channelId}: 每频道应配置 1-3 个源，实际 ${sources.length}`);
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
  publishedAt: string,
  urlSource: DirectSourceId,
  feed?: { html?: string; descriptionLength?: number; fallback?: boolean },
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
    ...(feed?.fallback ? { feedBodyFallback: true } : {}),
    ...(feed?.html ? { feedBodyHtml: feed.html } : {}),
    ...(feed?.descriptionLength ? { feedDescriptionLength: feed.descriptionLength } : {}),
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
  excludeUrlContains: string[] = [],
  feedBodyFallback = false,
): Promise<DirectItem[]> {
  const xml = await fetchText(feedUrl);
  const items = parseRssItems(xml, { includeBody: feedBodyFallback });
  const out: DirectItem[] = [];
  for (const it of items) {
    // 广告/信息图等非正文条目（ANSA /native/、Al-Masry infographics）
    // 不进候选池，避免虚标可读
    if (excludeUrlContains.some((pat) => it.url.includes(pat))) continue;
    const d = toDirectItem(it.title, it.url, source, it.publishedAt, urlSource,
      feedBodyFallback ? { html: it.feedBodyHtml, descriptionLength: it.feedDescriptionLength, fallback: true } : undefined);
    if (d) out.push(d);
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
        fetchRssSource(cfg.url, cfg.name, cfg.id, limit, cfg.excludeUrlContains ?? [], cfg.feedBodyFallback ?? false),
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
  /** 候选来自哪个补充源（追加时按源封顶用，与旧行为一致） */
  sourceLabel: string;
};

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
        const latestMs = items.reduce(
          (m, it) => Math.max(m, Date.parse(it.publishedAt) || 0), 0,
        );
        const tier = items.length ? classifyFreshness(latestMs, nowMs) : "dead";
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
          : items.filter((it) => nowMs - (Date.parse(it.publishedAt) || nowMs) <= MAX_ITEM_AGE_MS);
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
  for (const g of groups)
    for (const item of g.items) out.push({ item, sourceLabel: g.spec.label });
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
export const PENDING_PROBE_SOURCES: { channelId: string; name: string; url: string }[] = [
  // fr 第二源候选：本地出口全被代理拦截，必须 Railway 出口复测 RSS+正文
  { channelId: "fr", name: "20 Minutes", url: "https://www.20minutes.fr/feeds/rss-une.xml" },
  { channelId: "fr", name: "actu.fr", url: "https://actu.fr/rss.xml" },
  { channelId: "fr", name: "Ouest-France", url: "https://www.ouest-france.fr/rss/une" },
  { channelId: "fr", name: "Libération", url: "https://www.liberation.fr/arc/outboundfeeds/rss/?outputType=xml" },
];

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
  /** 正文抽样（前2篇）：Railway出口正文可达才算可接，RSS通不算 */
  articleSample?: { tried: number; ok: number; minParagraphChars: number };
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
        const items = parseRssItems(xml);
        const latestMs = items.reduce(
          (m, it) => Math.max(m, Date.parse(it.publishedAt) || 0), 0,
        );
        let articleSample: ProbeResult["articleSample"];
        if (items.length > 0) {
          let okCount = 0; let minChars = 0;
          for (const it of items.slice(0, 2)) {
            try {
              const html = await withTimeout(fetchText(it.url), DIRECT_SOURCE_TIMEOUT_MS, src.name);
              const chars = [...html.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)]
                .map((m) => m[1].replace(/<[^>]*>/g, " ").trim().length)
                .filter((n) => n >= 20).reduce((a, b) => a + b, 0);
              if (chars >= 300) { okCount++; minChars = minChars ? Math.min(minChars, chars) : chars; }
            } catch { /* 正文不可达，计失败 */ }
          }
          articleSample = { tried: Math.min(2, items.length), ok: okCount, minParagraphChars: minChars };
        }
        return {
          ...src, ok: items.length > 0, httpStatus: 200,
          itemCount: items.length,
          latestPublishedAt: latestMs ? new Date(latestMs).toISOString() : null,
          freshness: items.length ? classifyFreshness(latestMs, nowMs) : null,
          error: items.length ? null : "RSS 可达但 0 条",
          articleSample,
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
