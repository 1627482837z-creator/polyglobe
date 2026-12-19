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

// ---- 通用尾部样板清洗（2026-12-19 mainichi.jp 实测） ----
// 正文尾部常混入订阅推广、搜索引擎优先显示提示、相关文章列表、
// 作者/连载栏。规则按文案形态（价格+无限阅读、搜索平台+优先/关注、
// 多个日期时刻连排的标题列表、作者栏标记）判定，不针对单站域名；
// 强标记只在已有正文且其后以样板/短行居多时截断尾部，文中间歇性
// 插入的推广只删该段、其后正文保留。质量门不放宽。
const PROMO_PRICE_RE =
  /(?:\d[\d,.]*\s*(?:円|ドル|元|원|€|\$|£|¥|USD|EUR|GBP)|月額|年額|1日約|per\s+(?:month|day)|\/\s*(?:month|mo)\b|monthly)/i;
const PROMO_OFFER_RE =
  /(読み放題|無制限|unlimited|購読|申し込|subscribe|subscription|sign\s*up|구독|订阅|訂閱|abonn|suscr|assinatura|abbonament|اشترك|اشتراك)/i;
const PROMO_CTA_RE =
  /(無料|キャンペーン|申し込|今すぐ|こちら|free trial|sign\s*up|subscribe now|지금|立即|点击|click here)/i;

export function isSubscriptionPromo(t: string): boolean {
  if (!PROMO_PRICE_RE.test(t) || !PROMO_OFFER_RE.test(t)) return false;
  // 短推广行（价格+読み放題类）或带明确行动号召；长篇报道讨论
  // 某服务订阅价格不误删。
  return t.length <= 60 || PROMO_CTA_RE.test(t);
}

export function isSearchFollowPrompt(t: string): boolean {
  return t.length <= 180 &&
    /(google|yahoo|apple news|bing)/i.test(t) &&
    /(優先(?:的)?に表示|表示できます|フォロー(?:する|して|ボタン)|preferred source|follow (?:us|on)|add [\w ]{1,40} to google(?!\s+(?:tv|play|maps|drive|photos|home|assistant|cloud|workspace)\b)|ニュースで.{0,20}フォロー)/i.test(t);
}

export function isRelatedListDump(t: string): boolean {
  const stamps = t.match(/\d{1,2}\/\d{1,2}\s+\d{1,2}:\d{2}/g) ?? [];
  if (stamps.length >= 3) return true;
  const bullets = t.match(/[・•·]/g) ?? [];
  const moreMarkers = t.match(/(詳しく読む|すべて見る|read more|자세히 보기|查看全部|深入挖掘)/gi) ?? [];
  return bullets.length >= 3 && (stamps.length >= 2 || moreMarkers.length >= 2);
}

