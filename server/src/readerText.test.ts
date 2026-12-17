import { expect, test } from "bun:test";

test("Yahoo delimiters, encoded versions and empty placeholders preserve prose", () => {
  const raw = ["<!-- HTML_TAG_START -->正文<!-- HTML_TAG_END -->", "&amp;lt;!-- HTML_TAG_START --&amp;gt;中文&#60;!-- HTML_TAG_END --&#62;", "<!-- -->", "a <!-- note --> b"];
  const clean = cleanReaderParagraphs(raw, "https://example.org/");
  expect(clean).toEqual(["正文", "中文", "a <!-- note --> b"]);
  expect(cleanReaderParagraphs(clean, "")).toEqual(clean);
});

test("Yahoo flattened byline requires a matching slug and complete metadata", () => {
  const url = "https://finance.yahoo.com/markets/article/markets-open-on-monday-123456.html";
  const lead = "Markets open on Monday Jane Doe · Reporter Mon, December 14, 2026 at 1:28 PM EST 3 min read Stocks rose.";
  expect(cleanReaderParagraphs([lead], url)).toEqual(["Stocks rose."]);
  for (const other of [url.replace("yahoo", "example"), url.replace("markets-open", "markets-close")])
    expect(cleanReaderParagraphs([lead], other)).toEqual([lead]);
  expect(cleanReaderParagraphs(["3 min read Stocks rose."], url)).toEqual(["3 min read Stocks rose."]);
});
import { cleanReaderParagraphs, normalizeReaderText } from "./readerText";
import { fetchArticle, translateArticle } from "../../client/src/api";
import { cleanTextParagraphs } from "./article";

test("decode before paragraph caps without increasing the cap", () => {
  const text = "القاهرة اليوم ".repeat(50).trim();
  const encoded = text.replace(/[\u0600-\u06ff]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4,"0"));
  expect(encoded.length).toBeGreaterThan(2000);
  expect(cleanTextParagraphs([encoded])).toEqual([text]);
  expect(cleanTextParagraphs([text.repeat(4)])[0].length).toBe(2000);
});

test("only remove an exact truncated overlap on the affected publisher", () => {
  const url = "https://www.almasryalyoum.com/news/details/11";
  const fragment = "وفي هذا اليوم أعلنت إدارة المسرح مشاركة فرقة مسرحية";
  const lead = "افتتاح المهرجان.";
  const next = fragment + " جديدة.";
  const raw = [lead + "  " + fragment + "…", next];
  expect(cleanReaderParagraphs(raw, url)).toEqual([lead, next]);
  expect(cleanReaderParagraphs(raw, "https://example.org/")).toEqual(raw);
  const incomplete = [raw[0], fragment.slice(0,-3) + " مختلف"];
  expect(cleanReaderParagraphs(incomplete,url)).toEqual(incomplete);
});

test("Egyptian numbered related headlines without punctuation preserve subsequent paragraphs", () => {
  const url = "https://www.almasryalyoum.com/news/details/11";
  const card = "خبر المسرح. أخبار متعلقة 17 فيلما تتنافس على جوائز المهرجان الدولي لأفلام الطلبة نجمة تتألق في أحدث حفلاتها بالقاهرة مطرب يواصل تألقه في حفلات لبنان بحضور كامل العدد";
  const sentence = "خبر المسرح. أخبار متعلقة بالمهرجان.";
  expect(cleanReaderParagraphs([card, sentence, "أخبار متعلقة 12 يوما فقط"], url))
    .toEqual(["خبر المسرح.", sentence, "أخبار متعلقة 12 يوما فقط"]);
  expect(cleanReaderParagraphs([card], "https://example.org/")).toEqual([card]);
});

