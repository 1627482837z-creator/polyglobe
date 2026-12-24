import { useState } from "react";
import XAvatar from "./XAvatar";
import type { XFeedAccount } from "./types";
import {
  X_CATEGORY_OPTIONS,
  formatRelativeTime,
  type XCategoryId,
  type XFilterState,
} from "./xModel";

export type XNavAccount = XFeedAccount & { count: number };

type Props = {
  accounts: XNavAccount[];
  filter: XFilterState;
  categoryCounts: Record<XCategoryId, number>;
  bookmarkCount: number;
  unreadTotal: number;
  lastSuccessAt: string | null;
  statusOk: boolean;
  onSelectCategory: (category: XCategoryId) => void;
  onSelectAccount: (handle: string) => void;
  onToggleBookmarks: () => void;
  onOpenFilter: () => void;
  onCloseNav: () => void;
};

/** 左栏：搜索与筛选入口、资讯分类、收藏入口、账号导航；窄屏时作为左侧抽屉内容。 */
export default function XWorkspaceNav({
  accounts,
  filter,
  categoryCounts,
  bookmarkCount,
  unreadTotal,
  lastSuccessAt,
  statusOk,
  onSelectCategory,
  onSelectAccount,
  onToggleBookmarks,
  onOpenFilter,
  onCloseNav,
}: Props) {
  const [showAllAccounts, setShowAllAccounts] = useState(false);
  const activeAccounts = accounts.filter((a) => a.count > 0);
  const zeroAccounts = accounts.filter((a) => a.count === 0);
  const shownAccounts = showAllAccounts ? accounts : activeAccounts;
  const hasQuickSelection = filter.category !== "all" || filter.handle !== "all" || filter.bookmarkedOnly;

  const pick = (fn: () => void) => {
    fn();
    onCloseNav();
  };

  return (
    <nav className="x-nav" aria-label="X 动态导航">
      <div className="x-nav-top">
        <div className="x-nav-kicker">探索</div>
        <h2 className="x-nav-title">阅读导航</h2>
      </div>

      <button
        type="button"
        className="x-nav-search-btn"
        onClick={() => pick(onOpenFilter)}
        aria-label="打开搜索与筛选"
      >
        <span className="x-nav-search-icon" aria-hidden="true">⌕</span>
        <span>搜索与筛选</span>
      </button>

      <section className="x-nav-section" aria-label="资讯分类">
        <div className="x-nav-label">资讯分类</div>
        <div className="x-nav-list">
          {X_CATEGORY_OPTIONS.map((opt) => {
            const active = !filter.bookmarkedOnly && filter.handle === "all" && filter.category === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                className={`x-cat x-nav-item${active ? " is-active" : ""}`}
                aria-pressed={active}
                title={`${opt.label}：${categoryCounts[opt.id]} 条`}
                onClick={() => pick(() => onSelectCategory(opt.id))}
              >
                <span className="x-nav-item-label">{opt.label}</span>
                <span className="x-nav-count">{categoryCounts[opt.id]}</span>
              </button>
            );
          })}
        </div>
      </section>

      <section className="x-nav-section" aria-label="收藏">
        <div className="x-nav-label">我的</div>
        <div className="x-nav-list">
          <button
            type="button"
            className={`x-nav-item x-nav-bookmarks${filter.bookmarkedOnly ? " is-active" : ""}`}
            aria-pressed={filter.bookmarkedOnly}
            onClick={() => pick(onToggleBookmarks)}
          >
            <span className="x-nav-item-icon" aria-hidden="true">{filter.bookmarkedOnly ? "★" : "☆"}</span>
            <span className="x-nav-item-label">收藏</span>
            <span className="x-nav-count">{bookmarkCount}</span>
          </button>
          <div className="x-nav-note">未读 {unreadTotal} 条 · 仅本机保存</div>
        </div>
      </section>

      <section className="x-nav-section x-nav-accounts" aria-label="账号导航">
        <div className="x-nav-label-row">
          <div className="x-nav-label">账号</div>
          {zeroAccounts.length > 0 && (
            <button
              type="button"
              className="x-nav-more"
              onClick={() => setShowAllAccounts((v) => !v)}
              aria-expanded={showAllAccounts}
            >
              {showAllAccounts ? "收起" : `全部 ${accounts.length}`}
            </button>
          )}
        </div>
        <div className="x-nav-list">
          {!hasQuickSelection && filter.handle === "all" && (
            <button
              type="button"
              className={`x-nav-item x-nav-account${filter.handle === "all" ? " is-active" : ""}`}
              aria-pressed={filter.handle === "all"}
              onClick={() => pick(() => onSelectAccount("all"))}
            >
              <span className="x-nav-account-badge" aria-hidden="true">◎</span>
              <span className="x-nav-account-text">
                <strong>全部账号</strong>
                <small>20 个监测信源</small>
              </span>
              <span className="x-nav-count">{categoryCounts.all}</span>
            </button>
          )}
          {shownAccounts.map((a) => {
            const active = filter.handle.toLowerCase() === a.handle.toLowerCase();
            return (
              <button
                key={a.handle}
                type="button"
                className={`x-nav-item x-nav-account${active ? " is-active" : ""}`}
                aria-pressed={active}
                onClick={() => pick(() => onSelectAccount(a.handle))}
                disabled={a.count === 0}
                title={a.name}
              >
                <XAvatar handle={a.handle} name={a.name} url={a.avatarUrl} size="sm" />
                <span className="x-nav-account-text">
                  <strong>{a.name}</strong>
                  <small>@{a.handle}</small>
                </span>
                <span className="x-nav-count">{a.count}</span>
              </button>
            );
          })}
          {activeAccounts.length === 0 && (
            <div className="x-nav-empty">当前快照暂无账号动态。</div>
          )}
        </div>
      </section>

      <footer className="x-nav-foot">
        <span className="x-nav-foot-status">
          <span className={`x-live-dot${statusOk ? " is-ok" : ""}`} aria-hidden="true" />
          {lastSuccessAt ? `更新于 ${formatRelativeTime(lastSuccessAt, Date.now())}` : "尚未成功采集"}
        </span>
        <span>独立 x.db 存储 · 不进入新闻正文库与 AI 精选</span>
      </footer>
    </nav>
  );
}