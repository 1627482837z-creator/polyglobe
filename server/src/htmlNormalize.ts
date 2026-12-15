/**
 * 正文 HTML 统一规范化（2026-12-14 专项）。
 *
 * 根因：BioBioChile 等站 JSON-LD articleBody 内含真实 HTML
 * （<p>/<a>/<strong>/<span class="destacador">），结构化提取路径
 * 只做 decodeEntities 不去标签，段落带原始标签进入展示与翻译；
 * 翻译质量门拦下后回退的仍是带标签原文。实体编码的标记
 * （&lt;p&gt;）经 stripTags→decodeEntities 也会还原成字面标签。
 *
 * 本模块是正文进入段落契约前的唯一规范化入口：用 linkedom
 * 成熟 HTML Parser 解析（不用正则粗删），输出纯净文本段落：
 * 段落/换行/列表/引用结构以文本形态保留（• / 1. / > 前缀），
 * 链接保留文字（href 安全校验在前端渲染层），强调保留文字；
 * script/iframe/style 等危险节点整棵丢弃，未知标签展开保留文本。
 * 前端 ReaderBody 再做一层安全渲染，历史缓存里的残留标记
 * 也不会直出。原始正文不落库覆盖，诊断靠提取策略留痕。
 */
import { parseHTML } from "linkedom";
import { decodeEntities } from "./decodeEntities";
import { normalizeReaderText } from "./readerText";

const DROP_TAGS = new Set([
  "script", "style", "iframe", "noscript", "template", "svg", "form",
  "input", "button", "select", "textarea", "object", "embed", "link",
  "meta", "title", "head", "nav", "header", "footer", "aside",
]);
const BLOCK_TAGS = new Set([
  "p", "div", "section", "article", "main", "h1", "h2", "h3", "h4",
  "h5", "h6", "blockquote", "li", "tr", "figure", "figcaption",
]);

/** 是否含真实或实体编码的 HTML 标记（纯文本快速通道，避免无谓解析）。 */
export function containsMarkup(s: string): boolean {
  return /<\/?[a-zA-Z][^>]*>/.test(s) || /&lt;\/?[a-zA-Z][^&]*?&gt;/.test(s);
}

type NodeLike = {
  nodeType: number;
  tagName?: string;
  textContent?: string | null;
  childNodes?: ArrayLike<NodeLike>;
};

/** 把一棵 DOM 子树走成带段落边界的文本行。 */
function walk(node: NodeLike, lines: string[], ctx: { list?: "ul" | "ol"; index?: number; quote?: boolean }): void {
  if (node.nodeType === 3) {
    const t = String(node.textContent ?? "");
    if (t) lines[lines.length - 1] += t;
    return;
  }
  if (node.nodeType !== 1) return;
  const tag = String(node.tagName ?? "").toLowerCase();
  if (DROP_TAGS.has(tag)) return;
  if (tag === "br") {
    lines.push("");
    return;
  }
  if (tag === "img") return; // 图片走 images 通道，正文不留 alt 噪音
  const isBlock = BLOCK_TAGS.has(tag);
  if (isBlock && lines[lines.length - 1].trim()) lines.push("");
  const childCtx = { ...ctx };
  if (tag === "ul" || tag === "ol") {
    childCtx.list = tag;
    childCtx.index = 0;
  }
  if (tag === "blockquote") childCtx.quote = true;
  if (tag === "li") {
    if (ctx.list === "ol") {
      childCtx.index = (ctx.index ?? 0) + 1;
      lines[lines.length - 1] += `${childCtx.index}. `;
    } else {
      lines[lines.length - 1] += "• ";
    }
  }
  if (tag === "blockquote") lines[lines.length - 1] += "> ";
  const kids = node.childNodes ? Array.from(node.childNodes as ArrayLike<NodeLike>) : [];
  for (const k of kids) walk(k, lines, childCtx);
  if (tag === "li" && ctx.list === "ol") ctx.index = childCtx.index;
  if (isBlock && lines[lines.length - 1].trim()) lines.push("");
}

/**
 * HTML（或实体编码 HTML、或纯文本）→ 纯净文本段落。
 * 纯文本原样按行切分，不误处理数学符号等字面 < >。
 */
export function htmlToTextParagraphs(input: string): string[] {
  if (!input) return [];
  // Decode long escaped Arabic text before the existing paragraph length cap.
  if (input.includes("\\u06")) input = normalizeReaderText(input);
  if (!containsMarkup(input)) {
    // 纯文本保真：只解实体与去首尾，不折叠内部空白（回退原文逐字一致）。
    return input.split(/\n+/).map((x) => decodeEntities(x).trim()).filter(Boolean);
  }
  // 实体编码标记先解一层再解析；真实标记直接解析（解析器自解实体）。
  const html = /&lt;\/?[a-zA-Z]/.test(input) && !/<\/?[a-zA-Z][^>]*>/.test(input)
    ? decodeEntities(input)
    : input;
  let lines: string[] = [""];
  try {
    const { document } = parseHTML(`<body>${html}</body>`);
    const body = document.querySelector("body") as unknown as NodeLike | null;
    if (body) walk(body, lines, {});
  } catch {
    lines = [decodeEntities(html.replace(/<[^>]*>/g, " "))];
  }
  return lines
    .map((x) => decodeEntities(x).replace(/[ \t]+/g, " ").trim())
    .filter(Boolean);
}

/** 单段规范化：多段合并为一段（摘要/标题类单值字段用）。 */
export function normalizeHtmlText(input: string): string {
  return htmlToTextParagraphs(input).join(" ").replace(/\s+/g, " ").trim();
}

/** 段落数组规范化：逐段展开，保序。翻译输入与回退原文共用。 */
export function normalizeParagraphs(paragraphs: string[]): string[] {
  // 无标记段落逐字保留（翻译失败回退原文须与输入一致）。
  return paragraphs.flatMap((p) => (containsMarkup(p) ? htmlToTextParagraphs(p) : [p]));
}
