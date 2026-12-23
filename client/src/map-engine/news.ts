/**
 * POLYGLOBE 双引擎地图 —— 新闻与行政区联动（纯函数）。
 *
 * 可靠性边界：
 *  - 新闻条目的已核验地理信息目前只到“国家频道”层级；
 *  - 省级筛选只做标题/摘要中的行政区名称匹配，并在界面明示“标题/摘要提及”，不声称事件精确坐标；
 *  - 地图新闻标记使用频道所属国家的参考中心点，标注为“国家级定位”，不生成虚假的街道级事件坐标。
 */
import type { AiHotItem, Channel, NewsItem } from "../api";
import { CHANNEL_TO_ISO, ISO_TO_CHANNEL, getCountry, shortCountryName } from "../geo";
import type { ProvinceMapProps } from "./geojson";

export type NewsMarkerProps = {
  code: string;
  channelId: string;
  name: string;
  count: number;
};

export type NewsMarkerCollection = {
  type: "FeatureCollection";
  features: {
    type: "Feature";
    id: string;
    properties: NewsMarkerProps;
    geometry: { type: "Point"; coordinates: [number, number] };
  }[];
};

export function buildNewsMarkers(channels: Channel[]): NewsMarkerCollection {
  const seen = new Set<string>();
  const features: NewsMarkerCollection["features"] = [];
  for (const ch of channels) {
    if (!ch || ch.id === "global") continue;
    const iso = CHANNEL_TO_ISO[ch.id];
    if (!iso || seen.has(iso)) continue;
    const c = getCountry(iso);
    if (!c || !Number.isFinite(c.label[0]) || !Number.isFinite(c.label[1])) continue;
    seen.add(iso);
    features.push({
      type: "Feature",
      id: iso,
      properties: {
        code: iso,
        channelId: ch.id,
        name: shortCountryName(c),
        count: Math.max(0, ch.items?.length ?? 0),
      },
      geometry: { type: "Point", coordinates: [c.label[0], c.label[1]] },
    });
  }
  return { type: "FeatureCollection", features };
}

function lower(text: string | undefined | null): string {
  return (text ?? "").toLowerCase();
}

function itemHaystack(item: Pick<NewsItem, "title" | "summary" | "source">): string {
  return `${lower(item.title)} ${lower(item.summary)} ${lower(item.source)}`;
}

const EN_SUFFIXES = [
  "autonomous region", "special administrative region", "province", "prefecture",
  "municipality", "state", "region", "county", "city", "district", "oblast",
  "krai", "republic", "territory", "governorate", "canton",
];

/** 提取行政区可匹配词：中文全名 + 去后缀短名 + 英文名（去常见后缀）。 */
export function provinceSearchTokens(prov: Pick<ProvinceMapProps, "name" | "nameEn">): string[] {
  const tokens = new Set<string>();
  const zh = (prov.name ?? "").trim();
  if (zh) {
    tokens.add(zh);
    const short = zh.replace(/(特别行政区|自治区|自治州|省|市|地区|盟|县|区|州|府|都|道|县)$/u, "");
    if (short.length >= 2) tokens.add(short);
    // 去掉“维吾尔/壮族/回族/藏族/蒙古”等族名后的核心地名（如 新疆维吾尔自治区 → 新疆）
    const core = zh.replace(/(维吾尔|壮族|回族|藏族|蒙古|苗族|彝族|侗族|布依族|朝鲜族|土家族|白族|傣族|哈尼族|哈萨克|黎族)?(自治区|自治州|省|市|地区|盟|县|区)$/u, "");
    if (core.length >= 2) tokens.add(core);
  }
  const en = (prov.nameEn ?? "").trim();
  if (en) {
    tokens.add(en);
    let short = en.toLowerCase();
    for (const suf of EN_SUFFIXES) {
      if (short.endsWith(` ${suf}`)) {
        short = short.slice(0, -(suf.length + 1)).trim();
        break;
      }
    }
    if (short.length >= 3) tokens.add(short);
  }
  return [...tokens].filter((t) => t.length >= 2);
}

export function itemMentionsProvince(
  item: Pick<NewsItem, "title" | "summary" | "source">,
  prov: Pick<ProvinceMapProps, "name" | "nameEn">,
): boolean {
  const hay = itemHaystack(item);
  for (const token of provinceSearchTokens(prov)) {
    if (hay.includes(token.toLowerCase())) return true;
  }
  return false;
}

export function filterItemsByProvince(items: NewsItem[], prov: ProvinceMapProps | null): NewsItem[] {
  if (!prov) return items;
  return items.filter((it) => itemMentionsProvince(it, prov));
}

export type CountryMentionTarget = {
  code: string;
  name: string;
  nameEn?: string;
  channelId?: string | null;
};

export function filterGlobalMentions(
  items: NewsItem[],
  country: CountryMentionTarget | null,
  prov: ProvinceMapProps | null,
): NewsItem[] {
  if (!country) return [];
  const zh = country.name;
  const en = (country.nameEn ?? "").toLowerCase();
  const provTokens = prov ? provinceSearchTokens(prov).map((t) => t.toLowerCase()) : [];
  return items.filter((it) => {
    const hay = itemHaystack(it);
    if (zh && hay.includes(zh.toLowerCase())) return true;
    if (en.length >= 3 && hay.includes(en)) return true;
    if (provTokens.some((t) => hay.includes(t))) return true;
    return false;
  });
}

export function filterHotEvents(
  events: AiHotItem[],
  country: CountryMentionTarget | null,
  prov: ProvinceMapProps | null,
): AiHotItem[] {
  if (!country) return [];
  const zh = country.name.toLowerCase();
  const en = (country.nameEn ?? "").toLowerCase();
  const provTokens = prov ? provinceSearchTokens(prov).map((t) => t.toLowerCase()) : [];
  return events.filter((ev) => {
    const codes = (ev.countries ?? []).map((c) => c.toUpperCase());
    if (codes.includes(country.code.toUpperCase())) return true;
    const text = `${lower(ev.titleZh)} ${lower(ev.summaryZh)} ${(ev.sources ?? [])
      .map((s) => `${lower(s.title)} ${lower(s.channelName)}`)
      .join(" ")}`;
    if (zh && text.includes(zh)) return true;
    if (en.length >= 3 && text.includes(en)) return true;
    if (provTokens.some((t) => text.includes(t))) return true;
    return false;
  });
}

/** 从国家代码取对应新闻频道（没有独立频道的国家返回 null）。 */
export function channelIdForCountry(code: string): string | null {
  return ISO_TO_CHANNEL[code] ?? null;
}

/** 定位热点事件来源文章：优先按 URL 在当前频道快照中查找，找不到返回 null。 */
export function findHotSourceItem(
  ev: AiHotItem,
  channelItems: NewsItem[],
): { item: NewsItem; channelId: string } | null {
  for (const src of ev.sources ?? []) {
    const found = channelItems.find((it) => it.url === src.url);
    if (found) return { item: found, channelId: src.channelId };
  }
  return null;
}