import { useRef, type KeyboardEvent } from "react";

export type Feed = "headlines" | "topics" | "x";

const FEED_ORDER: Feed[] = ["headlines", "topics", "x"];

interface FeedTabsProps {
  current: Feed;
  onSelect: (feed: Feed) => void;
  visibleCount: number;
  totalCount: number;
  topicCount?: number;
}

/** 同一窗口只有一个正在阅读的列表，方向键跟随焦点切换。 */
export function FeedTabs({ current, onSelect, visibleCount, totalCount, topicCount }: FeedTabsProps) {
  const headlines = useRef<HTMLButtonElement>(null);
  const topics = useRef<HTMLButtonElement>(null);
  const x = useRef<HTMLButtonElement>(null);

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    let next: Feed;
    const idx = FEED_ORDER.indexOf(current);
    switch (event.key) {
      case "Home": next = FEED_ORDER[0]!; break;
      case "End": next = FEED_ORDER[FEED_ORDER.length - 1]!; break;
      case "ArrowLeft": next = FEED_ORDER[(idx - 1 + FEED_ORDER.length) % FEED_ORDER.length]!; break;
      case "ArrowRight": next = FEED_ORDER[(idx + 1) % FEED_ORDER.length]!; break;
      default: return;
    }
    event.preventDefault();
    onSelect(next);
    const ref = next === "headlines" ? headlines : next === "topics" ? topics : x;
    ref.current?.focus();
  }

  return (
    <div className="feed-tabs" role="tablist" aria-label="新闻、热点与 X 动态" onKeyDown={navigate}>
      <button ref={headlines} type="button" role="tab" id="headlines-tab" aria-controls="headlines-panel"
        aria-selected={current === "headlines"} tabIndex={current === "headlines" ? 0 : -1}
        onClick={() => onSelect("headlines")}>
        全球头条
        <span className="feed-count" aria-label={`筛后 ${visibleCount} 篇，共 ${totalCount} 篇`}>
          {visibleCount === totalCount ? totalCount : `${visibleCount}/${totalCount}`}
        </span>
      </button>
      <button ref={topics} type="button" role="tab" id="topics-tab" aria-controls="topics-panel"
        aria-selected={current === "topics"} tabIndex={current === "topics" ? 0 : -1}
        onClick={() => onSelect("topics")}>
        热点发现
        {topicCount !== undefined && <span className="feed-count">{topicCount}</span>}
      </button>
      <button ref={x} type="button" role="tab" id="x-tab" aria-controls="x-panel"
        aria-selected={current === "x"} tabIndex={current === "x" ? 0 : -1}
        onClick={() => onSelect("x")}>
        X 动态
      </button>
    </div>
  );
}