/**
 * HTML 实体解码（服务端唯一入口，2026-12-10 文章详情页乱码修复时统一）。
 *
 * 根因（已实测）：央视/新华等站的正文里引号等是双重编码的
 * `&amp;ldquo;`，旧 article.ts 先解命名实体、后解 `&amp;`，所以
 * `&amp;` 解完变成的 `&ldquo;` 已经错过了命名实体那一步，最终
 * 正文里残留字面量 `&ldquo; &rdquo; &mdash; &hellip;`（截图同款）。
 * rss.ts / directSources.ts / resolveUrl.ts 各有一份只会单次解码
 * 的副本，且没有 ldquo/rdquo/mdash 等命名实体，标题也会残留。
 *
 * 做法：循环解码直到稳定，上限 4 轮（覆盖单次/双重/三重编码，
 * 再多轮也没有意义，且防 `&amp;amp;amp;…` 这类恶意输入无限循环）。
 * 每轮先解 `&amp;` 再解命名实体/数字实体，所以双重编码一轮内
 * 就能解干净，三重编码靠第二轮。
 *
 * 顺序陷阱（已核对）：`&amp;lt;` 解完会得到 `<`，但所有正文入口
 * 都是先 stripTags（去标签）再 decodeEntities，解出来的 `<` `>`
 * 不会被当成 HTML 标签；标题/alt 解出来后前端用 React 文本渲染，
 * 也不会被当成标签执行。不要把 decodeEntities 的结果再喂给
 * stripTags 或 innerHTML。
 */
const NAMED: Record<string, string> = {
  nbsp: " ",
  emsp: " ",
  ensp: " ",
  thinsp: " ",
  ldquo: "\u201c",
  rdquo: "\u201d",
  lsquo: "\u2018",
  rsquo: "\u2019",
  sbquo: "\u201a",
  bdquo: "\u201e",
  laquo: "\u00ab",
  raquo: "\u00bb",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  middot: "\u00b7",
  times: "\u00d7",
  divide: "\u00f7",
  plusmn: "\u00b1",
  deg: "\u00b0",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  euro: "\u20ac",
  pound: "\u00a3",
  yen: "\u00a5",
  cent: "\u00a2",
  sect: "\u00a7",
  para: "\u00b6",
  dagger: "\u2020",
  Dagger: "\u2021",
  permil: "\u2030",
  prime: "\u2032",
  Prime: "\u2033",
  circ: "\u02c6",
  tilde: "\u02dc",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function decodeOnce(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    // &amp; 必须先解：双重编码 &amp;ldquo; 解完才露出 &ldquo;，
    // 同一轮里后面的命名实体替换才能接着把它解成 “。
    .replace(/&amp;/gi, "&")
    .replace(/&([a-zA-Z]+);/g, (_, name: string) => {
      if (name === "amp") return "&";
      if (name === "#39") return "'";
      return NAMED[name] ?? `&${name};`;
    })
    .replace(/&#39;/g, "'")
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
