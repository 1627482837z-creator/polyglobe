import { editionLayouts, prepareEdition } from "./editionBody";
import { parseHTML } from "linkedom";

// Both the extractor and the publication gate locate the region on fresh DOMs.
// Only the extractor splits paragraphs. The gate compares ALL remaining text.
const layouts = new Map([
  ...editionLayouts,
  ["globalnews.ca", ["Global News", "article.l-article__text.js-story-text"]],
  ["chinanews.com.cn", ["中国新闻网", ".left_zw"]],
  ["aa.com.tr", ["Anadolu Ajansı", ".embed-responsive.prose"]],
  ["franceinfo.fr", ["franceinfo", "article#js--content .c-body"]],
  ["astanatimes.com", ["The Astana Times", "div.post"]],
]);
const text = (node: Element) => (node.textContent ?? "").trim().replace(/\s+/gu, " ");

type Region = { main: Element; publisher: string; strategy: string; lead?: string; signedKorean?: boolean }
  | { reason: "ambiguous-body" | "hidden-body" };

// Parse one static literal only. Never run site JavaScript. Both the reader
// and the verifier parse fresh documents and compare the entire retained text.
function cctvBody(doc: Document): Region | undefined {
  const scripts = [...doc.querySelectorAll("script")].filter(s=>/\bcontentdate\s*=/.test(s.textContent ?? ""));
  if (!scripts.length) return;
  const invalid = {reason:"ambiguous-body"} as const;
  const raw = scripts.length === 1 && /^\s*var\s+contentdate\s*=\s*'([^'\\]+)';?\s*$/.exec(scripts[0].textContent ?? "");
  if (!raw || /<script|data-paywall|isAccessibleForFree|<\/?(?:body|html|head)\b/i.test(raw[1])) return invalid;
  const main = parseHTML("<html><body>"+raw[1]+"</body></html>").document.body;
  for (const el of main.querySelectorAll("*")) {
    if (!el.matches("p,strong,img,em,br") || el.matches(".paywall,#paywall,[hidden],[aria-hidden=true],[rel=next]") ||
        /display\s*:\s*none|visibility\s*:\s*hidden/i.test(el.getAttribute("style") ?? "")) return invalid;
  }
  for (const p of main.querySelectorAll("p")) {
    const label = text(p);
    if (!p.children.length && /^\[!--begin:htmlVideoCode--\][a-f0-9]{32},0,1,16:9,newPlayer\[!--end:htmlVideoCode--\]$/.test(label)) {
      p.remove();
      continue;
    }
    const photo = p.previousElementSibling;
    const image = photo?.querySelector("img");
    if (image && photo && !text(photo) && (label === "资料图" ||
        (p.matches("p.photo_alt_20190808") && /^△?[\p{Script=Han}·]{2,30}（资料图）$/u.test(label) &&
         (label === image.getAttribute("alt") || (label.startsWith("△") && image.getAttribute("alt")===""))))) p.remove();
  }
  if ((main.textContent ?? "").includes("[!--")) return invalid;
  return {main,publisher:"央视网",strategy:"dom-publisher:news.cctv.com"};
}

