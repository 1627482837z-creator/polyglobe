/**
 * HTML 实体解码（服务端唯一入口，2026-12-10 文章详情页乱码修复时统一，
 * 2026-12-11 补全命名实体）。
 *
 * 根因（已实测）：央视/新华等站的正文里引号等是双重编码的
 * `&amp;ldquo;`，旧 article.ts 先解命名实体、后解 `&amp;`，所以
 * `&amp;` 解完变成的 `&ldquo;` 已经错过了命名实体那一步，最终
 * 正文里残留字面量 `&ldquo; &rdquo; &mdash; &hellip;`（截图同款）。
 *
 * 做法：循环解码直到稳定，上限 4 轮（覆盖单次/双重/三重编码，
 * 再多轮也没有意义，且防 `&amp;amp;amp;…` 这类恶意输入无限循环）。
 * 命名实体不再手维护小表（旧表只有约 45 个，&eacute; &agrave;
 * &szlig; &rarr; 等欧洲语言常见实体会原样残留成“乱码”），改用
 * linkedom 的 HTML 解析器按完整 HTML5 实体表解码：把文本转义
 * < > 后放进 <div> 取 textContent，实体由解析器解、字面标签
 * 不会被当成标签执行。数字实体先自解（无效码点丢弃，解析器
 * 对超范围数字实体会给替换符 �，不如丢弃干净）。
 *
 * 顺序陷阱（已核对）：`&amp;lt;` 解完会得到 `<`，但所有正文入口
 * 都是先 stripTags（去标签）再 decodeEntities，解出来的 `<` `>`
 * 不会被当成 HTML 标签；标题/alt 解出来后前端用 React 文本渲染，
 * 也不会被当成标签执行。不要把 decodeEntities 的结果再喂给
 * stripTags 或 innerHTML。
 */
import { parseHTML } from "linkedom";

function decodeNumeric(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n: string) => {
      const cp = Number(n);
      if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return "";
      try {
        return String.fromCodePoint(cp);
      } catch {
        return "";
      }
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n: string) => {
      const cp = parseInt(n, 16);
      if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return "";
      try {
        return String.fromCodePoint(cp);
      } catch {
        return "";
      }
    });
}

function decodeOnce(s: string): string {
  const noCdata = decodeNumeric(s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1"));
  if (!noCdata.includes("&")) return noCdata;
  // 转义字面 < >，只让解析器解实体，不把文本里的标签当 HTML 结构。
  const escaped = noCdata.replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const { document } = parseHTML(`<div>${escaped}</div>`);
  const text = document.querySelector("div")?.textContent ?? noCdata;
  // &nbsp; 等空格类实体统一成普通空格（与旧手维护表的行为一致）。
  return text.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ");
}

export const DECODE_MAX_ROUNDS = 4;

export function decodeEntities(s: string): string {
  let cur = s;
  for (let i = 0; i < DECODE_MAX_ROUNDS; i++) {
    const next = decodeOnce(cur);
    if (next === cur) return next;
    cur = next;
  }
  return cur;
}
