import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import {
  BoundedSemaphore,
  MAX_ARTICLE_BODY_BYTES,
  MAX_BODY_BYTES,
  ResponseTooLargeError,
  readArticleBodyCapped,
  readBodyCapped,
  readStreamCapped,
} from "./limits";
import { decompressCapped } from "./proxyFetch";
import { extractArticleRegex, truncatedContentIsReadable } from "./article";
import { extractPageTitle, titleMatchScore, titlesMatch, titlesRenamedSameStory } from "./resolveUrl";

// V2（2026-12-12）：默认 2MB 不变，文章页有界流式续读至解压 6MB。
// 覆盖：流式上限、解压炸弹、超时、截断正文质量、超限恢复、普通页面不受影响。

function streamOf(chunks: Uint8Array[], onPull?: () => void): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      onPull?.();
      if (i < chunks.length) controller.enqueue(chunks[i++]);
      else controller.close();
    },
  });
}

const PARA =
  "Officials said the investigation is continuing and more details will be released " +
  "as they become available, while residents described a chaotic scene on Tuesday. ";

function articleHtml(padBytes: number, bodyFirst = true): string {
  const body = `<article>${[1, 2, 3, 4]
    .map((n) => `<p>Part ${n}: ${PARA.repeat(3)} This is section number ${n} of the report.</p>`)
    .join("")}</article>`;
  const pad = `<!--${"x".repeat(padBytes)}-->`;
  return `<html><head><title>Big Page Story - Example News</title></head><body>${
    bodyFirst ? body + pad : pad + body
  }</body></html>`;
}

