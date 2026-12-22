import { editionLayouts, prepareEdition } from "./editionBody";
import { parseHTML } from "linkedom";

// Both the extractor and the publication gate locate the region on fresh DOMs.
// Only the extractor splits paragraphs. The gate compares ALL remaining text.
const layouts = new Map([
  ...editionLayouts,
  ["kbc.co.ke", ["KBC Digital", ".e-ct-outer > .entry-content.rbct"]],
  ["tagesschau.de", ["tagesschau", "article.container.content-wrapper__group"]],
  ["sanews.gov.za", ["SAnews", "article.node-detail.node--view-mode-full > .node-content > div:not([class])"]],
  ["radio.uchile.cl", ["Diario y Radio Universidad Chile", ".post.post-single > .post-content"]],
  ["ukrinform.net", ["Ukrinform", "article.news > .newsText"]],
  ["premiumtimesng.com", ["Premium Times Nigeria", ".entry-content > .content-inner"]],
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

function preparePremiumTimes(main: Element): boolean {
  const widgets = new Map([
    ["premi-before-content","Add us on Google"],
    ["premi-content-6","Join the Premium Times WhatsApp Community For Quick Access To News and Happenings Around You. Open in WhatsApp"],
    ["premi-content-7","Stay Ahead with Premium Times Follow us on Google News and never miss breaking stories, investigations, and in-depth reporting. Add as a preferred source on Google"],
    ["premi-after-content","Discover more from Premium Times Nigeria Subscribe to get the latest posts sent to your email. Type your email… Subscribe"],
  ]);
  for (const el of [...main.children]) {
    const label = text(el);
    if (el.matches("p")) continue;
    if (el.matches("h3")) {
      const link = el.querySelector('strong > a[href^="https://www.premiumtimesng.com/"]');
      if (link && text(link) && label === "READ ALSO: " + text(link)) el.remove();
      else if (!label || /^read also/i.test(label) || !el.nextElementSibling?.matches("p")) return false;
      continue;
    }
    if (el.matches("figure.wp-caption")) {
      const caption = el.querySelector("figcaption");
      if (!caption || !el.querySelector("img") || el.querySelector("p") || label !== text(caption)) return false;
    } else if (el.matches("div.sharedaddy.sd-sharing-enabled")) {
      const links = el.querySelectorAll(".sd-sharing .sd-content a.sd-button[data-shared]");
      if (!links.length || el.querySelector("p,blockquote")) return false;
      links.forEach(link=>link.remove());
      if (text(el) !== "Share this:") return false;
    } else if (el.matches("div")) {
      if (label && ![...widgets].some(([cls,value])=>el.classList.contains(cls) && label===value)) return false;
    } else return false;
    el.remove();
  }
  return true;
}

export function publisherBody(doc: Document, host: string): Region | undefined {
  if (host === "news.cctv.com") return cctvBody(doc);
  // Other Tagesschau templates retain the established generic path.
  if (host === "tagesschau.de" && !doc.querySelector("article.container.content-wrapper__group .copytext-element-wrapper .teaser-absatz")) return;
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
  if (host === "tagesschau.de") {
    // The normal report template embeds linked teaser cards between paragraphs.
    // Never remove a block carrying independent prose or guess at a new layout.
    const head=main.firstElementChild;
    const intro=head?.querySelectorAll("p.article-head__shorttext");
    if (regions.length!==1 || !head?.matches(".article-head") || intro?.length!==1 ||
        !text(intro[0]) || head.querySelectorAll("h1.article-head__headline").length!==1 ||
        [...head.querySelectorAll("p")].some(p=>!p.matches(".metatextline,.article-head__shorttext")) ||
        intro[0].closest("[hidden],[aria-hidden=true]")) return invalid;
    const leadPara=doc.createElement("p");
    leadPara.textContent=text(intro[0]);
    head.replaceWith(leadPara);
    for(const box of [...main.children]) {
      if(box===leadPara || box.matches("p.textabsatz,h2.meldung__subhead")) continue;
      if(box.matches("div.copytext-element-wrapper")) {
        const cards=box.querySelectorAll(".teaser-absatz");
        const card=cards[0], links=card?.querySelectorAll("a.teaser-absatz__link");
        const link=links?.[0], href=link?.getAttribute("href")??"";
        if(cards.length!==1 || links?.length!==1 ||
            !/^\/(?:inland|ausland|wirtschaft|wissen|sport|investigativ|faktenfinder|regional)\/[^?#]+-\d+\.html$/.test(href) ||
            text(box)!==text(card) || [...box.querySelectorAll("p,h2,h3,blockquote")].some(p=>!link.contains(p))) return invalid;
        box.remove();continue;
      }
      if(box.matches("div.copytext__audio") && box.querySelector(".v-instance") &&
          !box.querySelector("p,h2,h3,blockquote")) {box.remove();continue;}
      if(box.matches("div.meldungsfooter") &&
          [...box.children].every(e=>e.matches(".taglist,.sendungsbezug,.socialbuttons")) &&
          [...box.querySelectorAll("p")].every(p=>p.closest(".sendungsbezug") && /^Dieses Thema im Programm:/.test(text(p)))) {box.remove();continue;}
      if(box.matches("div") && box.children.length===1 && box.firstElementChild?.matches(".backlink") &&
          !text(box)) {box.remove();continue;}
      return invalid;
    }
  }
  if (host === "kbc.co.ke") {
    for (const box of [...main.children]) {
      if (box.matches("p,h2,h3")) continue;
      if (box.matches("div.inline-single-ad.ad_single_index") && text(box) === "- Advertisement -") {
        box.remove();
        continue;
      }
      if (!box.matches("div.related-sec") || box.querySelector("p,blockquote")) return invalid;
      const links = box.querySelectorAll('.entry-title a.p-url[href^="https://www.kbc.co.ke/"]');
      if (!links.length) return invalid;
      links.forEach(a=>a.remove());
      if (text(box)) return invalid;
      box.remove();
    }
  }
  if (host === "sanews.gov.za") {
    const parent = main.parentElement;
    if (!parent || doc.querySelectorAll("article.node-detail.node--view-mode-full").length !== 1 ||
        [...parent.children].some(el=>el!==main && !el.matches(".mb-3,.story-photo,.share-icons")) ||
        [...parent.querySelectorAll("p")].some(el=>!main.contains(el))) return invalid;
  }
  if (host === "radio.uchile.cl") {
    const desktop = doc.querySelectorAll(".post-header > span.title");
    const mobile = doc.querySelectorAll(".container-xl.d-sm-none p.title");
    if (desktop.length !== 1 || mobile.length !== 1 || !text(desktop[0]) ||
        text(desktop[0]) !== text(mobile[0]) || [desktop[0],mobile[0]].some(el=>
        el.closest("[hidden],[aria-hidden=true]") || el.children.length ||
        !["", "font-size:16px;", "font-size:17px; text-align: justify;color:#000000 !important;"].includes(el.getAttribute("style") ?? ""))) return invalid;
    for (const intro of [desktop[0],mobile[0]]) {
      for (let el = intro.parentElement; el; el = el.parentElement) {
        if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(el.getAttribute("style") ?? "")) return invalid;
      }
    }
    lead = text(desktop[0]);
    for (const el of [...main.children]) {
      if (el.matches("div.crp_related.crp-grid")) {
        const links=el.querySelectorAll('li > a[href^="https://radio.uchile.cl/"]');
        if (!links.length || el.querySelector("p,blockquote")) return invalid;
        links.forEach(a=>a.remove());
        if (text(el)!=="Entradas relacionadas:") return invalid;
        el.remove();
      } else if (el.matches("figure.wp-caption")) {
        const caption=el.querySelector("figcaption");
        if (!caption || !el.querySelector("img") || el.querySelector("p") || text(el)!==text(caption)) return invalid;
        el.remove();
      }
    }
  }
  if (host === "ukrinform.net") {
    const intro = main.firstElementChild;
    const body = main.lastElementChild;
    if (doc.querySelectorAll("article.news").length !== 1 ||
        main.children.length !== 2 || !intro?.matches("div.newsHeading") ||
        !body?.matches("div") || !text(intro) || intro.children.length || intro.attributes.length !== 1 ||
        doc.querySelectorAll("article.news h1.newsTitle").length !== 1) return invalid;
    lead = text(intro);
    intro.remove();
    for (const el of [...body.children]) {
      if (el.matches("div.afterNewItemMobileBanner.mobileBanner") && !text(el) &&
          el.children.length === 1 && el.firstElementChild?.matches('div[data-name="after_news_item_mobile"]')) {
        el.remove();
      } else if (el.matches("section.read")) {
        const link = el.querySelector('a[href^="/rubric-"]');
        if (!link || !text(link) || el.children.length !== 2 || !el.firstElementChild?.matches("b") ||
            text(el) !== "Read also: " + text(link) || el.querySelector("p,blockquote")) return invalid;
        el.remove();
      } else if (el.matches("p") && !text(el) && el.children.length === 1 &&
          el.firstElementChild?.matches('iframe[src^="https://www.facebook.com/plugins/post.php?href="]:not([srcdoc])')) {
        el.remove();
      }
    }
    const tail = [...body.querySelectorAll("p")].at(-1);
    if (tail?.children.length === 1 && tail.firstElementChild?.matches("em") &&
        text(tail) === text(tail.firstElementChild) && /^Photo: [A-Z]{2,8}$/.test(text(tail)) &&
        main.parentElement?.querySelector('img[src^="https://static.ukrinform.com/photos/"]')) tail.remove();
  }
  if (host === "premiumtimesng.com" && !preparePremiumTimes(main)) return invalid;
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