export function publisherBody(doc: Document, host: string): Region | undefined {
  if (host === "news.cctv.com") return cctvBody(doc);
  const layout = host === "yna.co.kr" && doc.querySelector(".story-news")
    ? ["Yonhap", ".story-news"] : layouts.get(host);
  if (!layout) return;
  const [publisher, selector] = layout;
  const invalid = { reason: "ambiguous-body" } as const;
  doc.querySelectorAll("script,style,template,noscript").forEach(el => el.remove());
  const regions = [...doc.querySelectorAll(selector)];
  const main = regions[0];
  if (!main) return invalid;
  let lead: string | undefined;
  if (host === "globalnews.ca") {
    for (const other of doc.querySelectorAll("article")) {
      if (other !== main && (!other.matches(".sidebar-widget__card") ||
          other.querySelector("p,[itemprop=articleBody]"))) return invalid;
    }
    for (const box of [...main.children]) {
      if (box.matches("p,img")) continue;
      if (box.querySelector("p,article,blockquote,[itemprop=articleBody]")) return invalid;
      const label = text(box);
      const ad = box.matches("div.c-ad.l-article__ad") &&
        label === "Story continues below advertisement" && box.querySelector(".c-ad__label");
      const signup = box.matches("div.c-inlineSignup") && /^Get breaking /.test(label) &&
        box.querySelector(".c-inlineSignup__content form");
      const tabs = box.matches("div.c-tabs") && /^More on /.test(label) &&
        box.querySelector(".c-tabs__tabContainer") && box.querySelector(".c-tabs__contentContainer");
      const video = box.matches("div.l-article__part") && (!label ||
        (label.startsWith("Related Videos") && box.querySelector(".l-inlineStories--video")));
      if (!ad && !signup && !tabs && !video) return invalid;
      box.remove();
    }
  }
  if (host === "franceinfo.fr") {
    const intros = doc.querySelectorAll("article#js--content p.c-chapo");
    if (doc.querySelectorAll("article#js--content").length !== 1 ||
        intros.length !== 1 || main.contains(intros[0]) || !text(intros[0]) ||
        intros[0].closest("[hidden],[style],[aria-hidden=true]") || intros[0].querySelector("[hidden],[style],[aria-hidden=true]")) return invalid;
    lead = text(intros[0]);
    for (const box of main.querySelectorAll("div.pic-embed-container")) {
      if (box.children.length !== 1 || text(box) || box.querySelector("iframe[srcdoc]") ||
          !box.firstElementChild?.matches('iframe[src^="https://www.youtube.com/embed/"]')) return invalid;
      box.remove();
    }
    for (const cite of main.querySelectorAll("blockquote.ftvi_content_quote > div > cite.ftvi_citation_author")) {
      if (cite.children.length || !text(cite) || cite.attributes.length !== 1) return invalid;
      const author=doc.createElement("p");
      author.textContent=text(cite);
      cite.replaceWith(author);
    }
  }
  for (let el: Element | null = main; el; el = el.parentElement) {
    if (el.matches("[hidden],[aria-hidden=true],nav,aside,footer,form,button") ||
        /display\s*:\s*none|visibility\s*:\s*hidden/i.test(el.getAttribute("style") ?? "")) {
      return { reason: "hidden-body" } as const;
    }
  }
  const edition = prepareEdition(host, main);
  if (!edition) return invalid;
  if (
      main.querySelector("iframe,form,aside,nav,footer,[hidden],[aria-hidden=true],button") ||
      [...main.querySelectorAll("[style]")].some(el =>
        /display\s*:\s*none|visibility\s*:\s*hidden/i.test(el.getAttribute("style") ?? ""))) return invalid;
  if (host === "astanatimes.com") {
    if (!main.matches(".eight.columns > p.byline + div.post") || regions.length > 2) return invalid;
    const promo = regions[1];
    if (promo && (main.nextElementSibling !== promo || promo.children.length !== 2 ||
        !promo.firstElementChild?.matches("br") || !promo.lastElementChild?.matches("p") ||
        text(promo) !== "Get The Astana Times stories sent directly to you! Sign up via the website or subscribe to our X, Facebook, Instagram, Telegram, YouTube and Tiktok!")) return invalid;
    for (const box of main.querySelectorAll("div.wp-caption")) {
      const caption = box.querySelector("p.wp-caption-text");
      if (!box.querySelector("img") || !caption || box.querySelectorAll("p").length !== 1 ||
          text(box) !== text(caption)) return invalid;
      box.remove();
    }
  } else if (regions.length !== 1) return invalid;

  if (host === "chinanews.com.cn") {
    if (!main.matches(".content_maincontent_content > .left_zw")) return invalid;
    const editor = main.querySelector("div.adEditor");
    if (editor?.querySelector(".left_name > span") && !editor.querySelector("p") &&
        /^【编辑[:：]\p{Script=Han}{2,6}】$/u.test(text(editor))) editor.remove();
    for (const caption of main.querySelectorAll("div.pictext")) {
      const photo = caption.previousElementSibling;
      if (!photo?.querySelector("img") || text(photo) ||
          [...caption.children].some(el => !el.matches('a[href="/"]') || text(el) !== "中新社")) return invalid;
      caption.remove();
    }
    const first = main.querySelector("p");
    const heading = doc.querySelector("h1");
    if (first?.querySelector("strong") && heading && text(first) === "视频丨" + text(heading)) first.remove();
  }
  const linked = [...main.querySelectorAll("a")].reduce((sum, el) => sum + text(el).length, 0);
  if (linked > text(main).length * .25) return invalid;
  return { main, publisher, strategy: "dom-publisher:" + host, lead, ...edition } as const;
}
