import { expect, test } from "bun:test";
import { cleanReaderParagraphs, normalizeReaderText } from "./readerText";
import { fetchArticle, translateArticle } from "../../client/src/api";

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

const escaped = String.raw`\u0627\u0644\u0642\u0627\u0647\u0631\u0629 19.<\/p>`;
test("Arabic reader text and nested encoding", () => {
  expect(normalizeReaderText(escaped)).toBe("القاهرة 19.");
  expect(normalizeReaderText(escaped.replaceAll("\\","\\\\"))).toBe("القاهرة 19.");
  for (const s of ["القاهرة", "示例 \\u0641", "C:\\news", "abc \\u12", "<strong>正文</strong>"])
    expect(normalizeReaderText(s)).toBe(s);
  expect(normalizeReaderText("\\u003c"+escaped)).toStartWith("\\u003c");
});
test("cached article and translation input share decoded paragraphs", async () => {
  const original = globalThis.fetch;
  const url = "https://example.org/story";
  let sent;
  try {
    globalThis.fetch = (async (_, opts) => {
      if (opts?.body) sent = JSON.parse(String(opts.body)).paragraphs;
      return Response.json(opts?.body ? {ok:false} : {paragraphs:[escaped], finalUrl:url});
    }) as typeof fetch;
    const a = await fetchArticle({url,originalUrl:url,title:"test",source:"test"});
    await translateArticle(url,a.paragraphs,"zh","ar");
    expect(sent).toEqual(["القاهرة 19."]);
  } finally { globalThis.fetch = original; }
});
