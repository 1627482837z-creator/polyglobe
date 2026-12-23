/** 国家频道 ISO2 ↔ Natural Earth ADM0_A3 映射（与 client/src/geo/index.ts 保持一致）。 */
export const CHANNEL_ISO3: Record<string, string> = {
  cn: "CHN", mn: "MNG", kz: "KAZ", ru: "RUS", jp: "JPN", kr: "KOR", in: "IND",
  pk: "PAK", th: "THA", vn: "VNM", id: "IDN", au: "AUS", nz: "NZL", ir: "IRN",
  tr: "TUR", sa: "SAU", eg: "EGY", ng: "NGA", za: "ZAF", ke: "KEN", gb: "GBR",
  fr: "FRA", de: "DEU", es: "ESP", it: "ITA", pl: "POL", ua: "UKR", us: "USA",
  ca: "CAN", mx: "MEX", br: "BRA", ar: "ARG", cl: "CHL",
};

const ISO3_TO_CHANNEL: Record<string, string> = Object.fromEntries(
  Object.entries(CHANNEL_ISO3).map(([ch, iso]) => [iso, ch]),
);

export function channelIso3(channelId: string): string | null {
  return CHANNEL_ISO3[channelId] ?? null;
}

export function iso3ToChannel(iso3: string): string | null {
  return ISO3_TO_CHANNEL[iso3.trim().toUpperCase()] ?? null;
}