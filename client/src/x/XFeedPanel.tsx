import { useCallback, useEffect, useMemo, useState } from "react";
import "./x.css";

type XStatus = "ok" | "degraded" | "paused" | "not_configured" | "unavailable";

type XFeedItem = {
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
  analysis?: {summaryZh:string;nature:string;basis:string;model:string;analyzedAt:string}|null;
  analysisState?: "ready"|"pending"|"failed"|"off";
};

type XFeedResponse = {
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
  accounts: { handle: string; name: string; tier: number; note: string; profileResolved: boolean }[];
  counts: { totalStored: number; recentStored: number; shown: number };
  disclaimer: string;
  items: XFeedItem[];
};

const STATUS_LABEL: Record<XStatus, string> = {
  ok: "实时运行中",
  degraded: "降级显示",
  paused: "已自动暂停",
  not_configured: "未配置 Key",
  unavailable: "暂不可用",
};

function fmtClock(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function fmtRelative(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diff = Date.now() - ms;
  if (diff < 60_000) return "刚刚";
  if (diff < 3600_000) return `${Math.max(1, Math.floor(diff / 60_000))} 分钟前`;
  if (diff < 24 * 3600_000) return `${Math.floor(diff / 3600_000)} 小时前`;
  return fmtClock(iso);
}

function fmtLag(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `采集延迟 ${s}s`;
  if (s < 3600) return `采集延迟 ${Math.round(s / 60)} 分钟`;
  return `采集延迟 ${(s / 3600).toFixed(1)} 小时`;
}

function fmtCount(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function scoreText(n: number | null | undefined): string {
  return n === null || n === undefined ? "—" : String(n);
}

export default function XFeedPanel() {
  const [data, setData] = useState<XFeedResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [handle, setHandle] = useState<string>("all");

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await fetch("/api/x/feed?limit=120", { headers: { accept: "application/json" }, cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as XFeedResponse;
      setData(json);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "请求失败");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
    const timer = window.setInterval(() => void load(true), 60_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const accounts = useMemo(() => {
    if (!data) return [];
    const counts = new Map<string, number>();
    for (const it of data.items) counts.set(it.handle, (counts.get(it.handle) ?? 0) + 1);
    return data.accounts
      .map((a) => ({ ...a, count: counts.get(a.handle) ?? 0 }))
      .sort((a, b) => b.count - a.count || a.handle.localeCompare(b.handle));
  }, [data]);

  const filtered = useMemo(() => {
    if (!data) return [];
    return handle === "all" ? data.items : data.items.filter((it) => it.handle === handle);
  }, [data, handle]);

  if (loading && !data) {
    return (
      <div className="x-feed" aria-busy="true">
        <div className="x-empty">
          <span className="x-spinner" aria-hidden="true" />
          正在读取 X 实时动态…
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="x-feed">
        <div className="x-empty" role="status">
          X 动态暂时无法加载{error ? `（${error}）` : ""}，其他新闻与地球功能不受影响。
          <button type="button" className="btn small" onClick={() => void load(false)}>重试</button>
        </div>
      </div>
    );
  }

  const statusClass = `x-status x-status-${data.status}`;
  const showStatusBanner = data.reason && data.status !== "ok";
  const noItems = filtered.length === 0;

  return (
    <div className="x-feed">
      <div className="x-head">
        <div className="x-title-wrap">
          <div className="x-kicker">独立数据源 · 原帖未核验</div>
          <h3 className="x-title">X 实时动态</h3>
        </div>
        <div className="x-head-right">
          <span className={statusClass}>{STATUS_LABEL[data.status]}</span>
          <button
            type="button"
            className="btn small x-refresh"
            disabled={refreshing}
            onClick={() => { setRefreshing(true); void load(true); }}
            aria-label="刷新 X 动态（仅读取已存数据，不触发采集）"
          >
            {refreshing ? "读取中" : "刷新"}
          </button>
        </div>
      </div>

      <div className="x-notice">
        {data.disclaimer}
      </div>

      {showStatusBanner && (
        <div className={`x-banner ${data.status === "paused" ? "x-banner-paused" : data.status === "not_configured" ? "x-banner-warn" : "x-banner-info"}`} role="status">
          <strong>{STATUS_LABEL[data.status]}</strong>
          <span>{data.reason}</span>
        </div>
      )}

      {error && (
        <div className="x-banner x-banner-warn" role="alert">
          <strong>刷新失败</strong>
          <span>显示上次读取结果（{error}）；原有新闻与地球不受影响。</span>
        </div>
      )}

      <div className="x-stats" aria-label="X 采集状态摘要">
        <div><span>已存近 48h</span><b>{data.counts.recentStored} 条</b></div>
        <div><span>最近成功采集</span><b>{data.lastSuccessAt ? fmtClock(data.lastSuccessAt) : "尚未完成"}</b></div>
        <div><span>{data.provider === "twexapi" ? "TwexAPI" : "XDataAPI"} 本站用量（24h）</span><b>{data.budget.dailySpent.toFixed(1)} / {data.budget.dailyCap}</b></div>
        <div><span>{data.provider === "twexapi" ? "TwexAPI" : "XDataAPI"} 余额（保护线 {data.budget.balanceFloor}）</span><b>{data.budget.balance === null ? "—" : data.budget.balance.toFixed(1)}</b></div>
      </div>

      <div className="x-poll-meta">
        <span>每 {Math.round(data.intervalMs / 60_000)} 分钟自动采集</span>
        <span>下次 {data.nextPollAt ? fmtClock(data.nextPollAt) : "—"}</span>
        <span>空轮询 {data.budget.emptyCallsLast24h}/{data.budget.emptyLimit}</span>
      </div>

      {accounts.length > 0 && data.items.length > 0 && (
        <div className="x-filters" role="group" aria-label="按 X 账号筛选">
          <button
            type="button"
            className={`x-chip ${handle === "all" ? "active" : ""}`}
            aria-pressed={handle === "all"}
            onClick={() => setHandle("all")}
          >
            全部 {data.items.length}
          </button>
          {accounts.map((a) => (
            <button
              key={a.handle}
              type="button"
              className={`x-chip ${handle === a.handle ? "active" : ""}`}
              aria-pressed={handle === a.handle}
              onClick={() => setHandle(a.handle)}
              disabled={a.count === 0}
            >
              @{a.handle} {a.count > 0 ? a.count : ""}
            </button>
          ))}
        </div>
      )}

      <div className="x-list" role="feed" aria-busy={false}>
        {noItems && (
          <div className="x-empty" role="status">
            {data.status === "not_configured"
              ? "X 采集尚未配置所选供应商的 API Key；配置密钥后，后台采集会按设定间隔自动拉取。"
              : data.status === "paused"
                ? "采集当前处于暂停状态，已有原帖仍可查看；预算窗口恢复或凭证修复后会自动继续。"
                : data.items.length > 0
                  ? "该账号近 48 小时暂无已采集帖文。"
                  : "已连接 X，等待后台首轮采集完成（自动定时运行，不在页面请求中调用 API）。"}
          </div>
        )}
        {filtered.map((it) => (
          <article key={it.postId} className="x-card">
            <div className="x-card-head">
              <div className="x-author">
                <span className="x-avatar" aria-hidden="true">{it.handle.slice(0, 1).toUpperCase()}</span>
                <div className="x-author-text">
                  <div className="x-author-line">
                    <strong>@{it.handle}</strong>
                    {it.authorVerified && <span className="x-verified" title="X 平台认证账号">认证</span>}
                  </div>
                  <span className="x-author-sub">{it.authorName ?? it.handle} · {it.tierLabel}</span>
                </div>
              </div>
              <time className="x-time" dateTime={it.createdAt} title={`发布 ${it.createdAt} · 采集 ${it.collectedAt}`}>
                {fmtRelative(it.createdAt)}
              </time>
            </div>

            {it.analysis && it.analysisState==="ready" ? (
              <div className="x-ai-summary">
                <div className="x-ai-heading"><span>AI 中文摘要</span><span className="x-tag">{it.analysis.nature} · 未独立核验</span></div>
                <p className="x-text x-ai-text">{it.analysis.summaryZh}</p>
                <details className="x-original">
                  <summary>展开原始推文与摘要依据</summary>
                  <p className="x-text">{it.text}</p>
                  <p className="x-basis">原文依据：{it.analysis.basis}</p>
                </details>
              </div>
            ) : (
              <div className="x-ai-fallback">
                <span className="x-summary-state">{it.analysisState==="pending"?"AI 摘要待后台处理":it.analysisState==="failed"?"AI 摘要不可用 · 显示原文":"AI 摘要暂未提供 · 显示原文"}</span>
                <p className="x-text">{it.text}</p>
              </div>
            )}

            <div className="x-tags">
              <span className="x-tag x-tag-unverified">未核验原帖</span>
              {it.flags.isRetweet && <span className="x-tag">转推</span>}
              {it.flags.isReply && <span className="x-tag">回复</span>}
              {it.flags.isQuote && <span className="x-tag">引用</span>}
              {it.countries.map((c) => (
                <span key={c.code} className="x-tag x-tag-geo" title="仅依据帖文正文识别，不代表发帖者所在地">◎ {c.name}</span>
              ))}
              {it.countryConfidence === "multiple" && <span className="x-tag x-tag-geo-note">正文提及多国</span>}
            </div>
            {it.countries.length > 0 && (
              <div className="x-geo-note">地理位置仅依据正文识别；发帖者所在地不参与定位。</div>
            )}

            <div className="x-card-foot">
              <span className="x-metrics" title="互动数据来自采集时供应商返回，可能随时间变化">
                赞 {scoreText(it.metrics.likes)} · 转 {scoreText(it.metrics.retweets)} · 阅 {fmtCount(it.metrics.views)}
                {it.ingestLagMs !== null && <> · {fmtLag(it.ingestLagMs)}</>}
              </span>
              <a
                className="x-link"
                href={it.url}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`在 X 查看 @${it.handle} 的原帖`}
              >
                查看 X 原帖 ↗
              </a>
            </div>
          </article>
        ))}
      </div>

      <div className="x-foot">
        独立 x.db 存储 · AI 摘要仅基于原帖，不代表新闻核验 · 采集或摘要失败不影响其他功能
      </div>
    </div>
  );
}