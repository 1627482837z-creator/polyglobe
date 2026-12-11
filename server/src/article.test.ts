import { describe, expect, test} from "bun:test";
import { cleanTextParagraphs, extractArticleRegex, extractStructuredBody, isCodeJunk} from "./article";

// 2026-12-11 乱码杂质回归：线上实测央视混播放器 JS、中新网混畅言
// 评论 JS、BBC 混图片说明样板。修法是正文出口统一过滤，见 article.ts。

const BODY =
"这是正文第一段，内容足够长用来通过段落长度过滤，讲述事件的来龙去脉和各方反应，记者在现场发回报道。";
const BODY2 =
"这是正文第二段，继续补充背景信息和后续安排，相关部门表示将进一步跟进处理，并及时公布最新进展情况。";

describe("正文杂质过滤（2026-12-11）", () => {
test("央视播放器 JS 段落被丢弃，正文保留", () => {
const playerJs =
'var isHttps = location.href.indexOf("https") > -1; var playerParas = {divId: "myFlash", w: "100%", h: "100%"}; window.player = createPlayer(playerParas);';
const out = cleanTextParagraphs([BODY, playerJs, BODY2]);
expect(out).toEqual([BODY, BODY2]);
});

test("中新网畅言评论 JS：发表评论处截断，其后全丢", () => {
const commentJs =
"发表评论 var _config = {categoryId: 'gj'}; window.changyan.api.config({appid: 'x'});";
const out = cleanTextParagraphs([BODY, BODY2, commentJs, "评论区后面的杂质段落内容足够长也不该出现在这里啊。"]);
expect(out).toEqual([BODY, BODY2]);
});

test("【编辑: 署名处截断，署名前正文保留", () => {
const out = cleanTextParagraphs([BODY, BODY2 + "\u3010\u7f16\u8f91:\u5f20\u4e09\u3011", "责任编辑后续的页脚杂质段落，长度足够也不该被收进正文里来。"]);
expect(out).toEqual([BODY, BODY2]);
});

test("BBC 图片说明/视频样板被丢弃", () => {
const out = cleanTextParagraphs([
"Image source, Reuters Image caption, A crowd gathered outside the building on Tuesday morning.",
"To play this video you need to enable JavaScript in your browser and consider upgrading.",
BODY,
BODY2,
]);
expect(out).toEqual([BODY, BODY2]);
});

test("CSS 规则段落被丢弃", () => {
const css = ".cf_tit h1 a:link{color:#212121;text-decoration:none}.cf_tit h1 a:hover{color:#c00}";
const out = cleanTextParagraphs([BODY, css, BODY2]);
expect(out).toEqual([BODY, BODY2]);
});

test("科技正文讨论代码不误杀（单特征）", () => {
const tech =
"工程师解释说，浏览器里的 window 对象是全局入口，这次故障正是因为旧代码直接改了它，导致页面在部分机型上白屏，修复版已经推送。";
expect(isCodeJunk(tech)).toBe(false);
expect(cleanTextParagraphs([tech, BODY])).toEqual([tech, BODY]);
});

test("extractArticleRegex：script 字符串正文保留、播放器段落不混入", () => {
const html = `<html><head><title>测试标题 - 央视网</title></head><body>
<script>var html = "<p>${BODY}${BODY}</p><p>${BODY2}${BODY2}</p>";</script>
<p>var isHttps = location.href; var playerParas = {divId: "myFlash"}; window.x = playerParas;</p>
</body></html>`;
const { paragraphs} = extractArticleRegex(html, "测试标题");
expect(paragraphs.join("")).toContain("正文第一段");
expect(paragraphs.join("")).not.toContain("playerParas");
});

test("Readability 路径同款清洗：实体解码 + 杂质过滤", () => {
const out = cleanTextParagraphs([
"&ldquo;引号段落&rdquo;内容足够长，这是用来验证实体解码在清洗出口生效的测试段落文本。",
"Image caption, Something happened somewhere in the world today according to officials.",
]);
expect(out).toHaveLength(1);
expect(out[0]).toContain("\u201c引号段落\u201d");
});
});

describe("结构化正文兜底（RIA 类 div/JSON-LD）", () => {
test("div.article__text 段落块可提取（无 <p>）", () => {
const html = `<html><body><div class="article__text">Это первый абзац новости, достаточно длинный для прохождения фильтра длины абзаца в извлечении.</div><div class="article__text">Это второй абзац с подробностями события и комментариями официальных лиц и очевидцев происшествия.</div></body></html>`;
const out = extractStructuredBody(html);
expect(out).toHaveLength(2);
expect(out[0]).toContain("первый абзац");
});
test("JSON-LD articleBody 可提取", () => {
const body = "First paragraph of the structured article body with enough detail about the event and reactions.\\nSecond paragraph continues with background information and what happens next according to officials.";
const html = `<html><head><script type="application/ld+json">${JSON.stringify({"@type":"NewsArticle",articleBody:body.replace(/\\n/g,"\n")})}</script></head><body></body></html>`;
const out = extractStructuredBody(html);
expect(out.join("")).toContain("First paragraph");
});
test("无结构化正文返回空数组不编造", () => {
expect(extractStructuredBody("<html><body><p>短</p></body></html>")).toEqual([]);
});
});

import { extractFeedBody } from "./article";
describe("extractFeedBody", () => {
  const para = "นี่คือเนื้อหาข่าวภาษาไทยที่ยาวพอสำหรับการทดสอบระบบ ".repeat(6);
  test("合格全文通过", () => {
    const html = `<p>${para}</p><p>${para}เพิ่มเติม</p><script>var x=1;</script>`;
    const r = extractFeedBody(html, "标题", "https://example.com/a");
    expect(r).not.toBeNull();
    expect(r!.paragraphs.length).toBeGreaterThanOrEqual(2);
  });
  test("摘要拒绝", () => {
    expect(extractFeedBody(`<p>${para}</p>`, "t", "https://example.com/a")).toBeNull();
    expect(extractFeedBody(`<p>${para}</p><p>${para} […]</p>`, "t", "https://example.com/a")).toBeNull();
  });
});
