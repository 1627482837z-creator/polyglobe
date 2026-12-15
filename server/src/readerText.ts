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
  // Match only known framework delimiters. Never decode the surrounding text.
  return text.replace(/(?:<|&(?:amp;){0,3}(?:lt|#0*60|#x0*3c);)!--(?:\s*(?:\/\s*)?(?:comp|for|it|if)|\s*HTML_TAG_(?:START|END))?\s*--(?:>|&(?:amp;){0,3}(?:gt|#0*62|#x0*3e);)/gi, "");
}

function cleanYahooLead(lead: string, url: string): string {
  if (!/^https?:\/\/finance\.yahoo\.com\//i.test(url)) return lead;
  // Only remove a flattened header when the headline matches the article slug
  // and author, timestamp and reading time are all present.
  const header = /^(.{12,220}?)\s+·\s+[^·]{1,90}?\s+(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\w*,?\s+.{1,100}?\b20\d\d\b.{0,50}?\s+\d{1,3}\s+min read\s+/iu.exec(lead);
  if (!header) return lead;
  const prefix = header[1].toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const slug = url.split(/[?#]/)[0].split("/").pop()!.replace(/-\d+\.html$/, "");
  return slug.length >= 15 && prefix.startsWith(slug + "-") && lead.length > header[0].length
    ? lead.slice(header[0].length) : lead;
}

export function isMasryArticle(url: string): boolean {
  try {
    const u = new URL(url);
    return /^(?:www\.)?almasryalyoum\.com$/.test(u.hostname) && u.pathname.startsWith("/news/details/");
  } catch { return false; }
}

// Al Masry sometimes flattens a serialized article into the lead, followed
// by the same text in separate paragraphs. The JSON tail can be truncated.
function unpackMasryLead(paragraphs: string[]): string[] {
  const first = paragraphs[0];
  const boundary = /\\{0,3}",\s*\\{0,3}"article_custom_fields\\{0,3}"\s*:\s*\\{0,3}"?\{/.exec(first);
  if (!boundary || !/"seo_meta_(?:keywords|description2|title)\\{0,8}"\s*:/.test(first.slice(boundary.index))) {
    return paragraphs;
  }
  const blocks = first.slice(0, boundary.index).split(/<\\{1,3}\/(?:h[1-6]|ol|ul|p)>/i)
    .map(s => s.trim()).filter(Boolean);
  const rest = paragraphs.slice(1);
  const body = blocks.join(" ");
  if (rest.length < 2 || !body) return [...blocks, ...rest];

  // Rebuild only on an exact ordered match. Retain all intervening prose
  // and subheadings, even when they have no separate paragraph of their own.
  const result: string[] = [];
  let cursor = 0;
  for (const paragraph of rest) {
    const start = body.indexOf(paragraph, cursor);
    if (start < 0) return [...blocks, ...rest];
    const gap = body.slice(cursor, start).trim();
    if (gap) result.push(gap);
    result.push(paragraph);
    cursor = start + paragraph.length;
  }
  const tail = body.slice(cursor).trim();
  if (tail) result.push(tail);
  return result;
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
  if (!masry || !paragraphs.length) {
    if (paragraphs.length) paragraphs[0] = cleanYahooLead(paragraphs[0], url);
    return paragraphs;
  }
  // Some cached leads end partway through the next paragraph. Only remove
  // a verbatim duplicate after a sentence boundary; keep the complete paragraph.
  if (paragraphs.length > 1 && paragraphs[0].endsWith("…")) {
    const lead = paragraphs[0].slice(0, -1);
    const next = paragraphs[1];
    const start = lead.lastIndexOf(next.slice(0, 40));
    if (start > 0 && lead.length - start >= 40 && /[.!؟]\s+$/u.test(lead.slice(0, start))
        && next.startsWith(lead.slice(start))) {
      paragraphs[0] = lead.slice(0, start).trimEnd();
    }
  }
  return unpackMasryLead(paragraphs);
}
