import { integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** 频道新闻快照：每频道当前 Top 10 头条（items_json 为 JSON 数组）。 */
export const channelSnapshots = sqliteTable("channel_snapshots", {
  channelId: text("channel_id").primaryKey(),
  fetchedAt: integer("fetched_at").notNull(),
  itemsJson: text("items_json").notNull(),
  hasNew: integer("has_new").notNull().default(0),
  /** 未读新内容键列表：归一化 URL 数组 JSON；读后清空，刷新时粘住未读项。 */
  newUrlsJson: text("new_urls_json").notNull().default("[]"),
});

/** ISS 两行轨道根数缓存，id 固定为 1。 */
export const tleCache = sqliteTable("tle_cache", {
  id: integer("id").primaryKey(),
  line1: text("line1").notNull(),
  line2: text("line2").notNull(),
  fetchedAt: integer("fetched_at").notNull(),
});

/** 翻译缓存，(item_key, lang) 复合主键。 */
export const translations = sqliteTable(
  "translations",
  {
    itemKey: text("item_key").notNull(),
    lang: text("lang").notNull(),
    translatedText: text("translated_text").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.itemKey, t.lang] })],
);

/**
 * URL 解析记录：一次解析一个 URL，记规范地址、来源与状态（2026-12-10 加）。
 * 2026-12-12 起同时作 Google News 解析缓存：google_news_url 非空的行是
 * GN 缓存（url_key=归一化 GN 链接，canonical_url=真实原文地址，
 * source_domain=原站域名，url_resolve_error=失败原因）；为空的行是
 * article.ts 的正文抓取解析记录。两类行靠 google_news_url 区分。
 */
export const urlResolutions = sqliteTable("url_resolutions", {
  urlKey: text("url_key").primaryKey(),
  canonicalUrl: text("canonical_url"),
  source: text("source"),
  status: text("status").notNull(),
  failureCode: text("failure_code"),
  resolvedAt: integer("resolved_at").notNull(),
  googleNewsUrl: text("google_news_url"),
  sourceDomain: text("source_domain"),
  urlResolveError: text("url_resolve_error"),
});

/**
 * 热点发现历史（2026-12-10 加）：每次刷新成功写快照时，把该频道 items
 * 逐条写入（只保留最近 48 小时，刷新时剪枝）。topics_json 存该标题命中
 * 的关键词数组（词典词 + 引号短语），供 /api/hot-topics 按 3 小时 vs
 * 前 21 小时算突发分数。无历史表之前只有最新一份快照，算不出“突然变热”。
 */
export const snapshotHistory = sqliteTable("snapshot_history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  channelId: text("channel_id").notNull(),
  url: text("url").notNull(),
  title: text("title").notNull(),
  source: text("source").notNull().default(""),
  topicsJson: text("topics_json").notNull().default("[]"),
  /** 该条新闻的发布时间（毫秒）；算不出时用写快照的时间。 */
  publishedAt: integer("published_at").notNull(),
  /** 观测时间 = 写快照的 fetchedAt（毫秒），突发窗口按它算。 */
  createdAt: integer("created_at").notNull(),
});

/**
 * 浏览事件（2026-12-10 加）：用户点开单篇新闻时记一次。只存 channel_id /
 * url / title / topics_json（命中主题类别数组）/ created_at，不存 IP、
 * 不登录、不存任何用户标识。同一 URL 5 分钟内重复点只记一次。
 * 只保留最近 48 小时，刷新时剪枝。
 */
export const viewEvents = sqliteTable("view_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  channelId: text("channel_id").notNull(),
  url: text("url").notNull(),
  title: text("title").notNull(),
  topicsJson: text("topics_json").notNull().default("[]"),
  createdAt: integer("created_at").notNull(),
});

/** 正文抓取判定（2026-12-13 修复 B）：失败回写 + 负缓存，独立于快照。 */
export const articleVerdicts = sqliteTable("article_verdicts", {
  urlKey: text("url_key").primaryKey(),
  canonicalUrl: text("canonical_url"),
  verdict: text("verdict").notNull(),
  category: text("category"),
  httpStatus: integer("http_status"),
  reason: text("reason"),
  checkedAt: integer("checked_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
  // 阶段1.3第二批判定留痕（0012 加法迁移）：只记录不改判定；
  // parserVersion 不启用版本失效，旧判定仍按 TTL 生效。
  parserVersion: integer("parser_version"),
  extractionStrategy: text("extraction_strategy"),
  paragraphs: integer("paragraphs"),
  chars: integer("chars"),
  titleScore: real("title_score"),
  finalDomain: text("final_domain"),
  // 阶段1.3第三批摘要治理（0013 加法迁移）：全文失败但有合格摘要时
  // summaryQualified=1，派生 summary-only（永不计全文）；旧判定 null。
  summaryQualified: integer("summary_qualified"),
  summaryKind: text("summary_kind"),
  // P0.2-1 失败留痕（0016 加法迁移）：真实获取路径 JSON 数组
  // （primary/alternate:<域名>/summary）；旧判定 null，不伪造历史。
  // 负缓存/熔断命中不回写此列，原始路径不被缓存命中记录覆盖。
  fetchAttemptsJson: text("fetch_attempts_json"),
  // P0.2-2 判定来源（0017 加法迁移）：user/queue，旧判定 null 不回填；
  // Singleflight 以真正发起底层请求的一方为来源，后加入者不覆盖。
  verdictOrigin: text("verdict_origin"),
  failureStreak: integer("failure_streak").notNull().default(0),
  retryAfterUntil: integer("retry_after_until"),
  });

/** P0.2-2 队列持久化派发事件（0017 建表）：真实派发且命中
 * primary/alternate 才落一条，滚动预算重启恢复用，24h 滚动清理。 */
export const verifyDispatchEvents = sqliteTable("verify_dispatch_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  dispatchedAt: integer("dispatched_at").notNull(),
  taskKey: text("task_key").notNull(),
});

