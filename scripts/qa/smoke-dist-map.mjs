// 验证生产构建产物：静态 dist + /api 代理；不使用任何 DEV 调试钩子，直接点击 Three.js 地球上的埃及。
import { launchBrowser, openPage, sleep } from "./browser.mjs";

const browser = await launchBrowser();
const { context, page, logs } = await openPage(browser, "http://localhost:4173/", { width: 1440, height: 900 });
const out = { ok: false };
const seen = [];
page.on("response", (r) => {
  const u = r.url();
  if (/geojson|maplibre-gl-worker|MapEngine|\.pbf/.test(u)) seen.push(`${r.status()} ${u.split("/").pop().slice(0, 60)}`);
});
try {
  await page.waitForSelector(".globe-mount canvas", { timeout: 45000 });
  await page.waitForFunction(() => "arrived" in document.documentElement.dataset, null, { timeout: 30000 });
  await sleep(1200);
  out.devHooksPresent = await page.evaluate(() => ({
    map: typeof window.__POLYGLOBE_MAP__,
    globe: typeof window.__POLYGLOBE_GLOBE__,
  }));

  // 真实 UI 路径：频道列表选中「埃及」让镜头聚焦，再在舞台中央滚轮放大跨过国家级阈值触发 MapLibre。
  const rows = page.locator(".channel-row-main");
  const names = (await rows.allTextContents()).map((t) => t.trim());
  out.countryRows = names.length;
  let idx = names.findIndex((t) => t.includes("埃及"));
  if (idx < 0) idx = names.findIndex((t) => t.includes("日本") || t.includes("中国"));
  out.pickedRow = idx >= 0 ? names[idx] : null;
  let entered = false;
  if (idx >= 0) {
    await rows.nth(idx).scrollIntoViewIfNeeded();
    await rows.nth(idx).click();
    await sleep(1800);
    await page.mouse.move(720, 450);
    for (let i = 0; i < 16; i++) {
      await page.mouse.wheel(0, -650);
      await sleep(160);
      if (await page.locator(".maplibregl-canvas").count()) { entered = true; break; }
    }
    if (!entered) {
      try {
        await page.waitForSelector(".maplibregl-canvas", { timeout: 5000 });
        entered = true;
      } catch { /* 未进入 */ }
    }
  }
  out.entered = entered;
  if (entered) {
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="map-lod"]');
      return el && el.textContent && el.textContent.trim() !== "";
    }, null, { timeout: 20000 });
    await sleep(3500);
    out.afterEnter = await page.evaluate(() => {
      const canvas = document.querySelector(".maplibregl-canvas");
      const attrib = document.querySelector(".maplibregl-ctrl-attrib");
      const stage = document.querySelector(".globe-stage-layer");
      return {
        lod: document.querySelector('[data-testid="map-lod"]')?.textContent?.trim(),
        canvas: canvas ? [canvas.width, canvas.height] : null,
        attributionVisible: attrib ? getComputedStyle(attrib).display !== "none" : false,
        attributionText: attrib ? (attrib.textContent || "").slice(0, 160) : "",
        stageClass: stage?.className || "",
        panelTitle: document.querySelector(".map-news-panel h2, .map-news-title, .map-news-panel")?.textContent?.slice(0, 60) || "",
        mapActive: !!document.querySelector(".maplibregl-map"),
      };
    });
    await page.screenshot({ path: "docs/qa/map-engine/18-dist-build-map.png" });
  } else {
    await page.screenshot({ path: "docs/qa/map-engine/18-dist-build-failed-click.png" });
  }
  out.assetResponses = seen.filter((r) => /geojson|worker|MapEngine/.test(r)).slice(0, 8);
  out.logs = logs.slice(-10);
  out.ok = entered && !!out.afterEnter?.mapActive && !!out.afterEnter?.canvas && /geojson|worker|MapEngine/.test(seen.join(" ")) &&
    logs.filter((l) => l.startsWith("[pageerror]") || l.includes("Failed to load resource")).length === 0;
} catch (e) {
  out.error = String(e);
  out.logs = logs.slice(-20);
} finally {
  console.log(JSON.stringify(out, null, 2));
  await context.close();
  await browser.close();
}