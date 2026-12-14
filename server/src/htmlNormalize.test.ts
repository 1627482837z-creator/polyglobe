import { describe, expect, test } from "bun:test";
import { htmlToTextParagraphs, normalizeHtmlText, normalizeParagraphs } from "./htmlNormalize";
import { extractStructuredBody, cleanTextParagraphs } from "./article";

const BIO =
  '<p>Una feria de Navidad instalada cerca del estero, <a href="https://www.gobiernovalparaiso.cl/" rel="noopener" target="_blank">región de Valparaíso</a>, quedó inundada.</p>' +
  '<p><span class="destacador">Comerciantes</span> reportaron <strong>pérdida total</strong> de sus productos.</p>';

describe("htmlNormalize 正文清洗专项", () => {
  test("1 BioBioChile 真实样本：标签全清、内容无丢失", () => {
    const paras = htmlToTextParagraphs(BIO);
    expect(paras).toHaveLength(2);
    expect(paras.join(" ")).not.toMatch(/<[^>]+>/);
    expect(paras[0]).toContain("región de Valparaíso");
    expect(paras[1]).toContain("Comerciantes reportaron pérdida total");
  });
  test("1b JSON-LD articleBody 含 HTML 经结构化提取不再带标签", () => {
    const html = `<script type="application/ld+json">${JSON.stringify({ articleBody: BIO.repeat(2) })}</script>`;
    const paras = extractStructuredBody(html);
    expect(paras.length).toBeGreaterThan(0);
    expect(paras.join(" ")).not.toMatch(/<[^>]+>|destacador/);
  });
  test("2 完整 HTML 段落与结构保留", () => {
    const paras = htmlToTextParagraphs(
      "<p>第一段<strong>强调</strong>与<em>斜体</em></p><ul><li>甲</li><li>乙</li></ul><ol><li>一</li><li>二</li></ol><blockquote>引言</blockquote>",
    );
    expect(paras[0]).toBe("第一段强调与斜体");
    expect(paras).toContain("• 甲");
    expect(paras).toContain("1. 一");
    expect(paras).toContain("2. 二");
    expect(paras).toContain("> 引言");
  });
  test("3 不完整/截断 HTML 容错", () => {
    const paras = htmlToTextParagraphs("<p>未闭合段落<strong>加粗未闭合");
    expect(paras.join(" ")).toContain("未闭合段落加粗未闭合");
    expect(paras.join(" ")).not.toContain("<strong>");
  });
  test("4 实体编码标记与实体文本", () => {
    const paras = htmlToTextParagraphs("&lt;p&gt;caf&eacute; &amp; t&eacute;&lt;/p&gt;");
    expect(paras).toEqual(["café & té"]);
  });
  test("5 嵌套 strong/span/a", () => {
    expect(normalizeHtmlText('<p><span><strong><a href="https://x.cl">嵌套文字</a></strong></span></p>')).toBe("嵌套文字");
  });
  test("6 空标签与重复标签", () => {
    const paras = htmlToTextParagraphs("<p></p><p><span></span>正文</p><p>正文</p>");
    expect(paras).toEqual(["正文", "正文"]);
  });
  test("7 恶意 script/事件属性/危险 URL 不进入文本", () => {
    const paras = htmlToTextParagraphs(
      '<p onclick="alert(1)">安全正文</p><script>alert(2)</script><iframe src="https://evil"></iframe><p><a href="javascript:alert(3)">链接文字</a></p>',
    );
    const joined = paras.join(" ");
    expect(joined).toContain("安全正文");
    expect(joined).toContain("链接文字");
    expect(joined).not.toMatch(/alert|javascript|onclick|evil/);
  });
  test("8 纯文本不误处理（含数学符号）", () => {
    expect(htmlToTextParagraphs("温度 1 < 2 且 3 > 0，今天晴。")).toEqual(["温度 1 < 2 且 3 > 0，今天晴。"]);
  });
  test("9/10 翻译输入与回退共用规范化（normalizeParagraphs）", () => {
    const out = normalizeParagraphs([BIO]);
    expect(out.join(" ")).not.toMatch(/<[^>]+>/);
    expect(out.length).toBe(2);
  });
  test("11 段落契约手机端：长链接文字不带 href 属性串", () => {
    const out = normalizeHtmlText('<p>见<a href="https://example.com/very/long/path">原文报道</a>说明</p>');
    expect(out).toBe("见原文报道说明");
  });
  test("12 多语言正文", () => {
    const paras = htmlToTextParagraphs("<p>日本語の本文です。</p><p>Texto en español con ñ.</p><p>中文正文段落。</p>");
    expect(paras).toHaveLength(3);
  });
  test("cleanTextParagraphs 统一出口清标签", () => {
    const paras = cleanTextParagraphs([BIO]);
    expect(paras.join(" ")).not.toMatch(/<[^>]+>|destacador/);
  });
});
