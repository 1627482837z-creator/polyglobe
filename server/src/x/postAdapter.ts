// 供应商边界：只映射白名单公共原帖，禁止将任意供应商响应写入 x_posts。
import { X_ACCOUNTS, X_MAX_FUTURE_SKEW_MS, X_STALE_WINDOW_MS, type XPost } from "./store";
import { normalizeXAvatar } from "./avatar";
import { detectCountriesInText } from "./countries";

type Dict = Record<string, unknown>;
const obj = (v: unknown): Dict => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Dict : {};
const str = (v: unknown): string | null => typeof v === "string" && v.trim() ? v.trim() : null;
const count = (v: unknown): number | null => {
  if (typeof v !== "number" && !(typeof v === "string" && /^\d+$/.test(v))) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};
export type AdaptedXPost = { post: XPost; authorId: string; avatarUrl: string | null };
export function adaptPublicPost(provider: "twexapi" | "xfeedapi", raw: unknown, handles: readonly string[], observedMs: number): AdaptedXPost | null {
  const r = obj(raw);
  const u = obj(provider === "twexapi" ? r.user : r.author);
  const id = str(provider === "twexapi" ? r.tweet_id : r.id);
  const authorId = str(u.id);
  const actual = str(provider === "twexapi" ? u.screen_name : u.userName);
  const account = X_ACCOUNTS.find(a => a.handle.toLowerCase() === actual?.toLowerCase() && handles.some(h => h.toLowerCase() === a.handle.toLowerCase()));
  const body = str(provider === "twexapi" ? r.full_text : r.text) ?? str(r.text);
  const createdAt = str(provider === "twexapi" ? r.created_at_datetime ?? r.created_at : r.createdAt);
  const createdMs = createdAt && /(?:Z|[+-]\d{2}:?\d{2}|[+-]\d{4} \d{4})$/i.test(createdAt) ? Date.parse(createdAt) : NaN;
  if (!id || !/^\d{1,25}$/.test(id) || !authorId || !/^\d{1,25}$/.test(authorId) || !account || !body ||
      !Number.isFinite(createdMs) || createdMs > observedMs + X_MAX_FUTURE_SKEW_MS || observedMs-createdMs > X_STALE_WINDOW_MS ||
      r.is_paid_promotion === true || u.protected === true || u.isProtected === true) return null;
  if (provider === "twexapi" && typeof r.id === "string" && r.id !== id) return null;
  const geo=detectCountriesInText(body);
  const at=new Date(observedMs).toISOString();
  const post: XPost = {
    postId:id, authorHandle:account.handle, authorName:str(u.name)??account.name,
    authorVerified:provider==="twexapi" ? u.is_verified===true||u.is_blue_verified===true : u.isBlueVerified===true,
    text:body, url:"https://x.com/"+account.handle+"/status/"+id, lang:str(r.lang),
    createdAt:new Date(createdMs).toISOString(), collectedAt:at, firstSeenAt:at,
    // 本站接收时间，不把未知的供应商缓存时间当作实时数据。
    ingestLagMs:Math.max(0,observedMs-createdMs), tier:account.tier, countryCodes:geo.codes, countryConfidence:geo.confidence,
    likes:count(provider==="twexapi"?r.favorite_count:r.likeCount), retweets:count(provider==="twexapi"?r.retweet_count:r.retweetCount),
    replies:count(provider==="twexapi"?r.reply_count:r.replyCount),quotes:count(provider==="twexapi"?r.quote_count:r.quoteCount),
    views:count(provider==="twexapi"?r.view_count:r.viewCount),
    isRetweet:provider==="twexapi"?!!str(obj(r.retweeted_tweet).tweet_id) || /^RT @/.test(body):r.isRetweet===true,
    isReply:provider==="twexapi"?!!str(r.in_reply_to):r.isReply===true,
    isQuote:provider==="twexapi"?r.is_quote_status===true||!!str(r.quoted_status_id_str):r.isQuote===true,
  };
  return {post,authorId,avatarUrl:normalizeXAvatar(provider === "twexapi" ? u.profile_image_url : u.profilePicture)};
}
