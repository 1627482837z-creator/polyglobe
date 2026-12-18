import { editionLayouts, prepareEdition } from "./editionBody";

// Both the extractor and the publication gate locate the region on fresh DOMs.
// Only the extractor splits paragraphs. The gate compares ALL remaining text.
const layouts = new Map([
  ...editionLayouts,
  ["chinanews.com.cn", ["中国新闻网", ".left_zw"]],
  ["aa.com.tr", ["Anadolu Ajansı", ".embed-responsive.prose"]],
  ["astanatimes.com", ["The Astana Times", "div.post"]],
]);
const text = (node: Element) => (node.textContent ?? "").trim().replace(/\s+/gu, " ");

type Region = { main: Element; publisher: string; strategy: string; lead?: string; signedKorean?: boolean }
  | { reason: "ambiguous-body" | "hidden-body" };

export function publisherBody(doc: Document, host: string): Region | undefined {
  const layout = host === "yna.co.kr" && doc.querySelector(".story-news")
    ? ["Yonhap", ".story-news"] : layouts.get(host);
  if (!layout) return;
  const [publisher, selector] = layout;
  const invalid = { reason: "ambiguous-body" } as const;
  doc.querySelectorAll("script,style,template,noscript").forEach(el => el.remove());
  const regions = [...doc.querySelectorAll(selector)];
  const main = regions[0];
  if (!main) return invalid;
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
  return { main, publisher, strategy: "dom-publisher:" + host, ...edition } as const;
}
