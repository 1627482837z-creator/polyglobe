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

test("尾部样板簇截断：订阅推广/Google提示/相关列表/作者栏（mainichi形态）", () => {
  const body = [
    "国際司法裁判所は19日、ミャンマーによるロヒンギャへの迫害をジェノサイドと認定する判決を下した。",
    "迫害を法的にジェノサイドと認定するには意図の証明が不可欠で、証拠の評価が最大の争点となった。",
    "2017年の軍事作戦では推計1万人が死亡し、70万人以上が隣国バングラデシュへ逃れたとされる。",
  ];
  const tail = [
    "1日約35円！ 月額1,078円（税込）読み放題",
    "Google検索で毎日新聞の記事を優先的に表示できます。",
    "なぜ国連事務総長は選出されないのか 常任理事国それぞれの思惑",
    "子どもへの暴力…高い壁を越えた「ジェノサイド」認定 11/19 23:17・730名の5歳以下が1カ月で死亡…国際法廷「破壊集団」認定 11/20 07:27・なぜミャンマーは「ロヒンギャ」と呼ばないのか 11/21 18:29・国際司法裁が命じても帰還できないロヒンギャ 11/21 05:00",
    "あわせて読みたい 連載・現在世界は動揺の中 すべて見る この記事の筆者・小泉大",
    "残り809文字（全文1680文字）",
    "分享让更多人看到",
  ];
  expect(cleanReaderParagraphs([...body, ...tail], "https://mainichi.jp/articles/x")).toEqual(body);
  expect(cleanTextParagraphs([...body, ...tail])).toEqual(body);
});

test("文中插入订阅推广只删该段，其后正文保留；正文讨论订阅价格不误删", () => {
  const b1 = "政府は新しい経済対策を発表し、物価高への対応を最優先課題に据える方針を示した。";
  const b2 = "野党は財源の裏付けが不十分だと批判し、国会での徹底審議を求める構えを見せている。";
  const b3 = "専門家は効果が表れるまで時間がかかると指摘し、追加策の必要性にも言及している。";
  const promo = "1日約35円！ 月額1,078円（税込）読み放題";
  expect(cleanReaderParagraphs([b1, promo, b2, b3], "https://example.org/")).toEqual([b1, b2, b3]);
  const discuss = "動画配信大手は月額1,078円の新プランを発表し、読み放題の電子書籍サービスとの連携で加入者増を狙うと説明した。業界では価格競争の激化が予想され、他社も追随する可能性があるとみられている。";
  expect(cleanReaderParagraphs([b1, discuss, b2], "https://example.org/")).toEqual([b1, discuss, b2]);
  const googleBody = "Google検索の表示順位を巡り、規制当局は優先表示の仕組みが競争を歪めていないか調査を始めた。";
  expect(cleanReaderParagraphs([b1, googleBody, b2], "https://example.org/")).toEqual([b1, googleBody, b2]);
});

test("ANTARA 只清末尾独立版权声明；保留紧邻的短正文和站外同文", () => {
  const url = "https://www.antaranews.com/berita/a";
  const body = ["Pemerintah mengumumkan perkembangan baru pada Sabtu.", "Pertemuan akan dilanjutkan besok."];
  const disclaimer = "Dilarang keras mengambil konten, melakukan crawling atau pengindeksan otomatis untuk AI di situs web ini tanpa izin tertulis dari Kantor Berita ANTARA.";
  expect(cleanReaderParagraphs([...body, disclaimer], url)).toEqual(body);
  expect(cleanReaderParagraphs([body[0], disclaimer, body[1]], url)).toEqual([body[0], disclaimer, body[1]]);
  expect(cleanReaderParagraphs([...body, disclaimer], "https://example.org/")).toEqual([...body, disclaimer]);
  expect(cleanReaderParagraphs([...body, `“${disclaimer}”`], url)).toEqual([...body, `“${disclaimer}”`]);
});

test("The Witness 只清同名作者简介双段，不截断正常报道", () => {
  const url = "https://witness.co.za/news/a";
  const body = ["The provincial authorities confirmed the rescue operation on Saturday.", "Police have opened an investigation."];
  const bio = "Kayla Shaw is a junior reporter and digital assistant at The Witness. She has been with The Witness for over a year.";
  const degree = "Kayla holds a degree in Bachelor of Arts at Varsity College and specialised in English and Communication Sciences.";
  expect(cleanReaderParagraphs([...body, bio, degree], url)).toEqual(body);
  const card = "ALSO READ | Emergency advice for residents travelling during the holidays";
  const quote = "A witness told officials to also read the council minutes about the rescue.";
  expect(cleanReaderParagraphs([body[0],card,quote,body[1],bio,degree],url)).toEqual([body[0],quote,body[1]]);
  expect(cleanReaderParagraphs([body[0],card,body[1]],"https://other.example/story")).toEqual([body[0],card,body[1]]);
  expect(cleanReaderParagraphs([...body, bio, degree.replace("Kayla", "Nina")], url)).toEqual([...body, bio, degree.replace("Kayla", "Nina")]);
  expect(cleanReaderParagraphs([...body, bio, degree], "https://elsewhere.test/")).toEqual([...body, bio, degree]);
  expect(cleanReaderParagraphs([body[0], bio, degree, body[1]], url)).toEqual([body[0], bio, degree, body[1]]);
});