test("publisher cards stop at paragraph boundaries, retain article text and numbering", () => {
  const url = "https://www.almasryalyoum.com/news/details/4437756";
  const text = "المادة 47. أخبار متعلقة عنوان (تفاصيل) عنوان آخر";
  const raw = [text, "<!--comp--><!--for-->1- المادة<!--/for-->", "&lt;!--/it--&gt;", "Meta WhatsApp"];
  const clean = cleanReaderParagraphs(raw, url);
  expect(clean).toEqual(["المادة 47.", "1- المادة", "Meta WhatsApp"]);
  expect(cleanReaderParagraphs(clean, url)).toEqual(clean);
  expect(cleanReaderParagraphs([text], "https://example.org/")).toEqual([text]);
  expect(cleanReaderParagraphs(["أخبار متعلقة بالاقتصاد", "中文<!--if-->正文<!--/if-->"], url))
    .toEqual(["أخبار متعلقة بالاقتصاد", "中文正文"]);
  expect(normalizeReaderText("<!--comp-->\\u0627\\u0644\\u0642\\u")).toBe("الق…");
});

test("Masry serialized lead keeps headings and numbered paragraphs once", () => {
  const url = "https://www.almasryalyoum.com/news/details/4437756";
  const tail = String.raw`\",\"article_custom_fields\":\"{\\\"seo_meta_keywords\\\":[\\\"\\\"],\\\"feat`;
  const lead = "مقدمة <\\\\/h3> المادة 47. عنوان <\\\\/h3> 1-أ 2-ب <\\\\/ol> الخاتمة.";
  const rest = ["المادة 47.", "1-أ", "2-ب", "الخاتمة."];
  const input = [lead + tail, ...rest];
  const result = cleanReaderParagraphs(input, url);
  expect(result).toEqual(["مقدمة", rest[0], "عنوان", ...rest.slice(1)]);
  expect(cleanReaderParagraphs(result, url)).toEqual(result);
  expect(cleanReaderParagraphs(input, "https://example.org/")).toEqual(input);
  expect(cleanReaderParagraphs([lead + tail, "فقرة أخرى", "خاتمة"], url))
    .toEqual(["مقدمة", "المادة 47. عنوان", "1-أ 2-ب", "الخاتمة.", "فقرة أخرى", "خاتمة"]);
  const prose = ['شرح "seo_meta_keywords": مثال', 'مثال ","article_custom_fields":{} نص'];
  expect(cleanReaderParagraphs(prose, url)).toEqual(prose);
  expect(cleanReaderParagraphs(['خبر.","article_custom_fields":{"seo_meta_title":[]}}'], url)).toEqual(["خبر."]);
});

const escaped = String.raw`\u0627\u0644\u0642\u0627\u0647\u0631\u0629 19.<\/p>`;
test("Arabic reader text and nested encoding", () => {
  expect(normalizeReaderText(escaped)).toBe("القاهرة 19.");
  expect(normalizeReaderText(escaped.replaceAll("\\","\\\\"))).toBe("القاهرة 19.");
  for (const s of ["القاهرة", "示例 \\u0641", "C:\\news", "abc \\u12", "<strong>正文</strong>"])
    expect(normalizeReaderText(s)).toBe(s);
  expect(normalizeReaderText("\\u003c"+escaped)).toStartWith("\\u003c");
});
test("published cache stores decoded paragraphs, translation binds to publication id", async () => {
  const original = globalThis.fetch;
  const url = "https://example.org/story";
  let sent;
  const publicationId = "pub-v1";
  try {
    globalThis.fetch = (async (_, opts) => {
      if (opts?.body) sent = JSON.parse(String(opts.body));
      return Response.json(opts?.body ? {ok:false} : {publicationId,contentStatus:"SUCCESS_FULL",paragraphs:cleanReaderParagraphs([escaped],url),finalUrl:url});
    }) as typeof fetch;
    const a = await fetchArticle({publicationId,url,originalUrl:url,title:"test",source:"test"});
    await translateArticle(url,a.paragraphs,"zh","ar",publicationId);
    expect(sent).toEqual({url,targetLang:"zh",sourceLang:"ar",publicationId});
    expect(a.paragraphs).toEqual(["القاهرة 19."]);
  } finally { globalThis.fetch = original; }
});
