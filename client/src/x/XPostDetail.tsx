import { useCallback, useEffect, useRef, useState } from "react";
import XAvatar from "./XAvatar";
import XMediaGrid from "./XMedia";
import XQuoteCard from "./XQuoteCard";
import { LinkifiedText } from "./XRichText";
import type { XFeedItem } from "./types";
import XPostTranslation from "./XPostTranslation";
import {
  formatFullDateTime,
  formatLag,
  formatMetricCount,
  formatMetricValue,
} from "./xModel";

type Props = {
  item: XFeedItem;
  targetLang: string;
  bookmarked: boolean;
  onToggleBookmark: (postId: string) => void;
  onBack: () => void;
};

/** 独立阅读器：完整原始正文、原比例媒体与引用、作者/双时间、收藏、已读、阅读进度。 */
export default function XPostDetail({ item, targetLang, bookmarked, onToggleBookmark, onBack }: Props) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const articleRef = useRef<HTMLElement | null>(null);
  const [progress, setProgress] = useState(0);
  const media = Array.isArray(item.media) ? item.media : [];
  const quote = item.quote ?? null;
  const lag = formatLag(item.ingestLagMs);

  const calcProgress = useCallback(() => {
    const el = rootRef.current;
    if (!el) return;
    const max = el.scrollHeight - el.clientHeight;
    const next = max <= 4 ? 100 : Math.min(100, Math.max(0, Math.round((el.scrollTop / max) * 100)));
    setProgress(next);
  }, []);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    setProgress(0);
    el.scrollTop = 0;
    calcProgress();
    el.addEventListener("scroll", calcProgress, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(calcProgress);
      ro.observe(el);
      if (articleRef.current) ro.observe(articleRef.current);
    }
    return () => {
      el.removeEventListener("scroll", calcProgress);
      ro?.disconnect();
    };
  }, [item.postId, calcProgress]);

  return (
    <div className="x-detail" ref={rootRef} data-post-id={item.postId} aria-label="X 原帖阅读器">
      <div className="x-detail-nav">
        <button type="button" className="x-back-btn" onClick={onBack} aria-label="返回动态列表">
          <span className="x-back-arrow" aria-hidden="true">←</span>
          <span className="x-back-mobile">返回列表</span>
          <span className="x-back-desktop">关闭阅读</span>
        </button>
        <div className="x-detail-nav-right">
          <span className="x-detail-read-state">已读</span>
          <span className="x-detail-progress-label" aria-live="off">阅读进度 {progress}%</span>
        </div>
        <div
          className="x-detail-progress-track"
          role="progressbar"
          aria-label="阅读进度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress}
        >
          <span style={{ width: `${progress}%` }} />
        </div>
      </div>

      <article className="x-detail-article" ref={articleRef}>
        <header className="x-detail-author">
          <XAvatar handle={item.handle} name={item.authorName} url={item.authorAvatarUrl} size="lg" />
          <div className="x-detail-identity">
            <div className="x-name-line">
              <strong className="x-author-name">{item.authorName ?? item.handle}</strong>
              {item.authorVerified && (
                <span className="x-verified" title="X 平台认证账号（不等于本站新闻核验）">认证</span>
              )}
            </div>
            <div className="x-sub-line">
              <span className="x-handle">@{item.handle}</span>
              <span className="x-sep" aria-hidden="true">·</span>
              <span className="x-tier">{item.tierLabel}</span>
            </div>
          </div>
        </header>

        <div className="x-detail-times">
          <div className="x-detail-time-item">
            <span className="x-detail-time-label">发布时间</span>
            <time dateTime={item.createdAt}>{formatFullDateTime(item.createdAt)}</time>
          </div>
          <div className="x-detail-time-item">
            <span className="x-detail-time-label">采集时间</span>
            <time dateTime={item.collectedAt}>{formatFullDateTime(item.collectedAt)}</time>
            {lag && <span className="x-detail-lag">{lag}</span>}
          </div>
        </div>

        <div className="x-text x-detail-text">
          <LinkifiedText text={item.text} />
        </div>

        {item.analysis && item.analysisState === "ready" ? (
          <section className="x-ai-summary x-ai-summary-detail" aria-label="AI 中文摘要">
            <div className="x-ai-heading">
              <span className="x-ai-label">AI 中文摘要</span>
              <span className="x-ai-meta">{item.analysis.nature} · 仅基于原帖 · 未独立核验</span>
            </div>
            <p className="x-ai-text">{item.analysis.summaryZh}</p>
            <p className="x-ai-basis"><span>原文依据</span>{item.analysis.basis}</p>
            <p className="x-ai-footnote">
              AI 生成内容，仅依据上方原帖，不代表事实核验，不替代原始正文。
            </p>
          </section>
        ) : (
          <p className="x-ai-state" aria-label="AI 中文摘要状态">
            {item.analysisState === "pending"
              ? "AI 中文摘要待后台处理 · 当前显示原始正文"
              : item.analysisState === "failed" ? "AI 中文摘要暂不可用 · 当前显示原始正文" : "AI 中文摘要暂未启用 · 当前显示原始正文"}
          </p>
        )}
        <XPostTranslation item={item} targetLang={targetLang} />

        {media.length > 0 && <XMediaGrid media={media} variant="detail" postUrl={item.url} />}
        {quote && <XQuoteCard quote={quote} />}

        <div className="x-tags">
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
        {item.countries.length > 0 && (
          <div className="x-geo-note">地理位置仅依据正文识别；发帖者所在地不参与定位。</div>
        )}

        <div className="x-detail-actions">
          <button
            type="button"
            className={`x-bookmark-btn${bookmarked ? " is-active" : ""}`}
            aria-pressed={bookmarked}
            onClick={() => onToggleBookmark(item.postId)}
          >
            <span aria-hidden="true">{bookmarked ? "★" : "☆"}</span> {bookmarked ? "已收藏" : "收藏"}
          </button>
          <a
            className="x-original-link"
            href={item.url}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`在 X 查看 @${item.handle} 的原帖`}
          >
            查看 X 原帖 <span aria-hidden="true">↗</span>
          </a>
        </div>

        <dl className="x-detail-metrics" aria-label="互动数据（采集时供应商返回）">
          <div><dt>赞</dt><dd>{formatMetricValue(item.metrics.likes)}</dd></div>
          <div><dt>转推</dt><dd>{formatMetricValue(item.metrics.retweets)}</dd></div>
          <div><dt>回复</dt><dd>{formatMetricValue(item.metrics.replies)}</dd></div>
          <div><dt>浏览</dt><dd>{formatMetricCount(item.metrics.views)}</dd></div>
        </dl>

        <p className="x-detail-disclaimer">
          本页为 X 独立数据源原帖，未经 POLYGLOBE 新闻核验，不进入新闻正文库与 AI 精选。原文、作者、发布时间与原帖链接均保留；AI 中文摘要仅基于原帖，不替代原始内容。
        </p>
      </article>
    </div>
  );
}