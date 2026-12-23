// 录制双引擎地图本地演示视频（Playwright recordVideo，输出 WebM）。
// 用法：bun scripts/qa/record-map-demo.mjs
import { mkdirSync, renameSync, existsSync, rmSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { launchBrowser, sleep } from "./browser.mjs";

const base = process.env.POLYGLOBE_BASE_URL || "http://localhost:5173/";
const outDir = "docs/qa/map-engine";
const videoDir = join(outDir, "video-tmp");
const finalPath = join(outDir, "polyglobe-dual-engine-demo.webm");
rmSync(videoDir, { recursive: true, force: true });
mkdirSync(videoDir, { recursive: true });

const browser = await launchBrowser();
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 1,
  recordVideo: { dir: videoDir, size: { width: 1440, height: 900 } },
});
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));

const state = () => page.evaluate(() => window.__POLYGLOBE_MAP__.getState());
const waitActive = (code, timeout = 25000) =>
  page.waitForFunction(
    (c) => {
      const s = window.__POLYGLOBE_MAP__?.getState?.();
      return s?.machine?.state === "MAP_ACTIVE" && s?.target?.code === c && s?.engine?.mapLoaded === true;
    },
    code,
    { timeout },
  );

async function enterByClick(code, lat, lon, zoom = 5.2) {
  await page.evaluate(([la, lo, z]) => {
    window.__POLYGLOBE_GLOBE__.lookAtLatLon(la, lo, z);
  }, [lat, lon, zoom]);
  await sleep(900);
  const pt = await page.evaluate(([la, lo]) => window.__POLYGLOBE_GLOBE__.projectLatLon(la, lo), [lat, lon]);
  let ok = false;
  if (pt && Number.isFinite(pt.x) && pt.front !== false) {
    await page.mouse.move(pt.x, pt.y);
    await sleep(180);
    await page.mouse.click(pt.x, pt.y);
    await sleep(500);
    try {
      await waitActive(code, 8000);
      ok = true;
    } catch { /* fallback */ }
  }
  if (!ok) {
    console.log(`click miss for ${code}, fallback enterCountry`);
    await page.evaluate((c) => window.__POLYGLOBE_MAP__.enterCountry(c), code);
    await waitActive(code, 25000);
  }
}
async function backToGlobal() {
  await page.click('[data-testid="map-back-btn"]');
  await page.waitForFunction(() => window.__POLYGLOBE_MAP__.getState().machine.state === "GLOBAL", null, { timeout: 12000 });
  await sleep(1800);
}

let failed = null;
try {
  await page.goto(base, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForFunction(() => !!window.__POLYGLOBE_MAP__ && !!window.__POLYGLOBE_GLOBE__, null, { timeout: 45000 });
  await page.waitForFunction(() => "arrived" in document.documentElement.dataset, null, { timeout: 45000 });
  await sleep(2600); // 0: 全球 Three.js 视角停留

  // 1) 全球 → 埃及（真实点击）
  await enterByClick("EGY", 26.82, 30.8, 5.0);
  await sleep(4200); // 2: 埃及地图激活，卫星+省界+新闻

  // 2) 返回全球
  await backToGlobal();

  // 3) 全球 → 日本（真实点击）
  await enterByClick("JPN", 36.2, 138.2, 5.2);
  await sleep(3600); // 3: 日本地图激活
  await page.click('[data-testid="map-basemap-vector"]');
  await sleep(3000); // 4: 矢量底图
  await page.click('[data-testid="map-terrain-btn"]');
  await sleep(3900); // 5: 矢量 + 3D 地形（自动倾斜，夜间 Globe 弧面 + 深空大气）
  await page.click('[data-testid="map-terrain-btn"]');
  await sleep(1200);
  await page.click('[data-testid="map-basemap-satellite"]');
  await sleep(2200);
  // 省级视野
  await page.evaluate(() => {
    const m = window.__POLYGLOBE_MAP_ENGINE__.getMap();
    m.easeTo({ center: [138.6, 36.1], zoom: 5.25, duration: 1600 });
  });
  await sleep(3400); // 6: 日本都道府县省级视野
  await backToGlobal();

  // 3b) 意大利 · 阿尔卑斯：白天真实 DEM 地形 + 太阳方向光照
  await page.evaluate(() => window.__POLYGLOBE_MAP__.enterCountry("ITA"));
  await waitActive("ITA");
  await sleep(2200);
  await page.click('[data-testid="map-basemap-vector"]');
  await sleep(1400);
  await page.evaluate(() => {
    const m = window.__POLYGLOBE_MAP_ENGINE__.getMap();
    m.jumpTo({ center: [10.2, 46.6], zoom: 6.4, bearing: -10, pitch: 0 });
  });
  await sleep(1400);
  await page.click('[data-testid="map-terrain-btn"]');
  await sleep(4300); // 7: 阿尔卑斯山脊/雪线/阴影（pitch 45°）
  await page.click('[data-testid="map-terrain-btn"]');
  await sleep(1200);
  await page.click('[data-testid="map-basemap-satellite"]');
  await sleep(900);

  // 4) 中国全境（多省自适应）
  await page.evaluate(() => window.__POLYGLOBE_MAP__.enterCountry("CHN"));
  await waitActive("CHN");
  await sleep(3600); // 8: 中国全境与省级边界

  // 5) 新加坡 → 3D 城市 → 街道级
  await page.evaluate(() => window.__POLYGLOBE_MAP__.enterCountry("SGP"));
  await waitActive("SGP");
  await sleep(3200); // 9: 新加坡小国适配
  await page.evaluate(() => {
    const m = window.__POLYGLOBE_MAP_ENGINE__.getMap();
    m.easeTo({ center: [103.8545, 1.2825], zoom: 14.0, bearing: 0, pitch: 0, duration: 2200 });
  });
  await sleep(5600);
  await page.click('[data-testid="map-view-3d"]');
  await sleep(3900); // 10: 滨海湾 3D 城市视角（真实建筑高度，pitch 50°）
  await page.click('[data-testid="map-view-3d"]');
  await sleep(1200);
  await page.evaluate(() => {
    const m = window.__POLYGLOBE_MAP_ENGINE__.getMap();
    m.easeTo({ center: [103.82, 1.35], zoom: 13.5, bearing: 0, pitch: 0, duration: 1600 });
  });
  await sleep(4400); // 11: 街道级：道路与建筑
  await backToGlobal();
  await sleep(2200); // 12: 返回全球
  const final = await state();
  console.log("final state:", JSON.stringify({ state: final.machine.state, target: final.target?.code, errors }));
} catch (e) {
  failed = String(e);
  console.log("record error:", failed, JSON.stringify(errors));
  try {
    await page.screenshot({ path: join(outDir, "video-record-error.png") });
  } catch { /* ignore */ }
} finally {
  await context.close(); // 触发视频落盘
  await browser.close();
}

const files = existsSync(videoDir) ? readdirSync(videoDir).filter((f) => f.endsWith(".webm")) : [];
if (files.length) {
  const src = join(videoDir, files[0]);
  if (existsSync(finalPath)) rmSync(finalPath);
  renameSync(src, finalPath);
  rmSync(videoDir, { recursive: true, force: true });
  console.log(`video saved: ${finalPath} (${(statSync(finalPath).size / 1024 / 1024).toFixed(2)} MB)`);
}
process.exit(failed ? 1 : 0);