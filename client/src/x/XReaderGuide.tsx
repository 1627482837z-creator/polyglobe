import XAvatar from "./XAvatar";
import type { XFeedItem } from "./types";
import { formatCardDateTime } from "./xModel";

type Props = {
  items: XFeedItem[];
  visibleCount: number;
  totalStored: number;
  activeAccounts: number;
  configuredAccounts: number;
  hasFilters: boolean;
  onOpen: (item: XFeedItem) => void;
  onOpenFilter: () => void;
  onResetFilters: () => void;
};

/** 右栏未选中动态时的阅读引导：编辑式欢迎区 + 当前快照概览 + 最新原帖摘录入口。 */
export default function XReaderGuide({
  items,
  visibleCount,
  totalStored,
  activeAccounts,
  configuredAccounts,
  hasFilters,
  onOpen,
  onOpenFilter,
  onResetFilters,
}: Props) {
  const latest = items.slice(0, 3);
  return (
    <div className="x-reader-guide">
      <div className="x-guide-inner">
        <div className="x-kicker">X 实时动态 · 原帖阅读</div>
        <h2 className="x-guide-title">从时间线中<br />选择一条动态开始阅读</h2>
        <p className="x-guide-lead">
          原始正文、原比例图片与视频、引用上下文和原帖链接将在这里完整展开。
          认证徽标与新闻核验严格分开，所有动态保留“未核验原帖”标识。
        </p>

        <dl className="x-guide-stats">
          <div>
            <dt>当前视图</dt>
            <dd>{visibleCount}</dd>
            <span>条动态</span>
          </div>
          <div>
            <dt>快照库存</dt>
            <dd>{totalStored}</dd>
            <span>条已存</span>
          </div>
          <div>
            <dt>活跃账号</dt>
            <dd>{activeAccounts}</dd>
            <span>/ {configuredAccounts} 监测信源</span>
          </div>
        </dl>

        <div className="x-guide-latest">
          <div className="x-guide-section-head">
            <span className="x-guide-section-title">{hasFilters ? "当前筛选结果" : "最新原帖摘录"}</span>
            {hasFilters && (
              <button type="button" className="x-guide-link-btn" onClick={onResetFilters}>显示全部</button>
            )}
          </div>
          {latest.length === 0 ? (
            <div className="x-guide-empty">
              <p>当前筛选条件下没有可阅读的动态。</p>
              <button type="button" className="x-btn-outline" onClick={onOpenFilter}>打开搜索与筛选</button>
            </div>
          ) : (
            <ol className="x-guide-list">
              {latest.map((item, index) => (
                <li key={item.postId}>
                  <button type="button" className="x-guide-item" onClick={() => onOpen(item)}>
                    <span className="x-guide-index" aria-hidden="true">{String(index + 1).padStart(2, "0")}</span>
                    <span className="x-guide-item-body">
                      <span className="x-guide-item-meta">
                        <XAvatar handle={item.handle} name={item.authorName} url={item.authorAvatarUrl} size="sm" />
                        <strong>{item.authorName ?? item.handle}</strong>
                        <span>@{item.handle}</span>
                        <span aria-hidden="true">·</span>
                        <time dateTime={item.createdAt}>{formatCardDateTime(item.createdAt)}</time>
                      </span>
                      <span className="x-guide-item-text">{item.text}</span>
                    </span>
                    <span className="x-guide-item-arrow" aria-hidden="true">↗</span>
                  </button>
                </li>
              ))}
            </ol>
          )}
          <p className="x-guide-note">以上文字摘自原始正文，不生成标题；点选后右侧展开完整原帖。</p>
        </div>
      </div>
    </div>
  );
}