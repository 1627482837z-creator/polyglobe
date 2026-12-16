import { useRef, type KeyboardEvent } from "react";

export type Feed = "headlines" | "topics";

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

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    let next: Feed;
    switch (event.key) {
      case "Home": next = "headlines"; break;
      case "End": next = "topics"; break;
      case "ArrowLeft":
      case "ArrowRight": next = current === "headlines" ? "topics" : "headlines"; break;
      default: return;
    }
    event.preventDefault();
    onSelect(next);
    (next === "headlines" ? headlines : topics).current?.focus();
  }

  return (
    <div className="feed-tabs" role="tablist" aria-label="新闻与热点" onKeyDown={navigate}>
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
    </div>
  );
}
