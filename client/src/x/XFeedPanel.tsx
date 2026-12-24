import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import "./x.css";
import XPostCard from "./XPostCard";
import XPostDetail from "./XPostDetail";
import XWorkspaceNav, { type XNavAccount } from "./XWorkspaceNav";
import XFilterDrawer from "./XFilterDrawer";
import XReaderGuide from "./XReaderGuide";
import type { XFeedItem, XFeedResponse, XStatus } from "./types";
import {
  DEFAULT_X_FILTER,
  X_BOOKMARK_STORAGE_KEY,
  X_READ_STORAGE_KEY,
  X_TIME_OPTIONS,
  categoryForHandle,
  categoryLabel,
  countActiveFilters,
  filterXItems,
  formatCardDateTime,
  groupXItemsByDate,
  loadStoredIdSet,
  saveStoredIdSet,
  type XCategoryId,
  type XFilterState,
} from "./xModel";

const STATUS_LABEL: Record<XStatus, string> = {
  ok: "实时运行中",
  degraded: "降级显示",
  paused: "已自动暂停",
  not_configured: "未配置 Key",
  unavailable: "暂不可用",
};

const PAGE_SIZE = 30;
const SUMMARY_REASON: Record<string,string> = {
  busy:"模型限流", budget:"AI 总预算暂满", x_share_budget:"X 摘要预算暂满",
  outage:"模型服务暂不可用", auth:"模型鉴权失败", refused:"模型拒绝处理",
  paused:"后台暂缓处理", unusable:"模型返回结果未通过校验", off:"摘要未启用",
  error:"后台处理异常", idle:"等待新任务", ok:"后台处理中", other:"模型请求失败",
};

function fmtStatusTime(iso: string | null | undefined): string {
  return iso ? formatCardDateTime(iso) : "—";
}

function fmtNumber(n: number | null | undefined, digits = 1): string {
  return n === null || n === undefined || !Number.isFinite(n) ? "—" : n.toFixed(digits);
}

