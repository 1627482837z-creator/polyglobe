import { useEffect, useRef } from "react";
import type { XNavAccount } from "./XWorkspaceNav";
import {
  X_CATEGORY_OPTIONS,
  X_TIME_OPTIONS,
  countActiveFilters,
  type XCategoryId,
  type XFilterState,
} from "./xModel";

type Props = {
  open: boolean;
  filter: XFilterState;
  accounts: XNavAccount[];
  categoryCounts: Record<XCategoryId, number>;
  onChange: (patch: Partial<XFilterState>) => void;
  onReset: () => void;
  onClose: () => void;
};

/** 统一的搜索与筛选轻量抽屉：桌面右侧滑出，手机底部 sheet；不永久占用阅读空间。 */
export default function XFilterDrawer({ open, filter, accounts, categoryCounts, onChange, onReset, onClose }: Props) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const active = countActiveFilters(filter);

  useEffect(() => {
    if (!open) return undefined;
    const timer = window.setTimeout(() => inputRef.current?.focus(), 40);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose]);

  return (
    <div className="x-drawer-layer" hidden={!open}>
      <button type="button" className="x-drawer-backdrop" aria-label="关闭搜索与筛选" onClick={onClose} tabIndex={-1} />
      <aside
        id="x-filter-panel"
        className="x-filter-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="x-filter-title"
        hidden={!open}
      >
        <header className="x-filter-head">
          <div>
            <div className="x-filter-kicker">探索与筛选</div>
            <h2 id="x-filter-title">搜索与筛选</h2>
          </div>
          <button type="button" className="x-icon-btn" onClick={onClose} aria-label="关闭搜索与筛选">
            <span aria-hidden="true">✕</span>
          </button>
        </header>

        <div className="x-filter-body">
          <section className="x-filter-section">
            <label className="x-filter-label" htmlFor="x-search-input">搜索</label>
            <div className="x-search-field">
              <span className="x-search-icon" aria-hidden="true">⌕</span>
              <input
                ref={inputRef}
                id="x-search-input"
                type="search"
                className="x-search-input"
                value={filter.query}
                onChange={(e) => onChange({ query: e.target.value })}
                placeholder="搜索正文、账号、关键词…"
                aria-label="搜索 X 动态"
                autoComplete="off"
              />
              {filter.query && (
                <button type="button" className="x-search-clear" onClick={() => onChange({ query: "" })} aria-label="清除搜索">
                  清除
                </button>
              )}
            </div>
          </section>

          <section className="x-filter-section">
            <div className="x-filter-label">分类</div>
            <div className="x-filter-chips" role="group" aria-label="分类筛选">
              {X_CATEGORY_OPTIONS.map((opt) => {
                const selected = filter.category === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className={`x-chip${selected ? " is-active" : ""}`}
                    aria-pressed={selected}
                    onClick={() => onChange({ category: opt.id })}
                  >
                    {opt.label}
                    <span className="x-chip-count">{categoryCounts[opt.id]}</span>
                  </button>
                );
              })}
            </div>
          </section>

          <section className="x-filter-section">
            <label className="x-filter-label" htmlFor="x-account-select">账号</label>
            <div className="x-select-wrap">
              <select
                id="x-account-select"
                className="x-select"
                value={filter.handle}
                onChange={(e) => onChange({ handle: e.target.value })}
              >
                <option value="all">全部账号（20）</option>
                {accounts.map((a) => (
                  <option key={a.handle} value={a.handle} disabled={a.count === 0}>
                    {a.name} · @{a.handle}{a.count > 0 ? `（${a.count}）` : "（0）"}
                  </option>
                ))}
              </select>
            </div>
          </section>

          <section className="x-filter-section">
            <div className="x-filter-label">时间</div>
            <div className="x-filter-chips x-filter-time" role="group" aria-label="时间筛选">
              {X_TIME_OPTIONS.map((opt) => {
                const selected = filter.time === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className={`x-chip${selected ? " is-active" : ""}`}
                    aria-pressed={selected}
                    onClick={() => onChange({ time: opt.id })}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </section>

          <section className="x-filter-section">
            <div className="x-filter-label">阅读状态</div>
            <div className="x-filter-toggles">
              <button
                type="button"
                className={`x-filter-toggle${filter.unreadOnly ? " is-active" : ""}`}
                aria-pressed={filter.unreadOnly}
                onClick={() => onChange({ unreadOnly: !filter.unreadOnly })}
              >
                <span>
                  <strong>只看未读</strong>
                  <small>隐藏已在详情中打开过的动态</small>
                </span>
                <i className="x-switch" aria-hidden="true" />
              </button>
              <button
                type="button"
                className={`x-filter-toggle${filter.bookmarkedOnly ? " is-active" : ""}`}
                aria-pressed={filter.bookmarkedOnly}
                onClick={() => onChange({ bookmarkedOnly: !filter.bookmarkedOnly })}
              >
                <span>
                  <strong>仅看收藏</strong>
                  <small>只显示本机收藏的原帖</small>
                </span>
                <i className="x-switch" aria-hidden="true" />
              </button>
            </div>
          </section>
        </div>

        <footer className="x-filter-foot">
          <button type="button" className="x-btn-ghost" onClick={onReset} disabled={active === 0}>
            {active > 0 ? `重置筛选（${active}）` : "没有启用筛选"}
          </button>
          <button type="button" className="x-btn-primary" onClick={onClose}>完成</button>
        </footer>
      </aside>
    </div>
  );
}