describe("V2 有界流式读取", () => {
  test("普通页面不受影响：默认口径 2MB 内正常读完、超 2MB 仍抛错", async () => {
    const small = new Response("hello");
    expect((await readBodyCapped(small)).toString()).toBe("hello");
    const big = new Response(new Uint8Array(MAX_BODY_BYTES + 1));
    await expect(readBodyCapped(big)).rejects.toBeInstanceOf(ResponseTooLargeError);
  });

  test("超限恢复：3MB 文章页（旧口径整页失败）完整读回且可提取正文", async () => {
    const html = articleHtml(3_000_000);
    const res = new Response(html, { headers: { "content-type": "text/html" } });
    const out = await readArticleBodyCapped(res);
    expect(out.truncated).toBe(false);
    expect(out.bytes).toBe(Buffer.byteLength(html));
    const { paragraphs } = extractArticleRegex(out.buf.toString("utf8"), "Big Page Story");
    expect(paragraphs.join("").length).toBeGreaterThan(600);
  });

  test("流式上限：超 6MB 读到上限即停，标记 truncated，不继续拉取", async () => {
    let pulls = 0;
    const chunk = new Uint8Array(1_000_000).fill(97);
    const body = streamOf(Array.from({ length: 20 }, () => chunk), () => pulls++);
    const out = await readStreamCapped(body, {
      maxBytes: MAX_ARTICLE_BODY_BYTES,
      allowTruncate: true,
    });
    expect(out.truncated).toBe(true);
    expect(out.bytes).toBe(MAX_ARTICLE_BODY_BYTES);
    // 20MB 源只拉了约 6-7 个 chunk 就停，没有读完整体
    expect(pulls).toBeLessThan(10);
  });

  test("非截断模式超限抛错（RSS 等默认路径语义不变）", async () => {
    const body = streamOf([new Uint8Array(100), new Uint8Array(100)]);
    await expect(readStreamCapped(body, { maxBytes: 150 })).rejects.toBeInstanceOf(
      ResponseTooLargeError,
    );
  });

  test("压缩上限：Content-Encoding 非 identity 且压缩 CL 超 2MB 直接失败", async () => {
    const res = new Response("x", {
      headers: { "content-encoding": "br", "content-length": "3000000" },
    });
    await expect(readArticleBodyCapped(res)).rejects.toBeInstanceOf(ResponseTooLargeError);
  });

  test("解压炸弹（直连口径）：解压流远超 6MB 时在 6MB 处截断，内存有界", async () => {
    // 模拟 Bun 自动解压后的流：压缩侧很小、解压侧 50MB
    const chunk = new Uint8Array(1_000_000);
    const body = streamOf(Array.from({ length: 50 }, () => chunk));
    const out = await readStreamCapped(body, {
      maxBytes: MAX_ARTICLE_BODY_BYTES,
      allowTruncate: true,
    });
    expect(out.bytes).toBe(MAX_ARTICLE_BODY_BYTES);
    expect(out.truncated).toBe(true);
  });

  test("解压炸弹（代理口径）：gzip 高压缩比在解压上限处截断/抛错", async () => {
    const bomb = gzipSync(Buffer.alloc(20_000_000, 97));
    expect(bomb.length).toBeLessThan(100_000); // 压缩侧极小
    const truncated = await decompressCapped(bomb, "gzip", MAX_ARTICLE_BODY_BYTES, true);
    expect(truncated.truncated).toBe(true);
    expect(truncated.buf.length).toBe(MAX_ARTICLE_BODY_BYTES);
    await expect(
      decompressCapped(bomb, "gzip", MAX_ARTICLE_BODY_BYTES, false),
    ).rejects.toBeInstanceOf(ResponseTooLargeError);
    // 正常 gzip 不受影响
    const normal = await decompressCapped(gzipSync("hello world"), "gzip", 1_000_000, true);
    expect(normal.buf.toString()).toBe("hello world");
    expect(normal.truncated).toBe(false);
  });

  test("超时：慢滴漏流在 timeoutMs 后取消并抛 aborted", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("<html>"));
        // 之后永不 enqueue/close，模拟慢滴漏
      },
    });
    const t0 = Date.now();
    await expect(
      readStreamCapped(body, { maxBytes: 1_000_000, allowTruncate: true, timeoutMs: 150 }),
    ).rejects.toThrow("aborted");
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  test("截断正文质量门：正文在截断点前通过、在截断点后如实降级", async () => {
    const early = await readArticleBodyCapped(new Response(articleHtml(7_000_000, true)));
    expect(early.truncated).toBe(true);
    const earlyParas = extractArticleRegex(early.buf.toString("utf8"), "Big Page Story").paragraphs;
    expect(truncatedContentIsReadable(earlyParas)).toBe(true);

    const late = await readArticleBodyCapped(new Response(articleHtml(7_000_000, false)));
    expect(late.truncated).toBe(true);
    let lateParas: string[] = [];
    try {
      lateParas = extractArticleRegex(late.buf.toString("utf8"), "Big Page Story").paragraphs;
    } catch {
      lateParas = [];
    }
    expect(truncatedContentIsReadable(lateParas)).toBe(false);
    // 碎片段落也不虚标
    expect(truncatedContentIsReadable(["short nav text here ok", "another fragment here"])).toBe(false);
  });

  test("并发信号量：上限内放行、超限排队、排队超时返回 null、释放后补位", async () => {
    const sem = new BoundedSemaphore(2);
    const r1 = await sem.acquire(100);
    const r2 = await sem.acquire(100);
    expect(r1).not.toBeNull();
    expect(r2).not.toBeNull();
    expect(await sem.acquire(80)).toBeNull(); // 满员排队超时
    const pending = sem.acquire(1_000);
    r1!();
    const r3 = await pending;
    expect(r3).not.toBeNull();
    expect(sem.activeCount).toBe(2);
    r2!();
    r3!();
    r3!(); // 幂等
    expect(sem.activeCount).toBe(0);
  });
});

