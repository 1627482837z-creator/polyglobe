/**
 * 34 个频道定义：全球综合 World + 33 个国家。
 * id / name / en / kind / lat / lon 取自原 POLYGLOBE 3D 实时版
 * getGlobeData 的实时返回（2026-12-04），feed URL 按 Google News RSS
 * 本地版规则重建；频道清单可在本文件修改（见 README）。
 */

export type ChannelKind = "world" | "edition" | "search";

export type ChannelDef = {
  id: string;
  name: string; // 中文显示名
  en: string; // 英文名
  kind: ChannelKind;
  lat: number;
  lon: number;
  /** 该频道新闻的原始语言（BCP 47 简写） */
  lang: string;
  /** Google News RSS 地址（edition 用本地版，search 用关键词搜索源） */
  feedUrl: string;
  /** search 频道专用：标题中出现该词（不区分大小写）时丢弃 */
  excludeTitleContains?: string;
  /** 来源供给受限说明（如蒙古英语源更新慢）：非系统故障，前端灰色明示，
   *  健康口径不计故障类；不影响可读判定与全站可读率统计。 */
  supplyLimited?: string;
};

const edition = (
  id: string,
  name: string,
  en: string,
  lat: number,
  lon: number,
  lang: string,
  hl: string,
  gl: string,
  ceidLang: string,
): ChannelDef => ({
  id,
  name,
  en,
  kind: "edition",
  lat,
  lon,
  lang,
  feedUrl: `https://news.google.com/rss?hl=${hl}&gl=${gl}&ceid=${gl}:${ceidLang}`,
});

const search = (
  id: string,
  name: string,
  en: string,
  lat: number,
  lon: number,
  lang: string,
  q: string,
  excludeTitleContains?: string,
): ChannelDef => ({
  id,
  name,
  en,
  kind: "search",
  lat,
  lon,
  lang,
  feedUrl: `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`,
  excludeTitleContains,
});

export const CHANNELS: ChannelDef[] = [
  {
    id: "global",
    name: "全球综合",
    en: "GLOBAL",
    kind: "world",
    lat: 22,
    lon: 60,
    lang: "en",
    // Google News World 主题 RSS 无稳定公开 topic id，全球频道用 en-US 头条源
    feedUrl: "https://news.google.com/rss?hl=en-US&gl=US&ceid=US:en",
  },
  edition("cn", "中国", "CHINA", 35, 105, "zh-Hans", "zh-CN", "CN", "zh-Hans"),
  {
    ...search("mn", "蒙古", "MONGOLIA", 47, 102, "en", "Mongolia", "inner mongolia"),
    // 英语策略：News.mn 更新较慢（约 1 篇/天）是供给上限，不是系统
    // 故障；不混蒙古语、不放宽匹配、解析失败不虚标可读。Google News
    // 条目经签名解析后可读性取决于原站（见 googleNews.ts）。
    supplyLimited: "英语新闻源更新较慢（供给上限，非系统故障）",
  },
  search("kz", "哈萨克斯坦", "KAZAKHSTAN", 48, 67, "en", "Kazakhstan"),
  edition("ru", "俄罗斯", "RUSSIA", 61, 95, "ru", "ru", "RU", "ru"),
  edition("jp", "日本", "JAPAN", 37.5, 138, "ja", "ja", "JP", "ja"),
  edition("kr", "韩国", "SOUTH KOREA", 37, 128, "ko", "ko", "KR", "ko"),
  edition("in", "印度", "INDIA", 21, 78, "en", "en-IN", "IN", "en"),
  edition("pk", "巴基斯坦", "PAKISTAN", 30, 70, "en", "en-PK", "PK", "en"),
  edition("th", "泰国", "THAILAND", 15.8, 101, "th", "th", "TH", "th"),
  edition("vn", "越南", "VIETNAM", 16, 108, "vi", "vi", "VN", "vi"),
  edition("id", "印度尼西亚", "INDONESIA", -3, 118, "id", "id", "ID", "id"),
  edition("au", "澳大利亚", "AUSTRALIA", -25, 134, "en", "en-AU", "AU", "en"),
  edition("nz", "新西兰", "NEW ZEALAND", -42, 172, "en", "en-NZ", "NZ", "en"),
  search("ir", "伊朗", "IRAN", 32, 54, "en", "Iran"),
  edition("tr", "土耳其", "TÜRKİYE", 39, 35, "tr", "tr", "TR", "tr"),
  edition("sa", "沙特阿拉伯", "SAUDI ARABIA", 24, 45, "ar", "ar", "SA", "ar"),
  edition("eg", "埃及", "EGYPT", 26, 30, "ar", "ar", "EG", "ar"),
  edition("ng", "尼日利亚", "NIGERIA", 9, 8, "en", "en-NG", "NG", "en"),
  edition("za", "南非", "SOUTH AFRICA", -29, 25, "en", "en-ZA", "ZA", "en"),
  edition("ke", "肯尼亚", "KENYA", 0.5, 38, "en", "en-KE", "KE", "en"),
  edition("gb", "英国", "UNITED KINGDOM", 54, -2, "en", "en-GB", "GB", "en"),
  edition("fr", "法国", "FRANCE", 47, 2, "fr", "fr", "FR", "fr"),
  edition("de", "德国", "GERMANY", 51, 10, "de", "de", "DE", "de"),
  edition("es", "西班牙", "SPAIN", 40, -4, "es", "es", "ES", "es"),
  edition("it", "意大利", "ITALY", 42.8, 12.8, "it", "it", "IT", "it"),
  edition("pl", "波兰", "POLAND", 52, 19, "pl", "pl", "PL", "pl"),
  edition("ua", "乌克兰", "UKRAINE", 49, 32, "uk", "uk", "UA", "uk"),
  edition("us", "美国", "UNITED STATES", 39.8, -98.5, "en", "en-US", "US", "en"),
  edition("ca", "加拿大", "CANADA", 56, -106, "en", "en-CA", "CA", "en"),
  edition("mx", "墨西哥", "MEXICO", 23, -102, "es", "es-419", "MX", "es-419"),
  edition("br", "巴西", "BRAZIL", -10, -52, "pt", "pt-BR", "BR", "pt-BR"),
  edition("ar", "阿根廷", "ARGENTINA", -35, -65, "es", "es-419", "AR", "es-419"),
  edition("cl", "智利", "CHILE", -33, -71, "es", "es-419", "CL", "es-419"),
];

export const CHANNEL_MAP: Record<string, ChannelDef> = Object.fromEntries(
  CHANNELS.map((c) => [c.id, c]),
);
