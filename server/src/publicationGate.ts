import { createHash } from "node:crypto";
import { parseHTML } from "linkedom";
import { publisherBody } from "./publisherBody";
import { editionIdentity, EDITION_PROOF } from "./publisherIdentity";
import { ARTICLE_PARSER_VERSION, verificationPages, cleanTextParagraphs, assessPollution, type ArticleResult } from "./article";
import { domainConsistency, hostOf } from "./domainAliases";
import { DIRECT_RSS_SOURCES } from "./directSources";
import { cleanReaderParagraphs } from "./readerText";
import { titleMatchScore, titlesMatch } from "./resolveUrl";
import { normalizeUrl } from "./rss";

export const POLICY = "verified-first-2/parser-" + ARTICLE_PARSER_VERSION;
export const DAY = 86_400_000;
export const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export type Candidate = { url_key: string; title: string; source: string; claim: string };
export const fingerprint = (c: Candidate) => digest(JSON.stringify([c.url_key, c.title, c.source, c.claim]));

const registry = new Map<string, string[]>([
  ["新华网", ["news.cn", "xinhuanet.com"]],
  ["央视网", ["cctv.com"]], ["中国新闻网", ["chinanews.com.cn", "chinanews.com"]],
  ["BBC", ["bbc.co.uk", "bbc.com"]], ["The Guardian", ["theguardian.com"]],
  ["Reuters", ["reuters.com"]], ["Politico", ["politico.com"]],
  ["AP News", ["apnews.com"]], ["The New York Times", ["nytimes.com"]],
  ["CNN", ["cnn.com"]], ["PBS NewsHour", ["pbs.org"]],
]);
for (const entry of Object.values(DIRECT_RSS_SOURCES).flat()) {
  const host = hostOf(entry.url);
  if (host) registry.set(entry.name, [...(registry.get(entry.name) ?? []), host]);
}
const compact = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const same = (a: string, b: string) => ["alias", "consistent"].includes(domainConsistency(a,b));

