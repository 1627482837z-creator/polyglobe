export const X_SUMMARY_VERSION = "x-summary-v1";
export const X_SUMMARY_NATURES = ["事实陈述", "个人观点", "预测", "未经证实", "混合", "信息不足"] as const;
export type XSummaryNature = typeof X_SUMMARY_NATURES[number];
export type XSummary = { summaryZh: string; nature: XSummaryNature; basis: string; model: string; analyzedAt: string };
export type XSummaryState = "ready" | "pending" | "failed" | "off";
export type XSummaryCandidate = { postId: string; text: string; attempts: number };
