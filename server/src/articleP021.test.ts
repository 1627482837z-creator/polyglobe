import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { ArticleError, fetchArticle } from "./article";
import { db, runMigrations, sqliteDb } from "./db";
import { articleVerdicts, feedBodies } from "./schema";
import { normalizeUrl } from "./rss";

// P0.2-1：失败留痕 + Singleflight 九类关键路径（mock fetch + 隔离库）。
describe("P0.2-1 fetchAttempts 留痕与 Singleflight", () => {
  runMigrations();
  const TITLE = "Kenya hospital patients flee after ward incident report";
  const body = (marker: string) => `<html><head><title>${TITLE}</title></head><body><article>
<p>${marker} Four patients fled from the hospital ward on Monday morning, officials confirmed, prompting a search by police and hospital security staff across the surrounding neighbourhood.</p>
<p>The hospital management said an internal review had begun and that families of the patients had been notified, while county health officials promised a full statement later in the day.</p>
</article></body></html>`;
  const FULL_HTML = body("FULL");
  const SUMMARY =
    "Officials confirmed four patients left the ward on Monday and a search is under way, with families notified and a review announced by hospital management.";
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  function mockFetch(handler: (url: string, call: number) => Response | Promise<Response>) {
    const calls: string[] = [];
    const real = globalThis.fetch;
    process.env.RSS_PROXY_URL = "";
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      return handler(url, calls.length);
    }) as typeof fetch;
    return { calls, restore: () => { globalThis.fetch = real; } };
  }
  const html200 = (html: string) =>
    new Response(html, { status: 200, headers: { "content-type": "text/html" } });
  const blocked = () => new Response("blocked", { status: 403 });

  async function verdictRow(url: string) {
    const rows = await db.select().from(articleVerdicts)
      .where(eq(articleVerdicts.urlKey, normalizeUrl(url)));
    return rows[0];
  }
  async function seedSummary(url: string, title: string, source: string) {
    await db.insert(feedBodies).values({
      urlKey: normalizeUrl(url), title, source,
      paragraphsJson: JSON.stringify([SUMMARY]), imagesJson: "[]",
      fetchedAt: Date.now(), summaryKind: "rss-description",
    }).onConflictDoUpdate({
      target: feedBodies.urlKey,
      set: { title, source, paragraphsJson: JSON.stringify([SUMMARY]) },
    });
  }
  async function catchErr(p: Promise<unknown>): Promise<ArticleError> {
    try {
      await p;
    } catch (err) {
      expect(err).toBeInstanceOf(ArticleError);
      return err as ArticleError;
    }
    throw new Error("expected rejection");
  }

  test("成功：响应与判定表都记 primary；缓存命中记 cache 且标题独立校验", async () => {
    const url = "https://news.example.com/p021-success";
    const m = mockFetch(() => html200(FULL_HTML));
    try {
      const r = await fetchArticle(url, { title: TITLE, source: "Example" }, { force: true });
      expect(r.contentStatus).toBe("SUCCESS_FULL");
      expect(r.fetchAttempts).toEqual(["primary"]);
      const row = await verdictRow(url);
      expect(row.verdict).toBe("ok");
      expect(JSON.parse(row.fetchAttemptsJson!)).toEqual(["primary"]);
      const cached = await fetchArticle(url, { title: TITLE, source: "Example" });
      expect(cached.fetchAttempts).toEqual(["cache"]);
      expect(m.calls).toEqual([url]);
      const err = await catchErr(fetchArticle(
        url,
        { title: "Completely different story about football results", source: "Example" },
      ));
      expect(err.code).toBe("title-mismatch");
      expect(err.fetchAttempts).toEqual(["cache"]);
      expect(m.calls).toEqual([url]);
    } finally { m.restore(); }
  });

  test("原站改稿：页面标题与快照标题不同但正文仍在讲旧标题 → 放行，不误报 title-mismatch", async () => {
    // Hankyoreh 线上案例（2026-12-23）：发稿 14 分钟后原站改了标题，快照还是旧标题。
    const url = "https://www.hani.co.kr/arti/economy/marketing/rename-check.html";
    const oldTitle = "아틀라스 다음은 로보택시…CES서 데뷔 예고";
    const newTitle = "아틀라스 배웅 받으며 출발 ‘로보택시’…현대차, CES 2027 주역 공개";
    const renamedHtml =
      `<html><head><title>${newTitle}</title></head><body><article><h1>${newTitle}</h1>` +
      "<p>현대차는 23일 아틀라스 다음은 로보택시라며 CES 2027에서 로보택시를 공개하겠다고 밝혔다. 아틀라스 배웅을 받으며 출발한 로보택시는 CES서 데뷔 예고를 마쳤고, 현대차는 이번 전시에서 로보택시 주역 공개를 예고했다.</p>" +
      "<p>업계에 따르면 아틀라스 다음은 로보택시…CES서 데뷔 예고라는 발표는 자율주행 사업의 다음 단계를 알리는 신호로 풀이된다. 회사 측은 로보택시가 CES 2027 주역 공개를 통해 새로운 이동 수단의 청사진을 보여줄 것이라고 설명했다.</p>" +
      "<p>한편 현대차 관계자는 아틀라스 배웅 받으며 출발한 로보택시가 실제 도로에서 안전하게 운행되는 모습을 선보일 계획이라고 덧붙였다. 구체적인 공개 일정은 다음 달 CES 현장에서 확인할 수 있다.</p>" +
      "</article></body></html>";
    const m = mockFetch(() => html200(renamedHtml));
    try {
      const r = await fetchArticle(url, { title: oldTitle, source: "Hankyoreh" }, { force: true });
      expect(r.contentStatus).toBe("SUCCESS_FULL");
      expect(r.title).toBe(newTitle);
      // 缓存命中路径同口径：旧标题 + 缓存正文仍判为同一篇被改稿
      const cached = await fetchArticle(url, { title: oldTitle, source: "Hankyoreh" });
      expect(cached.fetchAttempts).toEqual(["cache"]);
      // 兜底不放水：完全无关的标题照样拒绝，不张冠李戴
      const err = await catchErr(fetchArticle(
        url, { title: "Completely different story about football results", source: "Hankyoreh" },
      ));
      expect(err.code).toBe("title-mismatch");
      expect(m.calls).toEqual([url]);
    } finally { m.restore(); }
  });

  test("失败：403 错误与判定表都记 primary，不编造替代路径", async () => {
    const url = "https://www.jornada.com.mx/noticia/2026/12/14/p021-fail";
    const m = mockFetch(blocked);
    try {
      const err = await catchErr(fetchArticle(
        url, { title: "Titulo de prueba jornada", source: "La Jornada" }, { force: true },
      ));
      expect(err.fetchAttempts).toEqual(["primary"]);
      expect(m.calls).toEqual([url]);
      const row = await verdictRow(url);
      expect(row.verdict).toBe("failed");
      expect(JSON.parse(row.fetchAttemptsJson!)).toEqual(["primary"]);
    } finally { m.restore(); }
  });

  test("AP 正文排除外层图集，二次读取命中正文缓存", async () => {
    const url = "https://apnews.com/article/gallery-test";
    const m = mockFetch(() => html200(FULL_HTML.replace("<article>",
      `<article><p>Gallery caption ${SUMMARY}</p><div class="RichTextStoryBody">`).replace("</article>", "</div></article>")));
    try {
      const r = await fetchArticle(url);
      expect(r.paragraphs.join(" ")).not.toContain("Gallery caption");
      expect(r.paragraphs[0]).toStartWith("FULL");
      expect((await fetchArticle(url)).fetchAttempts).toEqual(["cache"]);
      expect(m.calls).toHaveLength(1);
    } finally { m.restore(); }
  });

  test("授权、验证及限流失败不尝试备用入口，重复读取走负缓存", async () => {
    for (const [host, status, category] of [
      ["www.politico.com", 402, "paywall"],
      ["www.bloomberg.com", 200, "blocked"],
      ["www.standardmedia.co.ke", 403, "blocked"],
      ["www.standardmedia.co.ke", 429, "rate-limited"],
    ] as const) {
      const url = `https://${host}/article/2133/restricted-${status}`;
      const m = mockFetch(() => status === 200
        ? html200(FULL_HTML.replace(TITLE, "Bloomberg - Are you a robot?"))
        : new Response(null, { status }));
      try {
        await catchErr(fetchArticle(url, undefined, { force: true }));
        expect((await verdictRow(url)).category).toBe(category);
        expect((await catchErr(fetchArticle(url))).cachedFailure).toBe(true);
        expect(m.calls).toEqual([url]);
      } finally { m.restore(); }
    }
  });

  test("公开文章重定向后遇短暂 503，重试成功并缓存", async () => {
    const url = "https://www.politico.com/news/redirect-test";
    const m = mockFetch((u, n) => u === url
      ? new Response(null, { status: 302, headers: { location: "/news/public-test" } })
      : n === 2 ? new Response(null, { status: 503 }) : html200(FULL_HTML));
    try {
      expect((await fetchArticle(url)).paragraphs[0]).toStartWith("FULL");
      expect((await fetchArticle(url)).fetchAttempts).toEqual(["cache"]);
      expect(m.calls).toHaveLength(4);
    } finally { m.restore(); }
  });

  test("备用页返回限流时停止，强制读取也遵守 Retry-After", async () => {
    const url = "https://www.theguardian.com/world/wait-test";
    const m = mockFetch((_, n) => n === 1 ? html200('<link rel="amphtml" href="/amp"><link rel="amphtml" href="/second">')
      : new Response(null, { status: 429, headers: { "Retry-After": "600" } }));
    try {
      expect((await catchErr(fetchArticle(url))).httpStatus).toBe(429);
      expect((await catchErr(fetchArticle(url, undefined, { force: true }))).cachedFailure).toBe(true);
      expect(m.calls).toEqual([url, "https://www.theguardian.com/amp"]);
    } finally { m.restore(); }
  });

  test("替代入口：成功与失败都记 primary+alternate", async () => {
    const okUrl = "https://www.standardmedia.co.ke/article/2101/p021-alt-ok";
    const m1 = mockFetch((u) => (u.includes("output=1") ? html200(FULL_HTML) : new Response(null, { status: 404 })));
    try {
      const r = await fetchArticle(okUrl, { title: TITLE, source: "The Standard" }, { force: true });
      expect(r.fetchAttempts).toEqual(["primary", "alternate:standardmedia.co.ke"]);
      expect(JSON.parse((await verdictRow(okUrl)).fetchAttemptsJson!))
        .toEqual(["primary", "alternate:standardmedia.co.ke"]);
    } finally { m1.restore(); }

    const failUrl = "https://www.standardmedia.co.ke/article/2102/p021-alt-fail";
    const m2 = mockFetch(() => new Response(null, { status: 404 }));
    try {
      const err = await catchErr(fetchArticle(
        failUrl, { title: TITLE, source: "The Standard" }, { force: true },
      ));
      expect(err.fetchAttempts).toEqual(["primary", "alternate:standardmedia.co.ke"]);
      expect(m2.calls).toEqual([failUrl, `${failUrl}?output=1`]);
      expect(JSON.parse((await verdictRow(failUrl)).fetchAttemptsJson!))
        .toEqual(["primary", "alternate:standardmedia.co.ke"]);
    } finally { m2.restore(); }
  });

  test("负缓存：命中只记 negative-cache，原始路径与判定时间不被覆盖", async () => {
    const url = "https://www.jornada.com.mx/noticia/2026/12/14/p021-negative";
    const m = mockFetch(blocked);
    try {
      await catchErr(fetchArticle(
        url, { title: "Titulo negativo jornada", source: "La Jornada" }, { force: true },
      ));
      const before = await verdictRow(url);
      const err = await catchErr(fetchArticle(
        url, { title: "Titulo negativo jornada", source: "La Jornada" },
      ));
      expect(err.cachedFailure).toBe(true);
      expect(err.fetchAttempts).toEqual(["negative-cache"]);
      expect(m.calls).toEqual([url]); // 未再请求原文站
      const after = await verdictRow(url);
      expect(after.checkedAt).toBe(before.checkedAt);
      expect(JSON.parse(after.fetchAttemptsJson!)).toEqual(["primary"]);
    } finally { m.restore(); }
  });

  test("熔断：命中只记 circuit-open，不请求原文站、不写新判定", async () => {
    const now = Date.now();
    for (let i = 1; i <= 3; i++) {
      const seed = `https://circuit.example.com/p021-seed-${i}`;
      await db.insert(articleVerdicts).values({
        urlKey: normalizeUrl(seed), canonicalUrl: seed, verdict: "failed",
        category: "blocked", httpStatus: 403, reason: "blocked",
        checkedAt: now, expiresAt: now + 60 * 60 * 1000,
        fetchAttemptsJson: JSON.stringify(["primary"]),
      }).onConflictDoUpdate({
        target: articleVerdicts.urlKey,
        set: { checkedAt: now, expiresAt: now + 60 * 60 * 1000, verdict: "failed", category: "blocked" },
      });
    }
    const url = "https://circuit.example.com/p021-new";
    const m = mockFetch(() => html200(FULL_HTML));
    try {
      const err = await catchErr(fetchArticle(url, { title: TITLE, source: "Circuit" }));
      expect(err.fetchAttempts).toEqual(["circuit-open"]);
      expect(m.calls).toEqual([]);
      expect(await verdictRow(url)).toBeUndefined();
    } finally { m.restore(); }
  });

  test("摘要降级：记 primary+summary；负缓存摘要记 negative-cache+summary 且不覆盖原始", async () => {
    const url = "https://www.jornada.com.mx/noticia/2026/12/14/p021-summary";
    const title = "Canciller pide cooperacion contra reclutamiento de mexicanos";
    await seedSummary(url, title, "La Jornada");
    const m = mockFetch(blocked);
    try {
      const r = await fetchArticle(url, { title, source: "La Jornada" }, { force: true });
      expect(r.contentStatus).toBe("SUCCESS_SUMMARY");
      expect(r.summaryOnly).toBe(true);
      expect(r.fetchAttempts).toEqual(["primary", "summary"]);
      expect(JSON.parse((await verdictRow(url)).fetchAttemptsJson!))
        .toEqual(["primary", "summary"]);
      const again = await fetchArticle(url, { title, source: "La Jornada" });
      expect(again.fetchAttempts).toEqual(["negative-cache", "summary"]);
      expect(m.calls).toEqual([url]);
      expect(JSON.parse((await verdictRow(url)).fetchAttemptsJson!))
        .toEqual(["primary", "summary"]);
    } finally { m.restore(); }
  });

  test("并发合并：同 URL 两请求只抓一次，两者都得全文", async () => {
    const url = "https://news.example.com/p021-concurrent";
    const m = mockFetch(async () => { await sleep(50); return html200(FULL_HTML); });
    try {
      const [a, b] = await Promise.all([
        fetchArticle(url, { title: TITLE, source: "Example" }),
        fetchArticle(url, { title: TITLE, source: "Example" }),
      ]);
      expect(m.calls).toEqual([url]);
      expect(a.contentStatus).toBe("SUCCESS_FULL");
      expect(b.contentStatus).toBe("SUCCESS_FULL");
      expect(a.fetchAttempts).toEqual(["primary"]);
      expect(b.fetchAttempts).toEqual(["primary"]);
    } finally { m.restore(); }
  });

  test("标题冲突并发：只抓一次，正确标题得全文、错误标题被拒，判定为 ok", async () => {
    const url = "https://news.example.com/p021-title-conflict";
    const m = mockFetch(async () => { await sleep(50); return html200(FULL_HTML); });
    try {
      const wrong = fetchArticle(
        url,
        { title: "Completely different story about football results", source: "Example" },
      );
      const right = fetchArticle(url, { title: TITLE, source: "Example" });
      const err = await catchErr(wrong);
      expect(err.code).toBe("title-mismatch");
      expect(err.fetchAttempts).toEqual(["primary"]);
      const r = await right;
      expect(r.contentStatus).toBe("SUCCESS_FULL");
      expect(m.calls).toEqual([url]);
      expect((await verdictRow(url)).verdict).toBe("ok");
    } finally { m.restore(); }
  });

  test("来源身份并发：摘要只给来源核对通过的请求方，另一来源如实失败", async () => {
    const url = "https://www.jornada.com.mx/noticia/2026/12/14/p021-source-conflict";
    const title = "Gobierno anuncia plan de seguridad para carreteras federales";
    await seedSummary(url, title, "La Jornada");
    const m = mockFetch(async () => { await sleep(50); return blocked(); });
    try {
      const own = fetchArticle(url, { title, source: "La Jornada" }, { force: true });
      const other = fetchArticle(url, { title, source: "Other Media" });
      const r = await own;
      expect(r.contentStatus).toBe("SUCCESS_SUMMARY");
      const err = await catchErr(other);
      expect(err.fetchAttempts).toEqual(["primary"]);
      expect(m.calls).toEqual([url]);
    } finally { m.restore(); }
  });

  test("force 竞态：force 不合并旧执行，旧结果不覆盖新缓存/判定", async () => {
    const url = "https://news.example.com/p021-force-race";
    const m = mockFetch(async (_u, call) => {
      if (call === 1) { await sleep(90); return html200(body("OLDVERSION")); }
      return html200(body("NEWVERSION"));
    });
    try {
      const oldP = fetchArticle(url, { title: TITLE, source: "Example" });
      await sleep(15); // 旧执行已在途
      const forceP = fetchArticle(url, { title: TITLE, source: "Example" }, { force: true });
      const [oldR, forceR] = await Promise.all([oldP, forceP]);
      expect(m.calls).toEqual([url, url]); // force 未被旧执行合并冒充
      expect(forceR.paragraphs.join(" ")).toContain("NEWVERSION");
      expect(oldR.paragraphs.join(" ")).toContain("OLDVERSION");
      // 旧执行迟到完成不得覆盖 force 写入的缓存
      const cached = await fetchArticle(url, { title: TITLE, source: "Example" });
      expect(cached.fetchAttempts).toEqual(["cache"]);
      expect(cached.paragraphs.join(" ")).toContain("NEWVERSION");
      expect((await verdictRow(url)).verdict).toBe("ok");
    } finally { m.restore(); }
  });

  test("force 绕负缓存：失败判定有效期内 force 仍重新抓取", async () => {
    const url = "https://news.example.com/p021-force-bypass";
    let fail = true;
    const m = mockFetch(() => (fail ? blocked() : html200(FULL_HTML)));
    try {
      await catchErr(fetchArticle(url, { title: TITLE, source: "Example" }, { force: true }));
      fail = false;
      const r = await fetchArticle(url, { title: TITLE, source: "Example" }, { force: true });
      expect(r.contentStatus).toBe("SUCCESS_FULL");
      expect(m.calls).toEqual([url, url]);
    } finally { m.restore(); }
  });

  test("非法 URL：未发请求，错误留痕为空数组", async () => {
    const err = await catchErr(fetchArticle("not-a-url", { title: TITLE }));
    expect(err.status).toBe(400);
    expect(err.code).toBe("invalid-url");
    expect(err.fetchAttempts).toEqual([]);
  });

  test("迁移兼容：0016 加法列，旧行保留且 fetch_attempts_json 为 null", () => {
    const mem = new Database(":memory:");
    mem.exec(`CREATE TABLE article_verdicts (
      url_key TEXT PRIMARY KEY, canonical_url TEXT, verdict TEXT NOT NULL,
      category TEXT, http_status INTEGER, reason TEXT,
      checked_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      parser_version INTEGER, extraction_strategy TEXT, paragraphs INTEGER,
      chars INTEGER, title_score REAL, final_domain TEXT,
      summary_qualified INTEGER, summary_kind TEXT);`);
    mem.exec(
      `INSERT INTO article_verdicts (url_key, verdict, category, checked_at, expires_at)
       VALUES ('https://old.example.com/a', 'failed', 'blocked', 1, 9999999999999);`,
    );
    mem.exec(readFileSync(join(process.cwd(), "drizzle", "0016_fetch_attempts.sql"), "utf-8"));
    const old = mem.query(
      "SELECT verdict, fetch_attempts_json FROM article_verdicts WHERE url_key = ?",
    ).get("https://old.example.com/a") as { verdict: string; fetch_attempts_json: string | null };
    expect(old.verdict).toBe("failed");
    expect(old.fetch_attempts_json).toBeNull();
    mem.exec(
      `INSERT INTO article_verdicts (url_key, verdict, checked_at, expires_at, fetch_attempts_json)
       VALUES ('https://new.example.com/b', 'ok', 2, 9999999999999, '["primary"]');`,
    );
    const cols = sqliteDb.query("PRAGMA table_info(article_verdicts)").all() as { name: string }[];
    expect(cols.map((c) => c.name)).toContain("fetch_attempts_json");
    mem.close();
  });
});
