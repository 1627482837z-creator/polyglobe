/**
 * POLYGLOBE AI — 精选卡片（B2）
 * 展示规则预筛 + 模型评分后的候选：中文标题、摘要、推荐理由、原文依据、来源与原文链接。
 *  - 所有 AI 生成内容都显式标注「AI 生成」并附原文链接（不冒充全文、不替代原列表）；
 *  - 模型不可用 / 尚未生成时诚实展示不可用原因，回退到原有「全球头条」「热点发现」列表。
 */
import {modelStateNote} from "./modelStatus";
import type { AiSelectionItem, AiSelectionResponse, AiSelectionUnavailableReason } from "../api";

const UNAVAILABLE_TEXT: Record<AiSelectionUnavailableReason, string> = {
  pending: "AI 精选尚未生成（模型空闲时会自动补齐）。当前可继续浏览「全球头条」与「热点发现」。",
  busy: "模型当前繁忙（限流/并发受限），本轮已暂停；稍后自动重试，原有新闻列表不受影响。",
  circuit_open: "模型连续不可用，已进入熔断保护；恢复后自动重新提供 AI 精选。",
  budget: "AI 调用预算已用尽（按分钟/小时/天限额）；预算恢复后自动继续。",
  off: "AI 精选未启用（未配置模型密钥）。",
  auth: "AI 鉴权失败（API Key 无效或未授权），已暂停调用；修复配置后自动恢复。",
  refused: "AI 服务拒绝访问（权限不足），已暂停调用；修复配置后自动恢复。",
};

const TIER_LABEL: Record<number, string> = { 1: "T1 权威", 2: "T2 主流", 3: "T3 聚合" };

function fmtAnalyzedAt(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const d = new Date(t);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function AiInsightCard({ item, onOpen }: { item: AiSelectionItem; onOpen?: (item: AiSelectionItem) => void }) {
  const tierLabel = TIER_LABEL[item.sourceTier] ?? `T${item.sourceTier}`;
  return (
    <article className="ai-card" aria-label={`AI 精选：${item.titleZh}`}>
      <header className="ai-card-head">
        <span className="ai-score" title="AI 评分（0–100）">{item.score}</span>
        <div className="ai-card-head-text">
          <span className="ai-card-chips">
            <span className="ai-chip ai-chip-cyan">AI 生成</span>
            <span className="ai-chip">{item.category}</span>
            <span className="ai-chip ai-chip-amber" title="信源分级">{tierLabel}</span>
          </span>
          {onOpen ? (
            <button type="button" className="ai-card-title ai-card-title-btn" onClick={() => onOpen(item)}>
              {item.titleZh}
            </button>
          ) : (
            <h3 className="ai-card-title">{item.titleZh}</h3>
          )}
        </div>
      </header>
      <p className="ai-card-summary">{item.summaryZh}</p>
      <p className="ai-card-reason"><span className="ai-card-label">推荐理由</span>{item.reasonZh}</p>
      {item.evidence && (
        <p className="ai-card-evidence" title="模型从原文逐字摘录、服务端已逐字校验的依据片段">
          <span className="ai-card-label">原文依据</span>“{item.evidence}”
        </p>
      )}
      <footer className="ai-card-meta">
        <span className="ai-card-source" title="来源媒体">{item.source || "未知来源"}</span>
        <span aria-hidden="true">·</span>
        <a className="ai-card-link" href={item.url} target="_blank" rel="noopener noreferrer">
          查看原文 ↗
        </a>
        <span aria-hidden="true">·</span>
        <span title="AI 分析时间">{fmtAnalyzedAt(item.analyzedAt)}</span>
      </footer>
    </article>
  );
}

export function AiSelectionPanel({
  data,
  isLoading,
  isError,
  onRetry,
  onOpen,
}: {
  data: AiSelectionResponse | null | undefined;
  isLoading: boolean;
  isError: boolean;
  onRetry?: () => void;
  onOpen?: (item: AiSelectionItem) => void;
}) {
  if (isLoading && !data) {
    return <div className="ai-panel-status" role="status">正在读取 AI 精选结果…</div>;
  }
  if (isError && !data) {
    return (
      <div className="ai-panel-status" role="status">
        AI 精选暂时无法加载，已回退到原有新闻列表。
        {onRetry && (
          <button type="button" className="ai-btn ai-btn-sm" onClick={onRetry}>重试</button>
        )}
      </div>
    );
  }
  if (!data) return null;

  if (!data.available) {
    const retry = data.retryAfterSec ? `（约 ${data.retryAfterSec} 秒后重试）` : "";
    return (
      <div className="ai-unavailable" role="status">
        <p className="ai-unavailable-title">AI 精选暂不可用</p>
        <p className="ai-unavailable-text">{UNAVAILABLE_TEXT[data.reason] ?? UNAVAILABLE_TEXT.pending}{retry}</p>
        <p className="ai-unavailable-sub">请切换到「全球头条」或「热点发现」查看原始新闻列表。</p>
      </div>
    );
  }

  return (
    <div className="ai-panel">
      <div className="ai-panel-head">
        <span className="ai-panel-title">AI 精选 · 按评分排序</span>
        <span className="ai-panel-meta">
          {data.items.length} 条
          {data.generatedAt ? ` · 生成于 ${fmtAnalyzedAt(data.generatedAt)}` : ""}
        </span>
      </div>
      {data.degraded && (
        <div className="ai-panel-degraded" role="status">
          {modelStateNote(data.status)}，以下为最近一次成功生成的结果；恢复后自动更新。
        </div>
      )}
      {data.status.route && <p className="ai-panel-disclaimer">主模型暂不可用，后台可尝试备用模型（{data.status.route}）。生成时间为实际最近结果时间。</p>}
      <p className="ai-panel-disclaimer">
        标题、摘要与推荐理由由 AI 依据原文生成并标注来源链接，不替代原文；点击标题在原列表中打开阅读。
      </p>
      {data.items.length === 0 ? (
        <div className="ai-panel-status" role="status">暂无达到入选门槛的 AI 精选，已回退到原有新闻列表。</div>
      ) : (
        <div className="ai-list">
          {data.items.map((it) => (
            <AiInsightCard key={it.itemKey} item={it} onOpen={onOpen} />
          ))}
        </div>
      )}
    </div>
  );
}