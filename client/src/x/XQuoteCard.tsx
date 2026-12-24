import XAvatar from "./XAvatar";
import XMediaGrid from "./XMedia";
import { formatCardDateTime } from "./xModel";
import { LinkifiedText } from "./XRichText";
import type { XQuotedPost } from "./types";

type Props = {
  quote: XQuotedPost;
  compact?: boolean;
};

/** 引用推文上下文：只展示原帖响应里真实携带的字段；没有则根本不渲染本组件。 */
export default function XQuoteCard({ quote, compact = false }: Props) {
  const handle = quote.handle?.trim() || "";
  const name = quote.authorName?.trim() || handle || "引用原帖";
  const media = Array.isArray(quote.media) ? quote.media : [];
  return (
    <blockquote className={`x-quote${compact ? " is-compact" : ""}`} data-quote-post-id={quote.postId ?? undefined}>
      <div className="x-quote-head">
        <XAvatar handle={handle} name={name} url={quote.avatarUrl} size="sm" />
        <div className="x-quote-identity">
          <div className="x-quote-name-line">
            <strong>{name}</strong>
            {quote.authorVerified && (
              <span className="x-verified" title="X 平台认证账号（不等于本站新闻核验）">认证</span>
            )}
          </div>
          <div className="x-quote-sub">
            {handle && <span>@{handle}</span>}
            {quote.createdAt && (
              <time dateTime={quote.createdAt} title={quote.createdAt}>{formatCardDateTime(quote.createdAt)}</time>
            )}
          </div>
        </div>
      </div>
      <div className="x-quote-text">
        <LinkifiedText text={quote.text} />
      </div>
      {media.length > 0 && <XMediaGrid media={media} variant="quote" />}
      {quote.url && (
        <a
          className="x-quote-link"
          href={quote.url}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
        >
          查看引用原帖 ↗
        </a>
      )}
    </blockquote>
  );
}