describe("标题校验误杀修复（撇号截断）", () => {
  test("og:title 含撇号不截断（ANSA 意大利语标题）", () => {
    const html =
      `<html><head><meta property="og:title" content="Sparatoria in un centro islamico a Milwaukee, morto l'attentatore - ANSA">` +
      `<title>ANSA.it</title></head><body></body></html>`;
    const title = extractPageTitle(html);
    expect(title).toContain("morto l'attentatore");
    expect(
      titlesMatch(
        "Sparatoria in un centro islamico a Milwaukee, due morti tra cui l'attentatore",
        title,
      ),
    ).toBe(true);
  });

  test("真错配仍拦截：无关标题不匹配（不放宽防错配标准）", () => {
    expect(titlesMatch("Senate passes funding bill to avert shutdown", "Radware Captcha Page")).toBe(false);
    expect(
      titlesMatch(
        "One killed in shooting at Milwaukee Islamic centre in US; suspect shot dead",
        "Gunman bearing swastika kills one in targeted attack on Milwaukee mosque",
      ),
    ).toBe(false); // 发布方改题仍按保守口径拦截，不靠猜测放行
  });
});

describe("titleMatchScore 留痕分数（阶段1.3第二批，只记录不判定）", () => {
  test("相等=1、无关低分、空标题=null", () => {
    expect(titleMatchScore("Senate passes funding bill", "Senate passes funding bill")).toBe(1);
    const low = titleMatchScore("Senate passes funding bill to avert shutdown", "Radware Captcha Page");
    expect(low).not.toBeNull();
    expect(low!).toBeLessThan(0.45);
    expect(titleMatchScore("", "Anything")).toBeNull();
    expect(titleMatchScore("Anything", "")).toBeNull();
  });
  test("包含关系分数高于 Dice 阈值，与 titlesMatch 结论一致", () => {
    const e = "菲律宾发生运钞车劫案";
    const a = "菲律宾发生运钞车劫案 央视网";
    expect(titlesMatch(e, a)).toBe(true);
    expect(titleMatchScore(e, a)!).toBeGreaterThanOrEqual(0.45);
  });
});

describe("titlesRenamedSameStory 原站改稿兜底（2026-12-23 Hankyoreh 修复）", () => {
  // 线上真实案例：快照旧标题、页面 14 分钟后被原站改成新标题，bigram Dice 0.375
  // 跌破 titlesMatch 的 0.45 阈值，被误判“张冠李戴”；正文仍覆盖旧标题二元组 52.6%。
  const OLD = "아틀라스 다음은 로보택시…CES서 데뷔 예고";
  const NEW = "아틀라스 배웅 받으며 출발 ‘로보택시’…현대차, CES 2027 주역 공개";
  const BODY =
    "현대차는 23일 아틀라스 다음은 로보택시라며 CES 2027에서 로보택시를 공개하겠다고 밝혔다. " +
    "아틀라스 배웅을 받으며 출발한 로보택시는 CES서 데뷔 예고를 마쳤고, 현대차는 이번 전시에서 로보택시 주역 공개를 예고했다. " +
    "업계에 따르면 이번 발표는 자율주행 사업의 다음 단계를 알리는 신호로 풀이된다.";

  test("真实改稿案例：titlesMatch 判不匹配，兜底放行", () => {
    expect(titlesMatch(OLD, NEW)).toBe(false);
    expect(titlesRenamedSameStory(OLD, NEW, BODY)).toBe(true);
  });

  test("正文与旧标题无关 / 正文过短 / 标题完全没有重叠 → 不放行", () => {
    // 正文没讲旧标题那件事（张冠李戴仍要拦）
    expect(
      titlesRenamedSameStory(OLD, NEW, "This is an unrelated article about football results and stock market movements in London today, nothing to do with the snapshot title at all."),
    ).toBe(false);
    // 摘要缺失/验证页：正文太短无从核验，不兜底
    expect(titlesRenamedSameStory(OLD, NEW, "짧은 본문")).toBe(false);
    // 字面重叠不够（Dice < 0.30）：即便正文碰巧提到旧标题也不放行
    expect(titlesRenamedSameStory(OLD, "전혀 다른 분야의 새 기사 제목입니다", BODY)).toBe(false);
    // 英文无关标题对：Dice 低，拒绝
    expect(
      titlesRenamedSameStory(
        "Completely different story about football results",
        "Kenya hospital patients flee after ward incident report",
        "Kenya hospital patients flee after ward incident report Four patients fled from the hospital ward on Monday morning, officials confirmed, prompting a search.",
      ),
    ).toBe(false);
  });
});
