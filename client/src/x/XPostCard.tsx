import type { KeyboardEvent, MouseEvent } from "react";
import XAvatar from "./XAvatar";
import XMediaGrid from "./XMedia";
import XQuoteCard from "./XQuoteCard";
import ExpandableXText from "./XRichText";
import type { XFeedItem } from "./types";
import XPostTranslation from "./XPostTranslation";
import {
  formatCardDateTime,
  formatFullDateTime,
  formatMetricCount,
  formatMetricValue,
} from "./xModel";

type Props = {
  item: XFeedItem;
  targetLang: string;
  unread: boolean;
  bookmarked?: boolean;
  selected?: boolean;
  onOpen: (item: XFeedItem) => void;
  onToggleBookmark?: (postId: string) => void;
};

function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest("a, button, video, audio, input, select, textarea"));
}

export default function XPostCard({ item, targetLang, unread, bookmarked = false, selected = false, onOpen, onToggleBookmark }: Props) {
  const media = Array.isArray(item.media) ? item.media : [];
  const quote = item.quote ?? null;

  const handleClick = (e: MouseEvent<HTMLElement>) => {
    if (isInteractiveTarget(e.target)) return;
    onOpen(item);
  };
  const handleKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (isInteractiveTarget(e.target)) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onOpen(item);
    }
  };

  return (
    <article
      className={`x-card${unread ? " is-unread" : ""}${selected ? " is-selected" : ""}`}
      data-post-id={item.postId}
      data-handle={item.handle}
      data-unread={unread ? "true" : "false"}
      data-selected={selected ? "true" : "false"}
      tabIndex={0}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      aria-current={selected ? "true" : undefined}
      aria-label={`${unread ? "未读动态" : "动态"}，${item.authorName ?? item.handle}，${formatCardDateTime(item.createdAt)}，点击阅读详情`}
    >
      <header className="x-card-head">
        <XAvatar handle={item.handle} name={item.authorName} url={item.authorAvatarUrl} size="md" />
        <div className="x-identity">
          <div className="x-name-line">
            <strong className="x-author-name">{item.authorName ?? item.handle}</strong>
            {item.authorVerified && (
              <span className="x-verified" title="X 平台认证账号（不等于本站新闻核验）">认证</span>
            )}
          </div>
          <div className="x-sub-line">
            <span className="x-handle">@{item.handle}</span>
            <span className="x-sep" aria-hidden="true">·</span>
            <span className="x-tier" title={item.tierLabel}>{item.tierLabel}</span>
          </div>
        </div>
        <div className="x-card-times">
          <time className="x-time-pub" dateTime={item.createdAt} title={`发布时间 ${formatFullDateTime(item.createdAt)}`}>
            <span className="x-time-label">发布</span> {formatCardDateTime(item.createdAt)}
          </time>
          <time className="x-time-col" dateTime={item.collectedAt} title={`采集时间 ${formatFullDateTime(item.collectedAt)}`}>
            采集 {formatCardDateTime(item.collectedAt)}
          </time>
        </div>
      </header>

      <ExpandableXText text={item.text} clampLines={4} className="x-card-text-wrap" />

      {item.analysis && item.analysisState === "ready" ? (
        <section className="x-ai-summary x-ai-summary-card" aria-label="AI 中文摘要">
          <div className="x-ai-heading">
            <span className="x-ai-label">AI 中文摘要</span>
            <span className="x-ai-meta">{item.analysis.nature} · 仅基于原帖 · 未独立核验</span>
          </div>
          <p className="x-ai-text">{item.analysis.summaryZh}</p>
        </section>
      ) : (
        <p className="x-ai-state x-ai-state-card" aria-label="AI 中文摘要状态">
          AI 中文摘要 · {item.analysisState === "pending" ? "等待后台生成" : item.analysisState === "failed" ? "生成失败，保留原帖" : "暂未启用"}
        </p>
      )}
      <XPostTranslation item={item} targetLang={targetLang} />

      {media.length > 0 && <XMediaGrid media={media} variant="feed" />}
      {quote && <XQuoteCard quote={quote} compact />}

      <div className="x-tags">
        {unread && <span className="x-tag x-tag-unread">未读</span>}
        <span className="x-tag x-tag-unverified">未核验原帖</span>
        {item.flags.isRetweet && <span className="x-tag">转推</span>}
        {item.flags.isReply && <span className="x-tag">回复</span>}
        {item.flags.isQuote && <span className="x-tag">引用</span>}
        {item.countries.map((c) => (
          <span key={c.code} className="x-tag x-tag-geo" title="仅依据帖文正文识别，不代表发帖者所在地">
            ◎ {c.name}
          </span>
        ))}
        {item.countryConfidence === "multiple" && <span className="x-tag x-tag-geo-note">正文提及多国</span>}
      </div>

      <footer className="x-card-foot">
        <span className="x-metrics" title="互动数据来自采集时供应商返回，可能随时间变化">
          赞 {formatMetricValue(item.metrics.likes)} · 转 {formatMetricValue(item.metrics.retweets)} · 评 {formatMetricValue(item.metrics.replies)} · 阅 {formatMetricCount(item.metrics.views)}
        </span>
        <span className="x-card-actions">
          {bookmarked && <span className="x-bookmarked-hint">已收藏</span>}
          {onToggleBookmark && (
            <button
              type="button"
              className={`x-card-bookmark${bookmarked ? " is-active" : ""}`}
              aria-label={bookmarked ? "取消收藏" : "收藏动态"}
              aria-pressed={bookmarked}
              onClick={(e) => {
                e.stopPropagation();
                onToggleBookmark(item.postId);
              }}
            >
              <span aria-hidden="true">{bookmarked ? "★" : "☆"}</span>
            </button>
          )}
          <a
            className="x-link"
            href={item.url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            aria-label={`在 X 查看 @${item.handle} 的原帖`}
          >
            查看原帖 ↗
          </a>
        </span>
      </footer>
    </article>
  );
}