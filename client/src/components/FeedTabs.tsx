import { useRef, type KeyboardEvent } from "react";

export type Feed = "headlines" | "topics" | "x" | "ai" | "hot";

const FEED_ORDER: Feed[] = ["headlines", "topics", "x", "ai", "hot"];

interface FeedTabsProps {
  current: Feed;
  onSelect: (feed: Feed) => void;
  visibleCount: number;
  totalCount: number;
  topicCount?: number;
  /** AI 精选可用条数；undefined 表示当前不可用或不展示计数 */
  aiCount?: number;
  /** AI 热点聚合事件数；undefined 表示当前不可用或不展示计数 */
  hotCount?: number;
}

/** 同一窗口只有一个正在阅读的列表，方向键跟随焦点切换。 */
export function FeedTabs({ current, onSelect, visibleCount, totalCount, topicCount, aiCount, hotCount }: FeedTabsProps) {
  const headlines = useRef<HTMLButtonElement>(null);
  const topics = useRef<HTMLButtonElement>(null);
  const x = useRef<HTMLButtonElement>(null);
  const ai = useRef<HTMLButtonElement>(null);
  const hot = useRef<HTMLButtonElement>(null);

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
    const ref =
      next === "headlines" ? headlines :
      next === "topics" ? topics :
      next === "x" ? x :
      next === "ai" ? ai :
      hot;
    ref.current?.focus();
  }

  return (
    <div className="feed-tabs" role="tablist" aria-label="新闻、热点、X 动态与 AI" onKeyDown={navigate}>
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
      <button ref={ai} type="button" role="tab" id="ai-tab" aria-controls="ai-panel"
        aria-selected={current === "ai"} tabIndex={current === "ai" ? 0 : -1}
        onClick={() => onSelect("ai")}>
        AI 精选
        {aiCount !== undefined && <span className="feed-count">{aiCount}</span>}
      </button>
      <button ref={hot} type="button" role="tab" id="hot-tab" aria-controls="hot-panel"
        aria-selected={current === "hot"} tabIndex={current === "hot" ? 0 : -1}
        onClick={() => onSelect("hot")}>
        AI 热点
        {hotCount !== undefined && <span className="feed-count">{hotCount}</span>}
      </button>
    </div>
  );
}