// Link eligibility is narrower than arbitrary RSS URLs. No body is implied.
export function publisherLink(c: Candidate, raw: string) {
  try {
    const url = new URL(raw);
    const host = hostOf(raw);
    const claim = hostOf(c.claim);
    if (!host || !c.title.trim() || !c.source.trim() || !/^https?:$/.test(url.protocol) ||
        url.username || url.password || url.port || !/\.[a-z]{2,}$/i.test(host) ||
        host === "news.google.com" || /\.(local|internal|localhost)$/.test(host) ||
        normalizeUrl(raw) !== c.url_key || (c.claim && (!claim || !same(host,claim)))) return;
    const registered = registry.get(c.source);
    if (registered ? !registered.some(d=>same(host,d)) : !claim) return;
    return url.href;
  } catch { return; }
}
const paywall = /购买后阅读|会员专享|解锁全文|有料記事|구독자 전용|contenu réservé aux abonnés|réservé aux abonnés|solo para suscriptores|nur für abonnenten|только для подписчиков|subscriber exclusive|please (?:log|sign) in to|订阅后|付费阅读|登录后阅读|subscribe (?:now )?to (?:read|continue|unlock)|subscriber[s -]only|sign in to (?:read|continue)|unlock (?:this|the) article|already a subscriber|register to continue/i;
const junk = /^(?:advertisement|skip to content|related (?:news|stories)|recommended|most read|read more|click here|sign up for|accept all cookies|copyright|关注我们|点击查看|广告|推荐阅读|相关推荐|热门新闻|责任编辑|版权声明|返回首页)|(?:window\.|document\.|function\s*\(|<script|enable javascript|verify you are human|continue reading|\uFFFD)/i;

// A selector is evidence for one publisher only. Never fall back to a wider
// wrapper if a known layout is missing or ambiguous.
const layouts = new Map<string, [string,string,string?]>([
  ["news.cn", ["新华网", "#detailContent"]],
  ["xinhuanet.com", ["新华网", "#detailContent"]],
  ["trthaber.com", ["TRT Haber", ".news-content", ".news-tags"]],
  ["agenciabrasil.ebc.com.br", ["Agência Brasil", ".conteudo-noticia", ".noticias-relacionadas"]],
  ["vtv.vn", ["VTV", ".detail-content"]],
  ["youm7.com", ["اليوم السابع", "#articleBody"]],
]);
const exact = (s:string) => s.normalize("NFC").replace(/\s+/gu,"");

export function assess(c: Candidate, a: ArticleResult) {
  const page = verificationPages.get(a);
  if (a.summaryOnly || a.summaryKind || a.contentStatus !== "SUCCESS_FULL") return { reason: "summary" } as const;
  if (a.truncated || !page || a.fetchOrigin !== "queue" || a.fetchAttempts?.join() !== "primary" ||
      a.parserVersion !== ARTICLE_PARSER_VERSION || !a.extraction?.strategy) return { reason: "missing-evidence" } as const;
  const registered = registry.get(c.source);
  const claim = hostOf(c.claim);
  const targets = [c.url_key, page.landing, a.finalUrl, a.canonicalUrl ?? a.finalUrl];
  const approved = registered ?? (claim ? [claim] : []);
  if (!c.source.trim() || (c.claim && (!claim || !approved.some(d => same(d,claim)))) ||
    !approved.some(d => targets.every(url => {
      const h = hostOf(url);
      if (!h || !/^https?:\/\//i.test(url)) return false;
      const u = new URL(url);
      return !u.username && !u.password && same(h,d) && (!claim || same(h,claim));
    })) || normalizeUrl(a.url) !== c.url_key) return { reason: "source-mismatch" } as const;

  const { document: doc } = parseHTML(page.html);
  const meta = (key: string) => doc.querySelector('meta[property="'+key+'"]')?.getAttribute("content")?.trim();
  const site = meta("og:site_name");
  const actual = hostOf(page.landing)!;
  const identity = (s: string) => compact(s).replace(/(?:news|新闻|com)$/u, "");
  const knownVtv = actual === "vtv.vn" && c.source === "VTV" && site === "BAO DIEN TU VTV";
  const edition = editionIdentity(doc, c.source, c.claim, c.url_key, page.landing, a.finalUrl, a.canonicalUrl);
  const ordinaryMatch = (registered || site) && (!site || knownVtv || (identity(site) &&
    (identity(site) === identity(c.source) || compact(site) === compact(actual))));
  if (edition === undefined ? !ordinaryMatch : !edition || !registered || !site) {
    return { reason: "publisher-conflict" } as const;
  }
  const canonical = doc.querySelector('link[rel="canonical"]')?.getAttribute("href");
  if (canonical) {
    try {
      const u = new URL(canonical,page.landing);
      if (!same(actual,u.hostname) || normalizeUrl(u.href) !== normalizeUrl(a.finalUrl)) return { reason: "canonical-conflict" } as const;
    } catch { return { reason: "canonical-conflict" } as const; }
  }
  // A copied headline prefix alone must not match an unrelated page.
  const chile = actual === "radio.uchile.cl";
  if (chile && doc.querySelectorAll(".post-header > h1.title").length !== 1) return { reason: "title-mismatch" } as const;
  const heading = chile ? doc.querySelector(".post-header > h1.title")?.textContent?.trim() :
    doc.querySelector("article h1,main h1")?.textContent?.trim() || doc.querySelector("h1")?.textContent?.trim();
  const title = heading || meta("og:title");
  const headline = (s:string) => {
    const value = s.normalize("NFKC").trim();
    const suffix = /(?:\s+[-–—]\s+|\s*\|\s*)([^|]+)$/.exec(value);
    return suffix && suffix[1].trim() === c.source.normalize("NFKC")
      ? value.slice(0,suffix.index).trim() : value;
  };
  const expected = headline(c.title);
  const score = title && Math.min(titleMatchScore(expected,headline(title)) ?? 0,
    titleMatchScore(compact(expected),compact(headline(title))) ?? 0);
  if (!title || !score || score < 0.82 || compact(expected).length < 6 ||
      [title, meta("og:title"), a.title].some(t => t && (!titlesMatch(expected,headline(t)) ||
        (titleMatchScore(expected,headline(t)) ?? 0) < .72 ||
        (expected.match(/\d+/g) ?? []).join() !== (headline(t).match(/\d+/g) ?? []).join()))) return { reason: "title-mismatch" } as const;

  if (/["']isAccessibleForFree["']\s*:\s*["']?false/i.test(page.html) ||
      doc.querySelector('[itemprop="isAccessibleForFree"][content="false" i], [data-paywall="true"],.paywall,#paywall,[rel="next"]')) {
    return { reason: "restricted-or-paginated" } as const;
  }
  const embedded = actual === "news.cctv.com" ? publisherBody(doc,actual) : undefined;
  doc.querySelectorAll("script,style,template,noscript").forEach(el => el.remove());
  // Some wire pages omit the body tag. Inspect their full document as well.
  if (paywall.test((actual === "xinhuanet.com" ? doc.documentElement : doc.body)?.textContent ?? "")) return {reason:"paywall"} as const;
  // Record the end marker before the publisher parser removes the editor credit.
  const editor = actual === "chinanews.com.cn" &&
    doc.querySelector(".content_maincontent_content > .left_zw > div.adEditor");
  const signed = !!editor && !!editor.querySelector(".left_name > span") &&
    (!editor.nextElementSibling || editor.nextElementSibling.matches("div#function_code_page:empty:last-child")) &&
    /^【编辑[:：]\p{Script=Han}{2,6}】$/u.test(editor.textContent?.trim() ?? "");
  const wire = actual === "xinhuanet.com" && c.source === "新华网"
    ? doc.querySelector("span#detailContent") : null;
  const wireEditor = wire?.nextElementSibling;
  const signedWire = wire && wireEditor?.matches("div#articleEdit") &&
    /^【责任编辑[:：]\p{Script=Han}{2,6}】$/u.test(wireEditor.querySelector("span.editor")?.textContent?.trim() ?? "") &&
    !wire.closest("[hidden],[aria-hidden=true],[style]") &&
    [...wire.children].every(el=>el.matches("p") && !el.children.length && !el.attributes.length);
  const region = embedded ?? publisherBody(doc, actual);
  if (region && "reason" in region) return region;
  if (region && region.publisher !== c.source) return {reason:"publisher-conflict"} as const;
  if (region && region.strategy !== a.extraction.strategy) return {reason:"missing-evidence"} as const;
  doc.querySelectorAll("nav,aside,footer,form,button,[hidden],[aria-hidden=true],[style*='display:none'],[style*='display: none']").forEach(el => el.remove());
  const layout = layouts.get(actual);
  const scoped = layout?.[0] === c.source ? layout : undefined;
  const selector = scoped?.[1] ?? '[itemprop="articleBody"],article,main,.article-body,#content_area,#content';
  const containers = doc.querySelectorAll(selector);
  if (scoped && containers.length !== 1) return {reason:"ambiguous-body"} as const;
  const main = region?.main ?? containers[0];
  if (!main) return { reason: "no-article-container" } as const;
  if (scoped?.[2]) main.querySelectorAll(scoped[2]).forEach(el=>el.remove());
  const visible = main.textContent ?? "";
  if (paywall.test(doc.body?.textContent ?? visible) || paywall.test(visible)) return { reason: "paywall" } as const;
  if (actual === "youm7.com" && scoped) {
    for (const box of main.querySelectorAll(".imgcontainer")) {
      const caption = box.querySelector("span.uplCaption");
      if (box.querySelector("img") && caption && !caption.children.length &&
          !box.querySelector("p") && exact(box.textContent ?? "") === exact(caption.textContent ?? "")) box.remove();
    }
  }
  const paragraphs = cleanReaderParagraphs(a.paragraphs, a.finalUrl);
  // The text-only reader omits images. Remove only a unique, standalone
  // caption attached to an actual photo, from both sides of the comparison.
  if (actual === "vtv.vn" && scoped) {
    for (const caption of main.querySelectorAll(".PhotoCMS_Caption")) {
      const label = exact(caption.textContent ?? "");
      if (!label) continue;
      const matches = paragraphs.filter(p => exact(p) === label);
      if (!caption.parentElement?.querySelector("img") || matches.length !== 1 ||
          caption.querySelectorAll("p").length !== 1) return {reason:"ambiguous-caption"} as const;
      paragraphs.splice(paragraphs.indexOf(matches[0]), 1);
      caption.remove();
    }
  }
  const text = paragraphs.join("\n");
  // Keep the attribution in the exact comparison and the displayed text.
  // It cannot contribute characters or punctuation to a short article.
  let prose = text;
  if (region?.publisher === "SAnews") {
    if (main.querySelector("p:last-child > strong:last-of-type")?.textContent?.trim() === "SAnews.gov.za")
      prose = prose.replace(/\s*–\s*SAnews\.gov\.za$/u,"");
    const credit = main.querySelector("p:first-child > em:last-child")?.textContent?.trim();
    const surname = /^By [A-Z][a-z]+ ([A-Z][a-z]+)\s/.exec(prose)?.[1];
    if (surname && credit?.startsWith(surname+" is Chief Director at the Government Communication and Information System: ") &&
        prose.endsWith(credit)) prose = prose.slice(0,-credit.length).trimEnd();
  }
  if (region?.publisher === "中国新闻网") prose = prose.replace(/[(（]完[）)]$/u,"").trimEnd();
  if (signed && region?.publisher === "中国新闻网")
    prose = prose.replace(/(?:\n|(?<=[。！？]))\(总台(?:央视)?记者 [\p{Script=Han}]{2,4}(?: [\p{Script=Han}]{2,4}){0,2}\)$/u,"");
  if (embedded) prose = prose.replace(/（总台记者 [\p{Script=Han} ]{2,18}）$/u,"")
    .replace(/\n监制丨[\p{Script=Han}]{2,5}\n制片人丨[\p{Script=Han}]{2,5}\n编辑丨[\p{Script=Han}]{2,5}\n记者丨[\p{Script=Han} ]{2,18}$/u,"");
  if (scoped?.[0] === "新华网") {
    const credit = /^据([\p{Script=Han}]{2,16})消息/u.exec(text)?.[1];
    if (credit && text.endsWith("（"+credit+"）")) prose = text.slice(0,-credit.length-2);
  }
  const normalized = paragraphs.map(compact);
  const body = compact(visible);
  // A subheading is retained in the reader, but does not qualify a short report.
  const koreanBody = region?.signedKorean && edition
    ? [...main.children].filter(el=>el.matches("p")).map(el=>el.textContent?.trim() ?? "") : [];
  const chars = compact(koreanBody.length ? koreanBody.join("") : prose).length;
  const signedReport = koreanBody.length >= 4 && chars >= 320 &&
    (koreanBody.join("").match(/[가-힣]/gu) ?? []).length >= 300 &&
    koreanBody.every(p=>p.endsWith("다.") && compact(p).length >= 20);
  // A single Han character in a Korean article must not trigger the Chinese minimum.
  const wireDispatch = signedWire && main === wire && a.extraction.strategy === "dom-site:#detail" &&
    /^新华社[\p{Script=Han}]{2,8}\d{1,2}月\d{1,2}日电（记者[\p{Script=Han}]{2,5}(?:\s+[\p{Script=Han}]{2,5})?）/u.test(prose) &&
    chars >= 150 && wire.children.length === paragraphs.length;
  const shortDispatch = (wireDispatch || (signed && region?.publisher === "中国新闻网")) &&
    paragraphs.length >= 2 && (paragraphs.length < 3 || chars < 220) &&
    chars >= 95 && (prose.match(/\p{Script=Han}/gu) ?? []).length >= 75 &&
    prose.split("\n").every(p => /[。！？][”’]?$/u.test(p) && compact(p).length >= 20) &&
    prose.split("\n").length >= 2;
  if ((!shortDispatch && !signedReport && (paragraphs.length < 3 || chars < (!edition && /\p{Script=Han}/u.test(prose) ? 220 : 540))) ||
      !/[。！？.!?।؟]["'’”）)]?$/.test(prose) || /(?:…|\.\.\.)["'’”]?$/.test(prose) ||
      chars < body.length * .65 || chars > 60000 || paragraphs.length > 60) return { reason: "incomplete" } as const;
  let offset = 0;
  for (const p of normalized) {
    const pos = body.indexOf(p,offset);
    if (pos < 0 || !p) return { reason: "foreign-text" } as const;
    offset = pos + p.length;
  }
  // Compare the entire independent source, not a set of long paragraphs.
  // This also detects repeated tails, short lines, non-p blocks, and the
  // reader's 60-paragraph / 2000-character caps even at a sentence ending.
  const h1 = main.querySelector("h1");
  if (h1 && exact(h1.textContent ?? "") === exact(title)) h1.remove();
  const sourceText = exact(main.textContent ?? "");
  if (!sourceText || exact(text) !== sourceText) return {reason:"missing-paragraph"} as const;
  if (a.extraction.pollutionRate !== 0 || new Set(normalized).size !== normalized.length ||
      paragraphs.some(p => junk.test(p) || paywall.test(p))) return { reason: "pollution" } as const;
  // A separate standfirst must never rescue a short or clipped body.
  const lead = region?.lead;
  if (lead) {
    const cleaned = cleanReaderParagraphs(cleanTextParagraphs([lead],title),a.finalUrl);
    if (paragraphs.length >= 60 || chars + compact(lead).length > 60000 ||
        cleaned.length !== 1 || cleaned[0] !== lead || normalized.includes(compact(lead)) ||
        junk.test(lead) || paywall.test(lead) || assessPollution(cleaned) !== 0 ||
        !/[。！？.!?]["'’”）)]?$/.test(lead) || /(?:…|\.\.\.)["'’”]?$/.test(lead)) return {reason:"invalid-lead"} as const;
    paragraphs.unshift(lead);
  }
  const article = { ...a, paragraphs, title, source: c.source, images: [] };
  return { reason: "pass", article, proof: {
    ...(edition ? { editionProof: EDITION_PROOF } : {}),
    ...(shortDispatch ? { shortDispatch: wireDispatch ? "xinhua-editor-v1" : "chinanews-editor-v1" } : {}),
    ...(signedReport ? { signedReport:"ko-reporter-v1" } : {}),
    landing: page.landing, publisher: site ?? c.source, title, score, strategy: a.extraction.strategy,
    chars, paragraphs: paragraphs.length, pollution: 0, full: true, completeTextHash: digest(exact(lead ?? "") + sourceText),
  }} as const;
}