export function isAuthorTail(t: string): boolean {
  if (t.length > 160) return false;
  if (/^(?:この記事の)?(?:筆者|著者|執筆者|文|写真|撮影|取材)[・：:]/.test(t)) return true;
  if (/(?:筆者|著者|執筆者)[・：:]/.test(t) &&
      /(連載|すべて見る|一覧|プロフィール|あわせて読みたい)/.test(t)) return true;
  return /^(?:by|written by)\s+[A-Z][\w .'-]{2,40}$/i.test(t);
}

const TAIL_HEADING_RE =
  /^(関連記事|関連ニュース|あわせて読みたい|おすすめ記事|こちらもおすすめ|関連する記事|related (?:stories|articles|news)|recommended(?: for you)?|관련 기사|관련 뉴스|相关阅读|相关新闻|推荐阅读|延伸阅读)\s*[:：]?$/i;

export function isShareOrPaywallNotice(t: string): boolean {
  if (t.length > 80) return false;
  return /^(?:责任编辑|责编|校检|校对|编辑|撰文|作者)[：:]/.test(t) ||
    /^(分享让更多人看到|分享到|この記事をシェア|記事をシェア|share this (?:article|story)|기사 공유|공유하기)/i.test(t) ||
    /(残り[\d,]+文字|全文[\d,]+文字|続きは有料|有料会員(?:限定|向け)|remaining [\d,]+ characters)/.test(t);
}

function isTailJunk(t: string): boolean {
  return isSubscriptionPromo(t) || isSearchFollowPrompt(t) ||
    isRelatedListDump(t) || isAuthorTail(t) || TAIL_HEADING_RE.test(t) ||
    isShareOrPaywallNotice(t);
}

function isSubstantial(t: string): boolean {
  return t.length >= 120 && /[。．.!?！？…]/.test(t) && !isTailJunk(t);
}

function hasReaderHost(url: string, hosts: readonly string[]): boolean {
  // Normalizing an empty URL is unnecessary on the generic extraction path.
  if (!url) return false;
  try { return hosts.includes(new URL(url).hostname.toLowerCase().replace(/^www\./, "")); }
  catch { return false; }
}

const ANTARA_RIGHTS_TAIL = /^Dilarang keras mengambil konten,\s*melakukan crawling atau pengindeksan otomatis untuk AI di situs web ini tanpa izin tertulis dari Kantor Berita ANTARA\.?$/iu;
const WITNESS_BIO_START = /^([\p{Lu}][\p{L}'’-]{1,30}) [\p{Lu}][\p{L}'’-]{1,35} is (?:a|an) (?:junior |senior )?(?:reporter|journalist|editor|digital assistant)(?: and (?:a )?digital assistant)? at The Witness\./u;

/** Remove publisher-confirmed tail shapes and explicit standalone card markers.
 * No generic title-like, short-line, or keyword-based clipping here. */
export function stripPublisherTextTail(paras: string[], url: string): string[] {
  if (paras.length < 2 || !url) return paras;
  if (hasReaderHost(url, ["witness.co.za"])) {
    // The publisher includes standalone "ALSO READ | title" callouts
    // between real paragraphs. Remove only the explicit labeled card line.
    paras = paras.filter(p => !/^ALSO READ\s*\|\s*[^\r\n]{10,220}$/u.test(p.trim()));
    if (paras.length < 2) return paras;
  }
  const end = paras.length - 1;
  if (ANTARA_RIGHTS_TAIL.test(paras[end]?.trim() ?? "") && hasReaderHost(url, ["antaranews.com"])) {
    return paras.slice(0, end);
  }
  if (paras.length >= 3) {
    const name = WITNESS_BIO_START.exec(paras[end - 1]?.trim() ?? "")?.[1];
    // Both adjacent paragraphs must identify the reporter; a degree mentioned
    // in the story, or a similar sentence on another site, is not enough.
    const graduation = name ? paras[end].trim().slice(name.length) : "";
    if (name && paras[end].trim().startsWith(name + " ") &&
        /^ holds a degree in [\s\S]{5,180}\b(?:College|University)\b[^.!?]*\.$/iu.test(graduation) &&
        /\b(?:She|He|They) has been with The Witness\b/u.test(paras[end - 1]) &&
        hasReaderHost(url, ["witness.co.za"])) {
      return paras.slice(0, end - 1);
    }
  }
  return paras;
}

/** 删尾部样板簇；中间插入的单段推广只删该段。 */
export function stripTailBoilerplate(input: string[], url = ""): string[] {
  let paras = [...input];
  // 强标记起的尾部以样板/短行居多（或再无实质正文）→ 整簇截断，
  // 连带其间的相关标题行一并去掉。
  for (let i = 2; i < paras.length; i++) {
    const t = paras[i];
    if (!isSubscriptionPromo(t) && !isSearchFollowPrompt(t) &&
        !isRelatedListDump(t) && !TAIL_HEADING_RE.test(t)) continue;
    const tail = paras.slice(i);
    const junkish = tail.filter((x) => isTailJunk(x) || x.length < 90).length;
    if (junkish / tail.length >= 0.6 || !tail.some(isSubstantial)) {
      // 相关列表前常有一行无句末标点的推荐标题，连它一起截。
      let start = i;
      if (isRelatedListDump(t) && i > 2 && paras[i - 1].length <= 70 &&
          !/[。．.!?！？…]$/.test(paras[i - 1])) start = i - 1;
      paras = paras.slice(0, start);
      break;
    }
  }
  // 其余位置的单段样板（文中间歇推广、作者栏、相关列表）逐段删。
  paras = paras.filter((t) => !isTailJunk(t));
  // 尾部残留的样板行再清一遍（截断后新尾部）。
  // 中文署名行通用形态：尾部短行「策划/撰文/校检…：姓名」迭代清除。
  const creditLine = /^[\u4e00-\u9fff]{2,4}[：:][\u4e00-\u9fff·\s]{2,24}$/;
  while (paras.length > 2 &&
      (isTailJunk(paras[paras.length - 1]) || creditLine.test(paras[paras.length - 1])))
    paras.pop();
  return stripPublisherTextTail(paras, url);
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
    return stripTailBoilerplate(paragraphs, url);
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
  return stripTailBoilerplate(unpackMasryLead(paragraphs), url);
}
