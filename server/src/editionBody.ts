// Recognize non-editorial siblings on identity-checked feeds.
// Leave unrecognized text intact for the gate's full-source comparison.
const text = (el: Element) => (el.textContent ?? "").trim().replace(/\s+/gu, " ");
const only = (el: Element, selector: string) => {
  const matches = el.querySelectorAll(selector);
  return matches.length === 1 ? matches[0] : null;
};

export const editionLayouts: [string, [string, string]][] = [
  ["tribune.com.pk", ["Express Tribune", ".story-text"]],
  ["hani.co.kr", ["Hankyoreh", ".article-text"]],
  ["tuoitre.vn", ["Tuổi Trẻ", ".detail-content"]],
  ["en.tengrinews.kz", ["Tengrinews", ".content_main_text"]],
];

// Only remove known non-story blocks. The gate still compares every remaining
// character, including subheadings and text outside paragraph elements.
function yonhap(main: Element) {
  if (!main.matches("article.article-wrap01 > div.story-news.article") ||
      main.closest(".d-none") || main.querySelector("iframe,form,[hidden],.d-none")) return null;
  const writer = main.firstElementChild;
  const footer = main.lastElementChild;
  if (!writer?.matches("div#newsWriterCarousel01.writer-zone01") ||
      !writer.querySelector('a[data-stat-code="article_writer"][href^="https://www.yna.co.kr/reporter/list?"]') ||
      writer.querySelector("p") || !/^(?:[가-힣]{2,6}기자 구독 구독중 ){1,3}이전 다음$/u.test(text(writer)) ||
      !footer?.matches("p.txt-copyright.adrs") ||
      !/^제보는 카카오톡 okjebo <저작권자\(c\) 연합뉴스, 무단 전재-재배포, AI 학습 및 활용 금지> \d{4}\/\d\d\/\d\d \d\d:\d\d 송고 \d{4}년\d\d월\d\d일 \d\d시\d\d분 송고$/u.test(text(footer))) return null;
  writer.remove();
  footer.remove();
  for (const box of [...main.children]) {
    if (box.matches("aside") && /^aside-box\d{3}$/.test(box.className) && !text(box) && !box.querySelector("p")) box.remove();
    if (box.matches("div.comp-box.photo-group")) {
      const caption = only(box,"figure.image-zone01 > figcaption.desc-con");
      if (!caption || !box.querySelector("figure.image-zone01 img") ||
          box.querySelectorAll("p").length !== caption.querySelectorAll("p.txt-desc").length) return null;
      caption.remove();
      if (text(box) !== "이미지 확대") return null;
      box.remove();
    }
    if (box.matches("div.related-zone.rel")) {
      if (box.querySelector("p") || !box.querySelector("li a")) return null;
      for (const link of box.querySelectorAll('li > a[data-stat-code="mapping_related"]')) {
        if (!/^https:\/\/www\.yna\.co\.kr\/view\/AKR\d+$/.test(link.getAttribute("href") ?? "") ||
            link.children.length || text(link).length > 180) return null;
        link.remove();
      }
      if (text(box) !== "관련 뉴스") return null;
      box.remove();
    }
  }
  const email = main.lastElementChild;
  if (!email?.matches("p") || !/^[\w.-]+@yna\.co\.kr$/u.test(text(email))) return null;
  email.remove();
  const first = [...main.children].find(el=>el.matches("p"));
  if (!first || !/^\([가-힣]{2,8}=연합뉴스\) (?:[가-힣]{2,6} ){1,3}기자 = /u.test(text(first))) return null;
  return { signedKorean:true };
}

