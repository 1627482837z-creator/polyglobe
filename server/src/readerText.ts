// Some cached feeds contain JSON escapes inside already parsed paragraph strings.
// Restrict decoding to Arabic prose. Never decode arbitrary markup or control codes.
export function normalizeReaderText(text: string): string {
  text = stripTemplateMarkers(text);
  if (!/(?:\\{1,2}u06[\da-f]{2}){3}/i.test(text)) return text;
  return text
    .replace(/\\{1,2}u[\da-f]{0,3}$/i, "…")
    .replace(/\\{1,2}u(06[\da-f]{2}|00ab|00bb|00a0|201[389acd]|2026)/gi,
      (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/<\\{1,2}\/p\s*>/gi, " ")
    .replace(/(?:\\{1,2}[rn])+/g, " ")
    .trim();
}

export function stripTemplateMarkers(text: string): string {
  return text.replace(/(?:<|&(?:amp;)?lt;)!--\s*\/?\s*(?:comp|for|it|if)\s*--(?:>|&(?:amp;)?gt;)/gi, "");
}

export function isMasryArticle(url: string): boolean {
  try {
    const u = new URL(url);
    return /^(?:www\.)?almasryalyoum\.com$/.test(u.hostname) && u.pathname.startsWith("/news/details/");
  } catch { return false; }
}

export function cleanReaderParagraphs(input: string[], url: string): string[] {
  const masry = isMasryArticle(url);
  const paragraphs = input.map(raw => {
    const p = normalizeReaderText(raw);
    // This publisher appends its related-links card to a single paragraph.
    // Never skip later paragraphs or match an ordinary mention in a sentence.
    if (!masry) return p;
    const marker = /(?:^|[.!؟…]\s+)أخبار\s+متعلقة(?:\s|:|$)/u.exec(p);
    if (!marker) return p;
    const rest = p.slice(marker.index + marker[0].length);
    // A flattened list may start with a numbered headline and have no separators.
    const numberedList = marker.index > 0 && /^\s*\p{Nd}+\s+/u.test(rest)
      && rest.trim().split(/\s+/).length >= 20 && !/[.!؟…]/u.test(rest);
    if (rest.trim() && !numberedList && !rest.includes("(تفاصيل)") && !rest.includes("..")) return p;
    return p.slice(0, marker.index + marker[0].indexOf("أخبار")).trimEnd();
  }).filter(p => p.trim().length > 0);
  // Some cached leads end partway through the next paragraph. Only remove
  // a verbatim duplicate after a sentence boundary; keep the complete paragraph.
  if (masry && paragraphs.length > 1 && paragraphs[0].endsWith("…")) {
    const lead = paragraphs[0].slice(0, -1);
    const next = paragraphs[1];
    const start = lead.lastIndexOf(next.slice(0, 40));
    if (start > 0 && lead.length - start >= 40 && /[.!؟]\s+$/u.test(lead.slice(0, start))
        && next.startsWith(lead.slice(start))) {
      paragraphs[0] = lead.slice(0, start).trimEnd();
    }
  }
  return paragraphs;
}