export default function XFeedPanel({targetLang = "zh-Hans"}:{targetLang?:string}) {
  const [data, setData] = useState<XFeedResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [statusOpen, setStatusOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [filter, setFilter] = useState<XFilterState>(DEFAULT_X_FILTER);
  const [readIds, setReadIds] = useState<Set<string>>(() => loadStoredIdSet(X_READ_STORAGE_KEY));
  const [bookmarkIds, setBookmarkIds] = useState<Set<string>>(() => loadStoredIdSet(X_BOOKMARK_STORAGE_KEY));
  const [collapsedDays, setCollapsedDays] = useState<Set<string>>(new Set());
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [selectedPostId, setSelectedPostId] = useState<string | null>(null);
  const [selectedSnapshot, setSelectedSnapshot] = useState<XFeedItem | null>(null);
  const [workspaceTop, setWorkspaceTop] = useState(78);

  const listRef = useRef<HTMLDivElement | null>(null);
  const savedScrollRef = useRef(0);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await fetch("/api/x/feed?limit=150", { headers: { accept: "application/json" }, cache: "no-store" });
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

  // 桌面工作区铺在全局顶栏下方；手机 <600px 由 CSS 覆盖为 inset:0 全屏。
  useEffect(() => {
    const measure = () => {
      const topbar = document.querySelector(".topbar");
      const rect = topbar?.getBoundingClientRect();
      const bottom = rect && rect.height > 0 ? rect.bottom : 64;
      setWorkspaceTop(Math.max(0, Math.round(bottom + 10)));
    };
    measure();
    window.addEventListener("resize", measure);
    const topbar = document.querySelector(".topbar");
    let observer: ResizeObserver | null = null;
    if (topbar && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(measure);
      observer.observe(topbar);
    }
    return () => {
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, []);

  // 从窄屏“全球头条”抽屉进入 X 工作区时，等价点击应用抽屉遮罩将其关闭，
  // 避免 600–960px 顶部仍残留抽屉内容；不修改 App 路由与状态逻辑。
  useEffect(() => {
    document.querySelector<HTMLButtonElement>(".drawer-backdrop")?.click();
  }, []);

  useEffect(() => {
    if (!navOpen && !statusOpen) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setNavOpen(false);
        setStatusOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [navOpen, statusOpen]);

  const resetPaging = useCallback(() => {
    setVisibleCount(PAGE_SIZE);
    setCollapsedDays(new Set());
    if (listRef.current) listRef.current.scrollTop = 0;
  }, []);

  const updateFilter = useCallback((patch: Partial<XFilterState>) => {
    setFilter((prev) => ({ ...prev, ...patch }));
    resetPaging();
  }, [resetPaging]);

  const resetFilters = useCallback((closeDrawer: boolean) => {
    setFilter(DEFAULT_X_FILTER);
    resetPaging();
    setSelectedPostId(null);
    setSelectedSnapshot(null);
    if (closeDrawer) {
      setFilterOpen(false);
      setNavOpen(false);
    }
  }, [resetPaging]);

  const applyQuickFilter = useCallback((patch: Partial<XFilterState>) => {
    setFilter((prev) => ({ ...prev, ...patch }));
    resetPaging();
    setSelectedPostId(null);
    setSelectedSnapshot(null);
    setNavOpen(false);
    setStatusOpen(false);
  }, [resetPaging]);

  const selectCategory = useCallback((category: XCategoryId) => {
    applyQuickFilter({ category, handle: "all", bookmarkedOnly: false });
  }, [applyQuickFilter]);

  const selectAccount = useCallback((handle: string) => {
    if (handle === "all") applyQuickFilter({ handle: "all", category: "all", bookmarkedOnly: false });
    else applyQuickFilter({ handle, category: "all", bookmarkedOnly: false });
  }, [applyQuickFilter]);

  const toggleBookmarks = useCallback(() => {
    applyQuickFilter({ bookmarkedOnly: !filter.bookmarkedOnly, category: "all", handle: "all" });
  }, [applyQuickFilter, filter.bookmarkedOnly]);

  const markRead = useCallback((postId: string) => {
    setReadIds((prev) => {
      if (prev.has(postId)) return prev;
      const next = new Set(prev);
      next.add(postId);
      saveStoredIdSet(X_READ_STORAGE_KEY, next);
      return next;
    });
  }, []);

  const toggleBookmark = useCallback((postId: string) => {
    setBookmarkIds((prev) => {
      const next = new Set(prev);
      if (next.has(postId)) next.delete(postId);
      else next.add(postId);
      saveStoredIdSet(X_BOOKMARK_STORAGE_KEY, next);
      return next;
    });
  }, []);

  const openDetail = useCallback((item: XFeedItem) => {
    savedScrollRef.current = listRef.current?.scrollTop ?? 0;
    setSelectedSnapshot(item);
    setSelectedPostId(item.postId);
    markRead(item.postId);
    setNavOpen(false);
    setStatusOpen(false);
    setFilterOpen(false);
  }, [markRead]);

  const backToList = useCallback(() => {
    setSelectedPostId(null);
    const restore = () => {
      const el = listRef.current;
      if (el) el.scrollTop = savedScrollRef.current;
    };
    // 手机单栏从 display:none 恢复列表时，首帧布局高度可能尚未稳定为完整列表高度，
    // 会导致 scrollTop 被临时上限截断；下一帧再恢复一次，确保全量加载后也能回到原位置。
    window.requestAnimationFrame(() => {
      restore();
      window.requestAnimationFrame(restore);
    });
    // 单栏列表从 display:none 恢复时浏览器可能延迟一拍才给出最终 scrollHeight，补一次定时恢复兜底。
    window.setTimeout(restore, 60);
  }, []);

  // 返回列表时恢复进入详情前的滚动位置；列表 DOM 在详情期间保持挂载，展开状态不丢失。
  useLayoutEffect(() => {
    if (selectedPostId === null && listRef.current) {
      listRef.current.scrollTop = savedScrollRef.current;
    }
  }, [selectedPostId]);

  // 只做本地导航：切换到现有全球头条 tab 并关闭移动端抽屉；不改 App 路由代码。
  const exitWorkspace = useCallback(() => {
    const headlines = document.getElementById("headlines-tab") as HTMLButtonElement | null;
    if (!headlines) return;
    headlines.click();
    window.setTimeout(() => {
      const closeDrawer = document.querySelector('button[aria-label="关闭全球头条流"]') as HTMLButtonElement | null;
      closeDrawer?.click();
    }, 80);
  }, []);

  const openFilterDrawer = useCallback(() => {
    setNavOpen(false);
    setStatusOpen(false);
    setFilterOpen(true);
  }, []);

  const closeFilterDrawer = useCallback(() => setFilterOpen(false), []);

  const accounts = useMemo<XNavAccount[]>(() => {
    if (!data) return [];
    const counts = new Map<string, number>();
    for (const it of data.items) counts.set(it.handle.toLowerCase(), (counts.get(it.handle.toLowerCase()) ?? 0) + 1);
    return data.accounts
      .map((a) => ({ ...a, count: counts.get(a.handle.toLowerCase()) ?? 0 }))
      .sort((a, b) => b.count - a.count || a.handle.localeCompare(b.handle));
  }, [data]);

  const unreadTotal = useMemo(() => {
    if (!data) return 0;
    return data.items.reduce((n, it) => n + (readIds.has(it.postId) ? 0 : 1), 0);
  }, [data, readIds]);

  const filtered = useMemo(() => {
    if (!data) return [];
    return filterXItems(data.items, filter, readIds, Date.now(), bookmarkIds);
  }, [data, filter, readIds, bookmarkIds]);

  const categoryCounts = useMemo(() => {
    const counts: Record<XCategoryId, number> = { all: 0, international: 0, tech: 0, ai: 0, other: 0 };
    if (!data) return counts;
    const baseFilter: XFilterState = { ...filter, category: "all", handle: "all", bookmarkedOnly: false };
    const base = filterXItems(data.items, baseFilter, readIds, Date.now());
    counts.all = base.length;
    for (const it of base) counts[categoryForHandle(it.handle)]++;
    return counts;
  }, [data, filter, readIds]);

  const bookmarkCount = useMemo(() => {
    if (!data) return 0;
    return data.items.reduce((n, it) => n + (bookmarkIds.has(it.postId) ? 1 : 0), 0);
  }, [data, bookmarkIds]);

  const activeAccounts = useMemo(() => accounts.filter((a) => a.count > 0).length, [accounts]);
  const visibleItems = useMemo(() => filtered.slice(0, visibleCount), [filtered, visibleCount]);
  const groups = useMemo(() => groupXItemsByDate(visibleItems, Date.now()), [visibleItems]);

  const selectedPost = useMemo(() => {
    if (!selectedPostId) return null;
    return data?.items.find((it) => it.postId === selectedPostId) ?? selectedSnapshot;
  }, [data, selectedPostId, selectedSnapshot]);

  const activeFilters = countActiveFilters(filter);
  const statusClass = data ? `x-status x-status-${data.status}` : "";
  const showStatusBanner = Boolean(data?.reason && data.status !== "ok");
  const providerLabel = data?.provider === "twexapi" ? "TwexAPI" : "XDataAPI";

  const viewTitle = useMemo(() => {
    if (filter.bookmarkedOnly) return "我的收藏";
    if (filter.handle !== "all") {
      const account = accounts.find((a) => a.handle.toLowerCase() === filter.handle.toLowerCase());
      return account?.name ?? `@${filter.handle}`;
    }
    if (filter.category !== "all") return categoryLabel(filter.category);
    return "最新动态";
  }, [accounts, filter.bookmarkedOnly, filter.category, filter.handle]);

  const filterChips = useMemo(() => {
    const chips: { key: string; label: string; patch: Partial<XFilterState> }[] = [];
    if (filter.query.trim()) chips.push({ key: "query", label: `搜索 “${filter.query.trim()}”`, patch: { query: "" } });
    if (filter.category !== "all") chips.push({ key: "category", label: categoryLabel(filter.category), patch: { category: "all" } });
    if (filter.handle !== "all") chips.push({ key: "handle", label: `@${filter.handle}`, patch: { handle: "all" } });
    if (filter.time !== "all") {
      const opt = X_TIME_OPTIONS.find((o) => o.id === filter.time);
      chips.push({ key: "time", label: opt?.label ?? filter.time, patch: { time: "all" } });
    }
    if (filter.unreadOnly) chips.push({ key: "unread", label: "只看未读", patch: { unreadOnly: false } });
    if (filter.bookmarkedOnly) chips.push({ key: "bookmarked", label: "仅看收藏", patch: { bookmarkedOnly: false } });
    return chips;
  }, [filter]);

  const emptyMessage = !data
    ? ""
    : data.items.length === 0
      ? data.status === "not_configured"
        ? "X 采集尚未配置所选供应商的 API Key；配置密钥后，后台采集会按设定间隔自动拉取。"
        : data.status === "paused"
          ? "采集当前处于暂停状态，已有原帖仍可查看；预算窗口恢复或凭证修复后会自动继续。"
          : "已连接 X，等待后台首轮采集完成（自动定时运行，不在页面请求中调用 API）。"
      : filter.bookmarkedOnly && bookmarkCount === 0
        ? "还没有收藏任何动态。在卡片或详情中点击收藏，稍后可以从这里回看。"
        : "没有符合当前筛选条件的动态。";

  const toggleDay = (key: string) => {
    setCollapsedDays((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const wsStyle = { "--x-workspace-top": `${workspaceTop}px` } as CSSProperties;

  if (typeof document === "undefined") return null;

  if (loading && !data) {
    return createPortal(
      <div className="x-feed x-workspace x-workspace-loading" style={wsStyle} aria-busy="true">
        <div className="x-empty">
          <span className="x-spinner" aria-hidden="true" />
          正在读取 X 实时动态…
        </div>
      </div>,
      document.body,
    );
  }

  if (!data) {
    return createPortal(
      <div className="x-feed x-workspace x-workspace-loading" style={wsStyle}>
        <div className="x-empty" role="status">
          X 动态暂时无法加载{error ? `（${error}）` : ""}，其他新闻与地球功能不受影响。
          <button type="button" className="x-mini-btn" onClick={() => void load(false)}>重试</button>
        </div>
      </div>,
      document.body,
    );
  }

  const workspace = (
    <div
      className={`x-feed x-workspace${navOpen ? " nav-open" : ""}${selectedPost ? " has-selection" : ""}`}
      style={wsStyle}
      data-x-view={selectedPost ? "detail" : "list"}
    >
      <header className="x-chrome">
        <div className="x-chrome-left">
          <button
            type="button"
            className="x-exit-btn"
            onClick={exitWorkspace}
            aria-label="退出 X 阅读工作区，返回全球视图"
            title="返回全球视图"
          >
            <span aria-hidden="true">←</span>
            <span className="x-chrome-btn-label">全球视图</span>
          </button>
          <div className="x-chrome-brand">
            <span className="x-chrome-x" aria-hidden="true">X</span>
            <div className="x-chrome-brand-text">
              <span className="x-chrome-title">实时动态</span>
              <span className="x-chrome-sub">独立数据源 · 原帖未核验</span>
            </div>
          </div>
        </div>
        <div className="x-chrome-right">
          <button
            type="button"
            className="x-chrome-btn x-nav-trigger"
            onClick={() => { setStatusOpen(false); setNavOpen((v) => !v); }}
            aria-expanded={navOpen}
            aria-label="打开导航"
          >
            <span aria-hidden="true">☰</span>
            <span className="x-chrome-btn-label">导航</span>
          </button>
          <button
            type="button"
            className={`x-chrome-status x-status-toggle ${statusClass}`}
            title={data.reason ?? "后台按既定间隔采集，页面仅读取已存数据"}
            aria-expanded={statusOpen}
            aria-controls="x-collection-status"
            onClick={() => { setNavOpen(false); setFilterOpen(false); setStatusOpen((v) => !v); }}
          >
            <span className={`x-live-dot${data.status === "ok" ? " is-ok" : ""}`} aria-hidden="true" />
            <span>{STATUS_LABEL[data.status]}</span>
          </button>
          <button
            type="button"
            className="x-chrome-btn x-refresh"
            disabled={refreshing}
            onClick={() => { setRefreshing(true); void load(true); }}
            aria-label="刷新 X 动态（仅读取已存数据，不触发采集）"
          >
            <span aria-hidden="true">↻</span>
            <span className="x-chrome-btn-label">{refreshing ? "读取中" : "刷新"}</span>
          </button>
          <button
            type="button"
            className={`x-chrome-btn x-filter-trigger${activeFilters > 0 ? " is-active" : ""}`}
            aria-expanded={filterOpen}
            aria-controls="x-filter-panel"
            aria-label="打开搜索与筛选"
            onClick={openFilterDrawer}
          >
            <span aria-hidden="true">⌕</span>
            <span className="x-chrome-btn-label">搜索与筛选</span>
            {activeFilters > 0 && <span className="x-filter-badge">{activeFilters}</span>}
          </button>
        </div>
      </header>

      {(showStatusBanner || error) && (
        <div className="x-notice-stack">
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
        </div>
      )}

      <div className="x-workspace-grid">
        <XWorkspaceNav
          accounts={accounts}
          filter={filter}
          categoryCounts={categoryCounts}
          bookmarkCount={bookmarkCount}
          unreadTotal={unreadTotal}
          lastSuccessAt={data.lastSuccessAt}
          statusOk={data.status === "ok"}
          onSelectCategory={selectCategory}
          onSelectAccount={selectAccount}
          onToggleBookmarks={toggleBookmarks}
          onOpenFilter={openFilterDrawer}
          onCloseNav={() => setNavOpen(false)}
        />
        <button
          type="button"
          className="x-nav-backdrop"
          aria-label="关闭导航"
          tabIndex={navOpen ? 0 : -1}
          onClick={() => setNavOpen(false)}
        />

        <section className="x-list-col" aria-label="X 动态列表">
          <header className="x-list-head">
            <div className="x-list-head-top">
              <div>
                <div className="x-kicker">X 实时动态 · 独立数据源</div>
                <h1 className="x-list-title">{viewTitle}</h1>
              </div>
              <div className="x-list-head-meta">
                <span>{filtered.length} 条</span>
                <span>未读 {unreadTotal}</span>
                <span>近 48h {data.counts.recentStored}</span>
              </div>
            </div>
            {filterChips.length > 0 && (
              <div className="x-active-filters" aria-label="当前筛选">
                {filterChips.map((chip) => (
                  <button
                    key={chip.key}
                    type="button"
                    className="x-active-chip"
                    onClick={() => updateFilter(chip.patch)}
                    aria-label={`移除筛选：${chip.label}`}
                  >
                    {chip.label} <span aria-hidden="true">×</span>
                  </button>
                ))}
                <button type="button" className="x-active-clear" onClick={() => resetFilters(true)}>清除全部</button>
              </div>
            )}
          </header>

          <div className="x-list" ref={listRef} role="feed" aria-busy={refreshing} aria-label="X 动态时间线">
            {filtered.length === 0 && (
              <div className="x-empty" role="status">
                <p>{emptyMessage}</p>
                {activeFilters > 0 && data.items.length > 0 && (
                  <button type="button" className="x-btn-outline" onClick={() => resetFilters(true)}>重置筛选</button>
                )}
              </div>
            )}

            {groups.map((group) => {
              const collapsed = collapsedDays.has(group.key);
              return (
                <section key={group.key} className="x-day-group" data-day={group.key} aria-label={`${group.title} ${group.subtitle}，${group.items.length} 条`}>
                  <button
                    type="button"
                    className="x-day-head"
                    aria-expanded={!collapsed}
                    onClick={() => toggleDay(group.key)}
                  >
                    <span className="x-day-title">{group.title}</span>
                    <span className="x-day-sub">{group.subtitle}</span>
                    <span className="x-day-count">{group.items.length} 条</span>
                    <span className="x-day-chevron" aria-hidden="true">{collapsed ? "＋" : "−"}</span>
                  </button>
                  {!collapsed && group.items.map((it) => (
                    <XPostCard
                      key={it.postId}
                      item={it}
                      targetLang={targetLang}
                      unread={!readIds.has(it.postId)}
                      bookmarked={bookmarkIds.has(it.postId)}
                      selected={selectedPostId === it.postId}
                      onOpen={openDetail}
                      onToggleBookmark={toggleBookmark}
                    />
                  ))}
                </section>
              );
            })}

            {visibleItems.length < filtered.length && (
              <div className="x-load-more-wrap">
                <button
                  type="button"
                  className="x-load-more"
                  onClick={() => setVisibleCount((c) => c + PAGE_SIZE)}
                >
                  加载更多动态（还有 {filtered.length - visibleItems.length} 条）
                </button>
              </div>
            )}
          </div>

          <footer className="x-foot">
            <span>独立 x.db 存储 · AI 摘要与全文翻译均不代表新闻核验</span>
            {data.summaryWorker && <span> · AI 摘要：{SUMMARY_REASON[data.summaryWorker.reason] ?? "等待后台处理"}{data.summaryWorker.accepted>0 ? `（最近生成 ${data.summaryWorker.accepted} 条）` : ""}</span>}
          </footer>
        </section>

        <section className="x-reader-col" aria-label="原帖阅读器">
          {selectedPost ? (
            <XPostDetail
              key={selectedPost.postId}
              item={selectedPost}
              targetLang={targetLang}
              bookmarked={bookmarkIds.has(selectedPost.postId)}
              onToggleBookmark={toggleBookmark}
              onBack={backToList}
            />
          ) : (
            <XReaderGuide
              items={filtered}
              visibleCount={filtered.length}
              totalStored={data.counts.totalStored}
              activeAccounts={activeAccounts}
              configuredAccounts={data.accounts.length}
              hasFilters={activeFilters > 0}
              onOpen={openDetail}
              onOpenFilter={openFilterDrawer}
              onResetFilters={() => resetFilters(true)}
            />
          )}
        </section>
      </div>

      <div id="x-collection-status" className="x-status-panel" hidden={!statusOpen} role="region" aria-label="X 采集状态">
        <div className="x-status-panel-head">
          <strong>采集状态</strong>
          <button type="button" className="x-icon-btn" onClick={() => setStatusOpen(false)} aria-label="关闭采集状态">
            <span aria-hidden="true">✕</span>
          </button>
        </div>
        <div className="x-status-grid">
          <div><span>运行状态</span><b>{STATUS_LABEL[data.status]}</b></div>
          <div><span>供应商</span><b>{providerLabel}</b></div>
          <div><span>最近成功</span><b>{fmtStatusTime(data.lastSuccessAt)}</b></div>
          <div><span>最近尝试</span><b>{fmtStatusTime(data.lastAttemptAt)}</b></div>
          <div><span>下次采集</span><b>{fmtStatusTime(data.nextPollAt)}</b></div>
          <div><span>采集间隔</span><b>每 {Math.round(data.intervalMs / 60_000)} 分钟</b></div>
          <div><span>历史采集数量</span><b>{data.counts.totalStored} 条（近 48h {data.counts.recentStored}）</b></div>
          <div><span>当前返回</span><b>{data.counts.shown} 条</b></div>
          <div><span>API 额度（24h）</span><b>{fmtNumber(data.budget.dailySpent)} / {data.budget.dailyCap} · 余 {fmtNumber(data.budget.dailyRemaining)}</b></div>
          <div><span>API 余额</span><b>{fmtNumber(data.budget.balance)}（保护线 {data.budget.balanceFloor}）</b></div>
          <div><span>空轮询（24h）</span><b>{data.budget.emptyCallsLast24h} / {data.budget.emptyLimit}</b></div>
          <div><span>累计用量</span><b>{fmtNumber(data.budget.totalSpent)}</b></div>
          <div><span>预留 / 冻结</span><b>占用 {fmtNumber(data.budget.heldTotal)} · 冻结 {data.budget.frozenHolds} · 待结算 {fmtNumber(data.budget.pendingHolds)}</b></div>
          <div className={data.lastError ? "is-error" : ""}><span>最近错误</span><b>{data.lastError ?? "无"}</b></div>
        </div>
        <p className="x-status-disclaimer">{data.disclaimer}</p>
      </div>

      <XFilterDrawer
        open={filterOpen}
        filter={filter}
        accounts={accounts}
        categoryCounts={categoryCounts}
        onChange={updateFilter}
        onReset={() => resetFilters(false)}
        onClose={closeFilterDrawer}
      />
    </div>
  );

  return createPortal(workspace, document.body);
}