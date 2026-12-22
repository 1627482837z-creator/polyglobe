import { hostOf } from "./domainAliases";

type ChannelEvidence = {
  title: string;
  source?: string;
  url?: string;
  canonicalUrl?: string;
  originalUrl?: string;
};

/** The audit found a standalone, publisher-branded notice, not a story about copyright. */
export function isPublisherCopyrightNotice(item: ChannelEvidence): boolean {
  const title = item.title.normalize("NFKC").trim().replace(/\s+/gu, " ");
  return /^(?:\[알림\]\s*)?연합뉴스 콘텐츠 저작권 고지(?:\s*[-–—|]\s*연합뉴스)?[.!。]?$/u.test(title);
}

const AUSTRALIAN_TOPIC = /\b(?:australia(?:n|ns)?|aussie(?:s)?|canberra|sydney|melbourne|brisbane|perth|adelaide|hobart|darwin|queensland|tasmania|new south wales|australian capital territory|aukus|anthony albanese)\b|澳大利亚|澳洲/iu;
const US_LOCAL_TOPIC = /\b(?:alabama|montgomery|tommy tuberville|kay ivey|alabama legislature)\b/iu;

/**
 * Suppress demonstrated out-of-market combinations only. An overseas origin
 * by itself says nothing about a story's relevance; unknown outlets and
 * ambiguous subjects pass through unchanged. Do not guess a replacement channel.
 */
export function isCountryChannelMismatch(channelId: string, item: ChannelEvidence): boolean {
  if (channelId !== "au" || !US_LOCAL_TOPIC.test(item.title) || AUSTRALIAN_TOPIC.test(item.title)) return false;
  const hosts = [item.canonicalUrl, item.originalUrl, item.url].map(hostOf);
  return hosts.includes("alabamareflector.com") ||
    // RSS can still expose only the Google wrapper when this policy first runs.
    (hosts.every(host => !host || host === "news.google.com") && /^alabama reflector$/i.test(item.source?.trim() ?? ""));
}

export function excludeFromChannel(channelId: string, item: ChannelEvidence): boolean {
  // Two independent Channels Television articles returned fresh 403 in the
  // Nigeria audit. Route this edition to proven alternatives without blocking
  // any other edition or conflating foreign publishers with irrelevant news.
  const hosts = [item.canonicalUrl,item.originalUrl,item.url].map(hostOf);
  const blockedNigeria = channelId === "ng" && (hosts.includes("channelstv.com") ||
    (hosts.every(h=>!h || h==="news.google.com") && /^channels television$/i.test(item.source?.trim()??"")));
  return blockedNigeria || isPublisherCopyrightNotice(item) || isCountryChannelMismatch(channelId, item);
}
