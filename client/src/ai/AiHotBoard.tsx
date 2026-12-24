import {modelStateNote} from "./modelStatus";
/**
 * POLYGLOBE AI — 热点榜（B3）
 * 事件卡：中文一句话 + M 家独立来源 + 热度（48h 窗口 / 24h 半衰期 / ×10 展示）+ 国家标签；
 * 展开可看各家来源原文链接。模型不可用时展示规则聚合回退，不伪造事件。
 */
import type { AiHotItem, AiHotResponse, AiHotUnavailableReason } from "../api";
import { getCountry, shortCountryName } from "../geo";

const UNAVAILABLE_TEXT: Record<AiHotUnavailableReason, string> = {
  pending: "暂无可聚合的热点事件（至少需要 2 家独立来源报道同一事件，且需在 48 小时窗口内）。可继续浏览「全球头条」与「热点发现」。",
  busy: "模型当前繁忙（限流/并发受限），本轮事件归组已暂停；稍后自动重试，原有新闻列表不受影响。",
  circuit_open: "模型连续不可用，已进入熔断保护；恢复后自动重新聚合热点事件。",
  budget: "AI 调用预算已用尽（按分钟/小时/天限额）；预算恢复后自动继续。",
  off: "AI 热点模型未启用（未配置模型密钥），且当前没有满足至少 2 家独立来源的规则聚合事件。",
  auth: "AI 鉴权失败（API Key 无效或未授权），已暂停调用；修复配置后自动恢复。",
  refused: "AI 服务拒绝访问（权限不足），已暂停调用；修复配置后自动恢复。",
};

function fmtTime(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const d = new Date(t);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function countryLabel(code: string): string {
  const c = getCountry(code);
  return c ? shortCountryName(c) : code;
}

export function AiHotCard({ item }: { item: AiHotItem }) {
  return (
    <article className="ai-hot-card" aria-label={`热点事件：${item.titleZh}`}>
      <header className="ai-hot-card-head">
        <span className="ai-hot-rank" aria-label={`第 ${item.rank} 位`}>#{item.rank}</span>
        <div className="ai-hot-head-text">
          <div className="ai-hot-chips">
            <span className={`ai-chip ${item.mode === "ai" ? "ai-chip-cyan" : ""}`}>
              {item.mode === "ai" ? "AI 聚合" : "规则聚合"}
            </span>
            {item.countries.map((code) => (
              <span key={code} className="ai-chip ai-chip-green">{countryLabel(code)}</span>
            ))}
            {!item.titleIsAi && <span className="ai-chip ai-chip-amber" title="该事件暂无已校验的 AI 中文标题，显示原始新闻标题">原标题</span>}
          </div>
          <h3 className="ai-hot-title">{item.titleZh}</h3>
        </div>
        <span className="ai-hot-heat" title="48 小时窗口、24 小时半衰期、独立来源去重，×10 展示">
          <b>{item.heat.toFixed(1)}</b>
          <small>热度</small>
        </span>
      </header>

      {item.summaryZh && <p className="ai-hot-summary">{item.summaryZh}</p>}

      <div className="ai-hot-meta">
        <span>{item.participants} 家独立来源</span>
        <span aria-hidden="true">·</span>
        <span title="参与报道的最近发布时间">{fmtTime(item.sources[0]?.publishedAt ?? item.updatedAt)}</span>
        {item.titleIsAi && (
          <>
            <span aria-hidden="true">·</span>
            <span title="事件中文标题来自已通过服务端校验门的 AI 分析">AI 标题</span>
          </>
        )}
      </div>

      <details className="ai-hot-sources">
        <summary>展开 {item.sources.length} 家来源原文</summary>
        <ul>
          {item.sources.map((s) => (
            <li key={`${s.channelId}|${s.url}`}>
              <a href={s.url} target="_blank" rel="noopener noreferrer">
                <span className="ai-hot-source-name">{s.source}</span>
                <span className="ai-hot-source-title">{s.title}</span>
              </a>
            </li>
          ))}
        </ul>
      </details>
    </article>
  );
}

export function AiHotBoard({
  data,
  isLoading,
  isError,
  onRetry,
}: {
  data: AiHotResponse | null | undefined;
  isLoading: boolean;
  isError: boolean;
  onRetry?: () => void;
}) {
  if (isLoading && !data) {
    return <div className="ai-panel-status" role="status">正在读取 AI 热点事件…</div>;
  }
  if (isError && !data) {
    return (
      <div className="ai-panel-status" role="status">
        AI 热点暂时无法加载，已回退到原有新闻列表。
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
        <p className="ai-unavailable-title">AI 热点暂不可用</p>
        <p className="ai-unavailable-text">{UNAVAILABLE_TEXT[data.reason] ?? UNAVAILABLE_TEXT.pending}{retry}</p>
        <p className="ai-unavailable-sub">请切换到「全球头条」「热点发现」或「AI 精选」查看新闻。</p>
      </div>
    );
  }

  const modeNote = data.mode === "rule"
    ? "当前展示规则聚合事件（标题相似 + 48 小时时间窗，至少 2 家独立来源）；模型未介入或暂不可用，不会强行并卡。"
    : data.degraded
      ? `${modelStateNote(data.status)}，以下为最近一次成功的 AI 聚合事件；恢复后自动更新。`
      : "事件归组仅接受高置信度的同一次发生（SAME_OCCURRENCE）；同一事件的后续进展（SAME_STORY）不并入。";

  return (
    <div className="ai-panel ai-hot-panel">
      <div className="ai-panel-head">
        <span className="ai-panel-title">AI 热点 · 48 小时事件聚合</span>
        <span className="ai-panel-meta">
          {data.items.length} 个事件
          {data.generatedAt ? ` · 更新于 ${fmtTime(data.generatedAt)}` : ""}
        </span>
      </div>
      {(data.mode === "rule" || data.degraded) && (
        <div className="ai-panel-degraded" role="status">{modeNote}</div>
      )}
      {data.status.route && <p className="ai-panel-disclaimer">主模型暂不可用，后台可尝试备用模型（{data.status.route}）。生成时间为实际最近结果时间。</p>}
      <p className="ai-panel-disclaimer">
        {data.mode === "ai" && !data.degraded ? modeNote + " " : ""}
        热度按 48 小时窗口、24 小时半衰期、独立来源去重后 ×10 展示；事件卡仅汇总来源链接，不替代原文，标题与摘要标注 AI 来源。
      </p>
      {data.items.length === 0 ? (
        <div className="ai-panel-status" role="status">
          暂无满足至少 2 家独立来源的热点事件，已回退到原有新闻列表。
        </div>
      ) : (
        <div className="ai-list">
          {data.items.map((it) => (
            <AiHotCard key={it.eventKey} item={it} />
          ))}
        </div>
      )}
    </div>
  );
}