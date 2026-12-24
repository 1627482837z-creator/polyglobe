import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { friendlyUrlParts } from "./xModel";

const URL_RE = /https?:\/\/[^\s<>"']+/g;

/** 纯文本安全渲染：保留换行与段落，URL 变为外链；显示友好域名，但 href/title/data-url 保留完整原始 URL。 */
export function LinkifiedText({ text }: { text: string }) {
  const nodes: ReactNode[] = [];
  let last = 0;
  let match: RegExpExecArray | null;
  URL_RE.lastIndex = 0;
  while ((match = URL_RE.exec(text)) !== null) {
    if (match.index > last) nodes.push(text.slice(last, match.index));
    let url = match[0];
    let suffix = "";
    while (/[.,;:!?)\]}，。；：！？、）》】]$/.test(url)) {
      suffix = url.slice(-1) + suffix;
      url = url.slice(0, -1);
    }
    if (/^https?:\/\//i.test(url)) {
      const { domain, path } = friendlyUrlParts(url);
      nodes.push(
        <a
          key={`url-${match.index}`}
          className="x-inline-link"
          href={url}
          title={url}
          data-url={url}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
        >
          <span className="x-link-domain">{domain}</span>
          {path && <span className="x-link-path">{path}</span>}
        </a>,
      );
    } else {
      nodes.push(url);
    }
    if (suffix) nodes.push(suffix);
    last = match.index + match[0].length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return <>{nodes}</>;
}

type ExpandableProps = {
  text: string;
  clampLines?: number;
  className?: string;
  clamp?: boolean;
};

/** 信息流长文折叠：默认 4 行，展开/收起只影响当前卡片。 */
export default function ExpandableXText({ text, clampLines = 4, className = "", clamp = true }: ExpandableProps) {
  const [expanded, setExpanded] = useState(false);
  const [measuredLong, setMeasuredLong] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (!clamp || expanded) return;
    const el = ref.current;
    if (!el) return;
    const check = () => {
      const overflow = el.scrollHeight > el.clientHeight + 1;
      setMeasuredLong(overflow);
    };
    check();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(check);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", check);
    return () => window.removeEventListener("resize", check);
  }, [clamp, expanded, text, clampLines]);

  // 只根据真实排版溢出决定是否显示展开按钮，避免宽屏下短文本被字符数阈值误判。
  const isLong = clamp && measuredLong;
  const collapsed = clamp && !expanded;
  const style = collapsed ? ({ "--x-clamp": clampLines } as CSSProperties) : undefined;

  return (
    <div className={`x-rich-wrap ${className}`.trim()}>
      <div ref={ref} className={`x-text${collapsed ? " is-clamped" : ""}${expanded ? " is-expanded" : ""}`} style={style}>
        <LinkifiedText text={text} />
      </div>
      {isLong && (
        <button
          type="button"
          className="x-more-btn"
          aria-expanded={expanded}
          onClick={(e) => {
            e.stopPropagation();
            setExpanded((v) => !v);
          }}
        >
          {expanded ? "收起" : "展开全文"}
        </button>
      )}
    </div>
  );
}