export function prepareEdition(host: string, main: Element): { lead?: string; signedKorean?: boolean } | null {
  if (host === "yna.co.kr") return yonhap(main);
  let signedKorean = false;
  if (!editionLayouts.some(([domain]) => domain === host)) return {};
  if (host === "tuoitre.vn") {
    // The mobile template can leave an empty paragraph in an empty aside.
    for (const box of [...main.children]) {
      if (box.matches("aside") && !box.attributes.length && box.children.length===1 &&
          box.firstElementChild?.matches("p:empty") && !box.firstElementChild.attributes.length &&
          !text(box)) box.remove();
    }
  }
  if (host === "hani.co.kr") {
    for (const button of main.querySelectorAll('figure > div > button[title="이미지 크게 보기"]')) {
      if (!button.closest('div[class^="ArticleDetailContent_imageContainer__"]') ||
          !button.className.includes("ArticleDetailContent_zoomButton__") || text(button) ||
          button.children.length!==1 || !button.firstElementChild?.matches('img[src^="/_next/static/media/zoom."]') ||
          !button.previousElementSibling?.matches("picture")) return null;
      button.remove();
    }
  }
  if (main.closest(".d-none") || main.querySelector("iframe,form,aside,nav,footer,[hidden],[aria-hidden=true],button")) return null;
  if (host === "tribune.com.pk") {
    if (!main.matches(".storypage > span.story-text") ||
        main.querySelector("blockquote,.twitter-tweet")) return null;
    const location = main.firstElementChild;
    if (location?.matches("strong.location-names") && !location.children.length &&
        /^[A-Z ]{3,35}:$/u.test(text(location))) {
      // Keep the dateline in the first paragraph without counting a new block.
      const first = location.nextElementSibling;
      if (!first?.matches("p")) return null;
      first.prepend(text(location) + " ");
      location.remove();
    }
    for (const p of main.querySelectorAll("p")) {
      const link = only(p, "a");
      if (link && /^https:\/\/tribune\.com\.pk\/story\/\d+\//.test(link.getAttribute("href") ?? "") &&
          text(p) === "Read: " + text(link) && p.firstElementChild?.matches("strong") &&
          text(p.firstElementChild) === "Read") p.remove();
      else if (/^(?:also )?read\s*:/i.test(text(p))) return null;
    }
  }
  if (host === "hani.co.kr") {
    if (!main.matches("article > div.article-text")) return null;
    for (const box of [...main.children]) {
      if (box.matches('div[class^="BaseAd_adWrapper__"],div[class^="ArticleDetailContent_ad"]') &&
          !box.querySelector("p") && /^(광고\s*){1,2}$/.test(text(box))) box.remove();
    }
    const last = main.lastElementChild;
    const mails = last ? [...last.querySelectorAll("a")] : [];
    if (last?.matches("p.text") && mails.length >= 1 && mails.length <= 2 &&
        mails.every(a=>a.getAttribute("href") === "mailto:"+text(a)) &&
        /^(?:[가-힣]{2,6} (?:선임)?기자 [\w.-]+@hani\.co\.kr ){1,2}$/u.test(text(last)+" ") &&
        text(last).match(/[\w.-]+@hani\.co\.kr/g)?.join(" ") === mails.map(text).join(" ")) {
      signedKorean = true;
      last.remove();
    }
  }
  if (host === "hani.co.kr" || host === "tuoitre.vn") {
    for (const photo of [...main.children]) {
      if (!photo.matches('div[class^="ArticleDetailContent_imageContainer__"],figure[type=Photo],div[type="photo-grid-album"]')) continue;
      const label = only(photo, "figcaption");
      if (!label || !photo.querySelector("img") || text(photo) !== text(label) ||
          photo.querySelectorAll("p").length !== label.querySelectorAll("p").length) return null;
      photo.remove();
    }
  }
  if (host === "tuoitre.vn") {
    if (!main.matches('[itemprop="articleBody"].afcbc-body')) return null;
    for (const box of [...main.children]) {
      if (box.matches('div.VCSortableInPreviewMode[type=VideoStream][data-vid^="cdn2.tuoitre.vn/"]')) {
        const caption = only(box, ".VideoCMS_Caption > p[data-placeholder]");
        if (!caption || box.querySelectorAll("p").length !== 1 || text(box) !== text(caption)) return null;
        box.remove();
      }
      if (box.matches(".readmore-body-box.d-none") && text(box) === "Đọc tiếp Về trang Chủ đề" &&
          !box.querySelector("p")) box.remove();
      if (!box.matches("div.VCSortableInPreviewMode[type=RelatedNewsBox],div.VCSortableInPreviewMode[type=RelatedOneNews]")) continue;
      const links = [...box.querySelectorAll("a")];
      const summary = only(box, "p.VCObjectBoxRelatedNewsItemSapo");
      if (!links.length || links.some(a => !a.getAttribute("href")?.startsWith("https://tuoitre.vn/")) ||
          box.querySelectorAll("p").length !== (summary ? 1 : 0)) return null;
      if (links.some(a => a.querySelector("p,h2,h3,blockquote") || text(a).length > 220)) return null;
      links.forEach(a => a.remove());
      summary?.remove();
      if (text(box)) return null;
      box.remove();
    }
  }
  if (host === "en.tengrinews.kz") {
    if (!main.matches(".content_main_inner > .content_main_text")) return null;
    for (const note of main.querySelectorAll("div.tn_info_material > span")) {
      if (note.children.length !== 1 || note.firstElementChild?.tagName!=="STRONG" ||
          text(note.firstElementChild)!=="Справка:" || note.querySelector("[hidden],[aria-hidden=true],[style]") ||
          note.attributes.length) return null;
      const p=main.ownerDocument.createElement("p");
      p.textContent=text(note);
      note.replaceWith(p);
    }
    for (const box of [...main.children]) {
      if (box.matches("div#comm.content_main_text_tags") && !box.querySelector("p")) {
        for (const tag of box.querySelectorAll('a[href^="/tag/"]')) tag.remove();
        if (text(box)) return null;
        box.remove();
      } else if (box.matches("div.preferred-source") && !box.querySelector("p") &&
          text(box) === "Add us to your preferred sources on Google Add") box.remove();
      else if (box.matches('div[data-model=news][data-id]') && !box.children.length && !text(box)) box.remove();
    }
  }
  // Do not let an unrecognized recommendation or hidden paragraph survive
  // simply because the rest of the story has a low link density.
  if (main.querySelector(".d-none") || [...main.querySelectorAll("p")].some(p =>
    [...p.querySelectorAll("a")].some(a => text(a) && text(a) === text(p)))) return null;
  if (host === "tuoitre.vn" || host === "en.tengrinews.kz") {
    const vn = host === "tuoitre.vn";
    const root = main.closest(vn ? ".detail__cmain" : ".content_main");
    const lead = root && only(root, vn ? 'p.detail-sapo[itemprop=description]' : ".content_main_desc");
    if (!lead || !text(lead) || main.contains(lead) || lead.querySelector("script,iframe,form,button,img,[hidden],[aria-hidden=true]") ||
        lead.closest('[hidden],[aria-hidden=true],[style],.d-none') || lead.querySelector("[style],.d-none") ||
        (!vn && lead.querySelectorAll("p").length !== 1)) return null;
    return { lead: text(lead) };
  }
  return { signedKorean };
}
