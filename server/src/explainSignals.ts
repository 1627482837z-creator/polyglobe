/**
 * 阶段2.2 客观信号层（纯函数，无 LLM）。
 *
 * 与 AI 解释严格分层：信号是系统按公开口径计算的统计事实
 * （独立来源数、已验证全文数、频道扩散、新鲜度、冲突标记、
 * 热点突发），不是重要性判断，更不是 AI 推断。不合成不透明
 * 综合分——逐项列示数值与口径，用户自行判断。
 * whyItMatters 无影响依据仍固定文案，信号不替代影响解释。
 * 开关 EXPLAIN_ENABLED 默认关，关时不下发，全站与阶段1一致。
 */
import type { Eligibility } from "./explain";
import type { NewsItem } from "./schema";

export type ObjectiveSignal = {
  key: "independentSources" | "verifiedFull" | "channelSpread" | "freshness" | "conflicts" | "hotBurst";
  label: string;
  value: string;
  /** 口径说明：怎么算的，分母是什么 */
  methodology: string;
};

export type HotDetail = {
  keyword: string;
  score: number;
  recentCount: number;
  baselineCount: number;
  channelCount: number;
  viewCount: number;
  reason: string;
};

export function computeObjectiveSignals(
  items: NewsItem[],
  eligibility: Eligibility,
  channelIds: string[] = [],
  hot?: HotDetail | null,
  now = new Date(),
): ObjectiveSignal[] {
  const signals: ObjectiveSignal[] = [
    {
      key: "independentSources",
      label: "独立来源",
      value: `${eligibility.independentSources} 家`,
      methodology: "同机构别名域名、同通讯社转载、高度雷同标题合并计1（保守计数），eventSources名单不等于独立来源数",
    },
    {
      key: "verifiedFull",
      label: "已验证全文",
      value: `${eligibility.verifiedFullCount}/${items.length} 条`,
      methodology: "分母为事件成员条数；摘要不计全文，未验证不计已验证",
    },
  ];
  const channels = [...new Set(channelIds.filter(Boolean))];
  if (channels.length > 0) {
    signals.push({
      key: "channelSpread",
      label: "频道扩散",
      value: `${channels.length} 个频道`,
      methodology: `成员条目所在频道去重：${channels.join("、")}`,
    });
  }
  const exactTimes = items
    .filter((i) => i.publishedAt && i.publishedAtKind === "exact")
    .map((i) => Date.parse(i.publishedAt!))
    .filter((t) => Number.isFinite(t));
  if (exactTimes.length > 0) {
    const latest = Math.max(...exactTimes);
    const ageH = Math.max(0, (now.getTime() - latest) / 3600_000);
    signals.push({
      key: "freshness",
      label: "最新报道",
      value: ageH < 1 ? "1小时内" : ageH < 24 ? `约${Math.floor(ageH)}小时前` : `约${Math.floor(ageH / 24)}天前`,
      methodology: `仅exact时间可信度条目参与（${exactTimes.length}/${items.length}条），date-only/seen/estimated/unknown不冒充精确时间`,
    });
  } else {
    signals.push({
      key: "freshness",
      label: "最新报道",
      value: "时间未提供",
      methodology: "无exact时间可信度条目，不以抓取时间冒充发布时间",
    });
  }
  signals.push({
    key: "conflicts",
    label: "报道出入",
    value: eligibility.conflicts.length ? `${eligibility.conflicts.length} 处` : "未检出",
    methodology: "生成前结构化预标记：同单位数字不一致、exact发布时间差>24小时；未检出不等于无冲突，责任归属等语义冲突靠人工抽检",
  });
  if (hot) {
    signals.push({
      key: "hotBurst",
      label: "热点突发",
      value: `近3小时${hot.recentCount}次 / 前21小时${hot.baselineCount}次`,
      methodology: `突发分数${hot.score}（近期均速/基线均速），覆盖${hot.channelCount}频道，浏览${hot.viewCount}次；${hot.reason}`,
    });
  }
  return signals;
}
