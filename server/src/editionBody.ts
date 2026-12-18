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

export function prepareEdition(host: string, main: Element): { lead?: string } | null {
  if (!editionLayouts.some(([domain]) => domain === host)) return {};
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
    const mail = last && only(last, "a");
    if (last?.matches("p.text") && mail && mail.getAttribute("href") === "mailto:" + text(mail) &&
        /^[가-힣]{2,6} (?:선임)?기자 [\w.-]+@hani\.co\.kr$/u.test(text(last))) last.remove();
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
  return {};
}