/** RSS 摘要/全文（feed_bodies，0009 建表）：阶段2 摘要降级用，
 * paragraphs_json 存摘要段落，绝不冒充全文（SUCCESS_SUMMARY）。 */
export const feedBodies = sqliteTable("feed_bodies", {
  urlKey: text("url_key").primaryKey(),
  title: text("title").notNull(),
  source: text("source").notNull(),
  paragraphsJson: text("paragraphs_json").notNull(),
  imagesJson: text("images_json").notNull().default("[]"),
  fetchedAt: integer("fetched_at").notNull(),
  // 阶段1.3第三批：摘要来源类型，旧行 null 不伪造
  summaryKind: text("summary_kind"),
});

/** 正文翻译缓存，(article_key, lang) 复合主键；translated_json 为译文段落 JSON 数组。 */
export const articleTranslations = sqliteTable(
  "article_translations",
  {
    articleKey: text("article_key").notNull(),
    lang: text("lang").notNull(),
    translatedJson: text("translated_json").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.articleKey, t.lang] })],
);

/** 阅读状态
 * verified-full 已验证全文 / summary-only 仅有合格摘要（永不计全文）/
 * verified-failed 已验证失败且无合格摘要 / unverified 有真实地址未验证 /
 * publisher-only 仅提供原文链接，不排队 / unresolvable 尚未取得真实原文地址。 */
/** 官方翻译源月度字符记账（0021 建表）：火山后付费防超额，
 * (provider, month) 复合主键，month 为 Asia/Shanghai 自然月 YYYY-MM；
 * 预留式记账到硬上限停源，跨月新行自动重置。 */
export const translationUsage = sqliteTable(
  "translation_usage",
  {
    provider: text("provider").notNull(),
    month: text("month").notNull(),
    chars: integer("chars").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.provider, t.month] })],
);

export type ReaderState =
  | "verified-full"
  | "summary-only"
  | "verified-failed"
  | "unverified"
  | "publisher-only"
  | "unresolvable";
/**
 * Currents API 影子源记录（2026-12-15 加）：每小时刷新后影子拉取
 * cn/global/tech 三频道各记一行，只存对比统计与标题列表，
 * 不参与页面新闻展示（主源仍是 Google News RSS）。只保留 7 天。
 * 拉取失败也记一行（error 非空、计数为 0），失败本身就是对比数据。
 */
export const currentsShadow = sqliteTable("currents_shadow", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  /** 影子频道 id：cn / global / tech（tech 无 RSS 对应频道） */
  channelId: text("channel_id").notNull(),
  itemCount: integer("item_count").notNull().default(0),
  chineseTitleCount: integer("chinese_title_count").notNull().default(0),
  imageCount: integer("image_count").notNull().default(0),
  /** 本批最新一条的发布时间（毫秒）；无有效时间时为 null。 */
  latestPublishedAt: integer("latest_published_at"),
  /** 本批平均发布时间差（分钟，观测时间 - 发布时间）；无有效时间时为 null。 */
  avgAgeMinutes: real("avg_age_minutes"),
  /** 标题列表 JSON（截断保存，见 currents.ts 的 TITLES_JSON_MAX_CHARS）。 */
  titlesJson: text("titles_json").notNull().default("[]"),
  /** 拉取失败原因；成功为 null。 */
  error: text("error"),
  /** 观测时间（毫秒）。 */
  createdAt: integer("created_at").notNull(),
});

export type CoverageLink = { url: string; title: string; source: string };

