/**
 * POLYGLOBE AI — 国家简报卡（B4）
 * 嵌入 GeoCountryPanel 与有频道国家的详情页顶部；只读 /api/ai/briefing/:iso，
 * 无记录时诚实展示"数据不足"，绝不编造。
 */
import { useQuery } from "@tanstack/react-query";
import { fetchAiBriefing } from "../api";

function fmtBriefTime(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const d = new Date(t);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function statsLine(s: { newsCount: number; analyzedCount: number; selectedCount: number; eventsCount: number }): string {
  return `相关新闻 ${s.newsCount} 条 · AI 已分析 ${s.analyzedCount} 条 · 入选 ${s.selectedCount} 条 · 热点事件 ${s.eventsCount} 个`;
}

export function AiBriefingBlock({ iso, compact = false }: { iso: string | null | undefined; compact?: boolean }) {
  const code = (iso ?? "").trim().toUpperCase();
  const q = useQuery({
    queryKey: ["ai-briefing", code],
    queryFn: ({ signal }) => fetchAiBriefing(code, signal),
    enabled: /^[A-Z]{3}$/.test(code),
    staleTime: 5 * 60_000,
    refetchInterval: 10 * 60_000,
    retry: 1,
  });

  if (!code) return null;
  return (
    <section className={`ai-briefing${compact ? " ai-briefing-compact" : ""}`} aria-label={`${code} AI 国家简报`}>
      <div className="ai-briefing-head">
        <span className="ai-briefing-title">AI 国家简报</span>
        {q.data?.available && (
          <span className="ai-briefing-meta">
            数据截至 {fmtBriefTime(q.data.asOf)}
            {q.data.stale ? " · 已超过 6 小时缓存" : ""}
          </span>
        )}
        {!q.data && q.isLoading && <span className="ai-briefing-meta">读取中…</span>}
      </div>

      {q.isError && !q.data && (
        <div className="ai-briefing-body" role="status">
          <p className="ai-briefing-note">AI 国家简报暂时无法加载，不影响新闻列表与地球浏览。</p>
          <button type="button" className="ai-btn ai-btn-sm" onClick={() => void q.refetch()}>重试</button>
        </div>
      )}

      {q.data && !q.data.available && (
        <div className="ai-briefing-body" role="status">
          <p className="ai-briefing-note">{q.data.reason === "invalid_iso" ? q.data.message : "数据不足：该国家暂无 AI 简报。"}</p>
          <p className="ai-briefing-note">{q.data.reason === "no_data" ? "简报只基于已抓取新闻生成，不会编造；下方基础地理信息可继续查看。" : ""}</p>
          <p className="ai-briefing-stats">{statsLine(q.data.liveStats)}</p>
        </div>
      )}

      {q.data?.available && (
        <>
          <p className="ai-briefing-text">{q.data.briefZh}</p>
          <p className="ai-briefing-stats">{statsLine(q.data.liveStats)}</p>
          <p className="ai-briefing-note ai-briefing-foot">
            AI 生成 · 仅基于已抓取新闻（{q.data.model || "未知模型"}{q.data.promptVersion ? ` / ${q.data.promptVersion}` : ""}）· 请以原文为准
          </p>
        </>
      )}
    </section>
  );
}