import type { ReactNode } from "react";

/**
 * 阅读正文统一安全渲染（2026-12-14 HTML 清洗专项）。
 * 服务端已规范化为纯净段落；这里再做防御层：历史缓存或异常
 * 来源残留的标记用 DOMParser 解析后按白名单转 React 节点，
 * 永不 innerHTML 直出。strong/em/a/列表/引用保留结构，
 * script/iframe/事件属性/危险 URL 一律丢弃，未知标签展开文本。
 */
const DROP = new Set(["SCRIPT", "STYLE", "IFRAME", "NOSCRIPT", "TEMPLATE", "SVG", "FORM", "OBJECT", "EMBED"]);

function safeHref(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw, window.location.href);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

function renderNode(node: Node, key: string): ReactNode {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent;
  if (node.nodeType !== Node.ELEMENT_NODE) return null;
  const el = node as Element;
  const tag = el.tagName;
  if (DROP.has(tag)) return null;
  const kids = Array.from(el.childNodes).map((c, i) => renderNode(c, `${key}-${i}`));
  switch (tag) {
    case "STRONG":
    case "B":
      return <strong key={key}>{kids}</strong>;
    case "EM":
    case "I":
      return <em key={key}>{kids}</em>;
    case "BR":
      return <br key={key} />;
    case "A": {
      const href = safeHref(el.getAttribute("href"));
      return href ? (
        <a key={key} href={href} target="_blank" rel="noreferrer noopener">
          {kids}
        </a>
      ) : (
        <span key={key}>{kids}</span>
      );
    }
    case "UL":
      return <ul key={key} className="reader-list">{kids}</ul>;
    case "OL":
      return <ol key={key} className="reader-list">{kids}</ol>;
    case "LI":
      return <li key={key}>{kids}</li>;
    case "BLOCKQUOTE":
      return <blockquote key={key} className="reader-quote">{kids}</blockquote>;
    case "P":
    case "DIV":
    case "SECTION":
      return <span key={key}>{kids} </span>;
    default:
      return <span key={key}>{kids}</span>;
  }
}

function renderParagraph(p: string, i: number): ReactNode {
  if (!/<\/?[a-zA-Z][^>]*>|&lt;\/?[a-zA-Z]/.test(p)) return <p dir="auto" key={i}>{p}</p>;
  const html = /&lt;\/?[a-zA-Z]/.test(p) && !/<\/?[a-zA-Z][^>]*>/.test(p)
    ? p.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&")
    : p;
  const doc = new DOMParser().parseFromString(html, "text/html");
  const nodes = Array.from(doc.body.childNodes).map((c, j) => renderNode(c, `${i}-${j}`));
  return <p dir="auto" key={i}>{nodes}</p>;
}

export function ReaderBody({ paragraphs }: { paragraphs: string[] }) {
  return <>{paragraphs.map(renderParagraph)}</>;
}