export type NewsItem = {
  claimedPublisherUrl?: string;
  publicationId?: string;
  storyId?: string;
  previewExpiresAt?: string;
  /** Last genuine observation, never reset when carrying a row forward. */
  lastSeenAt?: string;
  historical?: boolean;
  /** Google News groups are discovery metadata, never this article's text.
   * Kept in the server snapshot, removed before sending the globe list. */
  coverage?: CoverageLink[];
  /** 稳定 id：归一化后的原文/跳转 URL */
  id?: string;
  rank: number;
  title: string;
  url: string;
  source: string;
  /** 展示时间（阶段1.2）：unknown 时为 null，不展示虚假时间 */
  publishedAt: string | null;
  publishedAtKind?: "exact" | "date-only" | "seen" | "estimated" | "unknown";
  publishedAtRaw?: string | null;
  publishedAtParsed?: string | null;
  publishedAtPrecision?: "second" | "minute" | "hour" | "day" | "unknown";
  publishedAtDowngradeReason?: string | null;
  publishedAtEvidenceSource?: string | null;
  /**
   * 真实原文 URL（直连源条目原生有；Google News 条目经签名解析成功后补上，
   * 见 googleNews.ts）。站内阅读优先用 canonicalUrl，其次 originalUrl，
   * 绝不拿 Google News 链接当原文抓正文。
   */
  originalUrl?: string;
  /** 真实原文规范地址（直连原生 / 标题补链 / Google News 解析成功时才有） */
  canonicalUrl?: string;
  /** 原始 Google News RSS 跳转链接（字段分离：解析成功也不覆盖，url 亦保持原样） */
  googleNewsUrl?: string;
  /** 真实原文所在域名（如 cnn.com；解析/补链成功时才有） */
  sourceDomain?: string;
  /** Google News URL 解析状态：pending=待解析；resolved=已解出真实 URL；failed=解析失败（见 urlResolveError） */
  urlResolveStatus?: "pending" | "resolved" | "failed";
  /** Google News 解析失败原因（urlResolveStatus=failed 时才有，明确降级不虚标） */
  urlResolveError?: string;
  /** URL 来源：google-news=Google News 跳转；direct-rss/direct-jsonp/direct-html=媒体官方直连 */
  urlSource?: string;
  /** URL 状态：direct=直连可读；google-news-unresolvable=Google News 链接尚未解出真实 URL；
   * resolved=Google News 签名解析成功；failed=解析结果失败；
   * title-matched=Google News 条目靠标题匹配补上了直连源原文链接（可读，但不是原生直连条目） */
  urlStatus?: "direct" | "google-news-unresolvable" | "resolved" | "failed" | "title-matched";
  /** 派生输出（阶段1.3第一批）：已取得真实原文地址且未被判定失败；
   * 不代表正文已验证可读，全文可读率只看 readerState=verified-full。 */
  readable?: boolean;
  /** 五态阅读状态（阶段1.3第一批）：唯一口径，由 deriveReaderState 单一
   * 派生函数在列表下发时写入；五态互斥、和=总数，摘要永不计全文。 */
  readerState?: ReaderState;
  /** 兼容字段：与 readerState 同值派生（旧值 readable/google-news-
   * unresolvable/unknown 仅存在于采集层快照，下发时被派生覆盖）。 */
  readerStatus?: ReaderState | "readable" | "google-news-unresolvable" | "unknown";
  articleReadable?: boolean;
  /** 正文抓取判定叠加（2026-12-13 修复 B）：已验证可读/已验证失败；无此字段=待验证 */
  articleVerdict?: "verified-readable" | "verified-failed";
  articleFailureCategory?: string;
  /** Feed fallback is distinct from a verified web page. */
  articleFeedBody?: boolean;
  articleFailureLabel?: string;
  articleHttpStatus?: number;
  articleCheckedAt?: string;
  articleVerdictExpiresAt?: string;
  /** RSS 真实摘要（description/content:encoded 清洗后；阶段2降级展示，
   * 明确标摘要，不计入全文成功率） */
  summary?: string;
  summaryKind?: "rss-description" | "rss-content";
  /** 阶段1.4 事件聚类标注：同事件不同媒体共享 eventId，条目全部保留 */
  eventId?: string;
  /** 同事件参与媒体数（去重后） */
  eventSize?: number;
  /** 同事件参与媒体名单（用户可见） */
  eventSources?: string[];
  /** 聚类依据：命中媒体对+相似度+共享词，可单独解除复核 */
  eventBasis?: string;
  /** L1 同一文章还在哪些频道出现（全站只保留一条，其余频道记此） */
  alsoIn?: string[];
  /** 链接正名（阶段1.5，下发时单一派生）：direct-unverified=直连/GDELT
   * 原文地址未抓取验证；resolved=Google News 签名解析出真实地址；
   * title-matched=标题补链；verified=正文抓取判定 ok 且有最终域名实证；
   * unresolvable=尚无真实原文地址。只标注证据等级，不改判定标准。 */
  linkKind?: "direct-unverified" | "resolved" | "title-matched" | "verified" | "unresolvable";
  /** 原文链接真实域名（判定 ok 时为抓取最终域名 finalDomain 实证值，
   * 否则为 canonical/original URL 主机名）；无真实地址时缺失。 */
  linkDomain?: string;
  /** source 声称域名与真实域名对照：consistent/alias（已登记同机构
   * 别名）/mismatch（未登记对不上）/unknown（不可核）。只标注不改判定。 */
  domainConsistency?: "consistent" | "alias" | "mismatch" | "unknown";
};
