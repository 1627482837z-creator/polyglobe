// P1/B4 端到端验收：真实鼠标点击地球陆地 → 国家识别 → 镜头自动定位/缩放 → 面板/AI 入口。
// 用 ?view=lat,lon,z 将目标国家置于画面正中（初始 12s 内不自转），直接点击画布中心。
// 用法：bun scripts/qa/e2e-p1.mjs（可用 POLYGLOBE_BASE_URL 指向本地临时服务，默认 http://localhost:3210/）
import { launchBrowser, sleep } from "./browser.mjs";

const base = process.env.POLYGLOBE_BASE_URL ?? "http://localhost:3210/";
const b = await launchBrowser();
const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
const logs = [];
const page = await ctx.newPage();
const failures = [];
const check = (name, ok, detail) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : ": " + JSON.stringify(detail)}`);
  if (!ok) failures.push(name);
};
page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") logs.push(`[${m.type()}] ${m.text()}`); });
page.on("pageerror", (e) => logs.push(`[pageerror] ${e.message}`));

const state = async (p) =>
  await p.evaluate(() => {
    const st = window.__POLYGLOBE_GLOBE__;
    return {
      z: +st.camera.position.z.toFixed(2),
      code: st.geoOverlay?.current?.().code ?? null,
      panel: document.querySelector(".geo-card")?.textContent?.slice(0, 120) ?? null,
      panelBriefing: document.querySelector(".geo-card .ai-briefing")?.textContent?.replace(/\s+/g, " ").trim().slice(0, 160) ?? null,
      detail: (document.querySelector("[class*=detail-head], [class*=detailTitle], .detail h2, h2")?.textContent ?? "").slice(0, 40) || null,
      detailBriefing: document.querySelector(".detail-card .ai-briefing")?.textContent?.replace(/\s+/g, " ").trim().slice(0, 160) ?? null,
    };
  });

// 画布真实中心（canvas 有 overscan，视口中心与画布中心差约 10px；小国必须点画布中心）
const canvasCenter = async (p) =>
  await p.evaluate(() => {
    const r = window.__POLYGLOBE_GLOBE__.renderer.domElement.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });

// ── A. 非频道国家：阿尔及利亚 ──
await page.goto(base + "?view=27,2.5,5,0");
await page.waitForFunction(() => !!window.__POLYGLOBE_GLOBE__, null, { timeout: 20000 });
await sleep(6500);
console.log("A0 initial:", JSON.stringify(await state(page)));
let c = await canvasCenter(page);
await page.mouse.click(c.x, c.y);
await sleep(2600);
const a1 = await state(page);
console.log("A1 after click Algeria:", JSON.stringify(a1));
await page.screenshot({ path: "docs/qa/p1-click-algeria.png" });
check("A 阿尔及利亚：识别 DZA", a1.code === "DZA", a1.code);
check("A 阿尔及利亚：面板打开", !!a1.panel && a1.panel.includes("阿尔及利亚"), a1.panel?.slice(0, 30));
check("A 阿尔及利亚：按面积自适应聚焦", Math.abs(a1.z - 3.31) <= 0.12, a1.z);
check("A 阿尔及利亚：内嵌 AI 国家简报区", !!a1.panelBriefing && a1.panelBriefing.includes("AI 国家简报"), a1.panelBriefing);

// 面板按钮：“返回全球视角”
const clickedReset = await page.evaluate(() => {
  const btn = [...document.querySelectorAll(".geo-card button")].find((b) => (b.textContent ?? "").includes("返回全球"));
  if (btn) btn.click();
  return !!btn;
});
await sleep(2400);
const a2 = await state(page);
console.log("A2 reset clicked:", clickedReset, JSON.stringify(a2));
check("A 阿尔及利亚：返回全球视角", clickedReset && a2.code === null, a2.code);

// ── B. 频道国家：中国 ──
await page.goto(base + "?view=34,103,5,0");
await page.waitForFunction(() => !!window.__POLYGLOBE_GLOBE__, null, { timeout: 20000 });
await sleep(6500);
console.log("B0 initial:", JSON.stringify(await state(page)));
c = await canvasCenter(page);
await page.mouse.click(c.x, c.y);
await sleep(2800);
const b1 = await state(page);
console.log("B1 after click China:", JSON.stringify(b1));
await page.screenshot({ path: "docs/qa/p1-click-china.png" });
check("B 中国：识别 CHN 并高亮", b1.code === "CHN", b1.code);
check("B 中国：打开频道详情", !!b1.detail && b1.detail.includes("中国"), b1.detail);
// 自适应距离：1440×900 下 focusDistanceFor(CHN span=27.2, area=9,371,291) = 5.09（B1 旧固定公式同为 5.09，已用 JPN/BRA/FRA 回归确认走自适应）
check("B 中国：按面积自适应聚焦", Math.abs(b1.z - 5.09) <= 0.12, b1.z);
check("B 中国：详情页顶部 AI 国家简报区", !!b1.detailBriefing && b1.detailBriefing.includes("AI 国家简报"), b1.detailBriefing);

// ── C. 小面积国家自适应：新加坡（无频道） ──
await page.goto(base + "?view=1.35,103.82,5,0");
await page.waitForFunction(() => !!window.__POLYGLOBE_GLOBE__, null, { timeout: 20000 });
await sleep(6500);
c = await canvasCenter(page);
await page.mouse.click(c.x, c.y);
await sleep(2600);
const c1 = await state(page);
console.log("C1 after click Singapore:", JSON.stringify(c1));
await page.screenshot({ path: "docs/qa/p1-click-singapore.png" });
check("C 新加坡：识别 SGP", c1.code === "SGP", c1.code);
check("C 新加坡：面板打开", !!c1.panel && c1.panel.includes("新加坡"), c1.panel?.slice(0, 30));
check("C 新加坡：小国最近距离兜底", c1.z >= 1.95 && c1.z <= 2.25, c1.z);
check("C 新加坡：内嵌 AI 国家简报区", !!c1.panelBriefing && c1.panelBriefing.includes("AI 国家简报"), c1.panelBriefing);

const relevantLogs = logs.filter((l) => !l.includes("ERR_ABORTED") && !l.includes("404 (Not Found)"));
console.log("logs:", JSON.stringify(relevantLogs.slice(0, 8)));
check("console/pageerror 无异常", relevantLogs.length === 0, relevantLogs.slice(0, 3));
await b.close();
if (failures.length) {
  console.error("E2E FAILED:", failures.join("; "));
  process.exit(1);
}
console.log("E2E OK: 3/3 场景通过（阿尔及利亚 / 中国 / 新加坡）");