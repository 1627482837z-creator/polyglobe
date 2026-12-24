export type XStatus = "ok" | "degraded" | "paused" | "not_configured" | "unavailable";

export type XMedia = {
  type: "photo" | "video" | "gif";
  url: string;
  previewUrl?: string | null;
  width?: number | null;
  height?: number | null;
  altText?: string | null;
};

export type XQuotedPost = {
  postId?: string | null;
  handle: string;
  authorName?: string | null;
  authorVerified?: boolean;
  avatarUrl?: string | null;
  text: string;
  url?: string | null;
  createdAt?: string | null;
  media?: XMedia[];
};

export type XAiAnalysis = {
  summaryZh: string;
  nature: string;
  basis: string;
  model: string;
  analyzedAt: string;
};

export type XAiAnalysisState = "ready" | "pending" | "failed" | "off";

export type XFeedItem = {
  postId: string;
  handle: string;
  authorName: string | null;
  authorVerified: boolean;
  text: string;
  url: string;
  lang: string | null;
  createdAt: string;
  collectedAt: string;
  ingestLagMs: number | null;
  tier: number;
  tierLabel: string;
  countries: { code: string; name: string }[];
  countryConfidence: "single" | "multiple" | "none";
  metrics: { likes: number | null; retweets: number | null; replies: number | null; views: number | null };
  flags: { isRetweet: boolean; isReply: boolean; isQuote: boolean };
  // 以下为 X Feed 2.0 加法式字段，旧接口缺失时前端按无头像/无媒体降级。
  authorId?: string | null;
  authorAvatarUrl?: string | null;
  media?: XMedia[];
  quote?: XQuotedPost | null;
  // 生产环境已有的 AI 中文摘要字段：只作为原帖的辅助说明，不替代原始正文。
  analysis?: XAiAnalysis | null;
  analysisState?: XAiAnalysisState;
};

export type XFeedAccount = {
  handle: string;
  name: string;
  tier: number;
  note: string;
  profileResolved: boolean;
  avatarUrl?: string | null;
};

export type XFeedResponse = {
  available: boolean;
  provider?: "xdataapi" | "twexapi";
  status: XStatus;
  reason: string | null;
  generatedAt: string;
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  intervalMs: number;
  nextPollAt: string | null;
  budget: {
    balance: number | null;
    balanceFloor: number;
    dailyCap: number;
    dailySpent: number;
    dailyRemaining: number;
    emptyCallsLast24h: number;
    emptyLimit: number;
    totalSpent: number;
    heldTotal: number;
    frozenHolds: number;
    pendingHolds: number;
  };
  accounts: XFeedAccount[];
  counts: { totalStored: number; recentStored: number; shown: number };
  summaryWorker?: {checkedAt:string;reason:string;processed:number;accepted:number;route:string|null;retryAfterSec:number|null}|null;
  disclaimer: string;
  items: XFeedItem[];
};