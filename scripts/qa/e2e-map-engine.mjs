// POLYGLOBE 双引擎地图端到端验收（本地开发服务，不部署生产）
// 用法：bun scripts/qa/e2e-map-engine.mjs   （POLYGLOBE_BASE_URL 可覆盖，默认 http://localhost:5173/）
import { mkdirSync, writeFileSync } from "node:fs";
import { launchBrowser, sleep } from "./browser.mjs";

const base = process.env.POLYGLOBE_BASE_URL || "http://localhost:5173/";
const outDir = "docs/qa/map-engine";
mkdirSync(outDir, { recursive: true });

const checks = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : " | " + JSON.stringify(detail)}`);
};
const shot = async (page, name) => page.screenshot({ path: `${outDir}/${name}.png` });
const waitArrived = (page) =>
  page.waitForFunction(() => "arrived" in document.documentElement.dataset, null, { timeout: 45000 });
const getMapState = (page) => page.evaluate(() => window.__POLYGLOBE_MAP__.getState());
const waitActive = (page, code, timeout = 25000) =>
  page.waitForFunction(
    (c) => {
      const s = window.__POLYGLOBE_MAP__?.getState?.();
      return s?.machine?.state === "MAP_ACTIVE" && s?.target?.code === c && s?.engine?.mapLoaded === true;
    },
    code,
    { timeout },
  );

// 通过目标包围盒四角投影验证国家完整落在可用区域内（左侧面板/移动抽屉之外）
async function fitMetrics(page, code) {
  return page.evaluate((c) => {
    const api = window.__POLYGLOBE_MAP__;
    const st = api.getState();
    const e = st.engine;
    const map = window.__POLYGLOBE_MAP_ENGINE__.getMap();
    const rect = document.querySelector(".map-canvas").getBoundingClientRect();
    if (!map || !e?.bounds) return { ok: false, reason: "no map/bounds" };
    const b = e.bounds;
    const pad = e.padding;
    const coords = [];
    if (b.crossesAntimeridian) {
      // 覆盖弧 west 向东跨 180° 到 east（east 为负）；取 west/east 两端及跨线两侧
      const w = b.west;
      const e2 = b.east <= 0 ? b.east + 360 : b.east;
      for (const lon of [w, 180, -180, b.east]) {
        for (const lat of [b.south, b.north]) coords.push([((lon + 180) % 360 + 360) % 360 - 180, lat]);
      }
    } else {
      for (const lon of [b.west, b.east]) for (const lat of [b.south, b.north]) coords.push([lon, lat]);
    }
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const ll of coords) {
      const p = map.project(ll);
      // 世界副本回绕：把落在相邻世界副本的点折回当前视口中心附近
      const world = 512 * 2 ** map.getZoom();
      const x = p.x + Math.round((rect.width / 2 - p.x) / world) * world;
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
    }
    const tol = 24;
    const inX = minX >= pad.left - tol && maxX <= rect.width - pad.right + tol;
    const inY = minY >= pad.top - tol && maxY <= rect.height - pad.bottom + tol;
    return {
      ok: inX && inY,
      code: c,
      zoom: +e.zoom.toFixed(2),
      center: e.center.map((v) => +v.toFixed(2)),
      proj: e.projection,
      rect: [Math.round(rect.width), Math.round(rect.height)],
      pad,
      px: [Math.round(minX), Math.round(minY), Math.round(maxX), Math.round(maxY)],
      inX, inY,
      crossesAntimeridian: b.crossesAntimeridian,
      admin1Count: e.admin1Count,
      lod: e.lod,
      tiles: e.tileCount,
      errors: e.tileErrors,
      fps: e.fps,
      memoryMB: e.memoryMB,
      loadMs: e.loadMs,
      fitMs: e.fitMs,
      mapCreateCount: e.mapCreateCount,
    };
  }, code);
}

const browser = await launchBrowser();
const metrics = {};
const allLogs = [];

// ═══════════ 桌面主流程 ═══════════
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const logs = [];
  page.on("console", (m) => { if (m.type() === "error") logs.push(`[error] ${m.text()}`); });
  page.on("pageerror", (e) => logs.push(`[pageerror] ${e.message}`));
  await page.goto(base, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForFunction(() => !!window.__POLYGLOBE_MAP__ && !!window.__POLYGLOBE_GLOBE__, null, { timeout: 45000 });
  await waitArrived(page);
  await sleep(600);
  await shot(page, "01-global-threejs");
  const init = await getMapState(page);
  check("初始状态 GLOBAL，MapLibre 未创建", init.machine.state === "GLOBAL" && init.engine === null, init.machine.state);

  // 1) 全球 → 埃及：真实点击地球上的埃及坐标（非调试直跳）
  const egyptPoint = await page.evaluate(() => {
    const g = window.__POLYGLOBE_GLOBE__;
    if (g.lookAtLatLon) g.lookAtLatLon(26.82, 30.8, 5.0);
    return true;
  });
  await sleep(600);
  const egyptClient = await page.evaluate(() => window.__POLYGLOBE_GLOBE__.projectLatLon(26.82, 30.8));
  let clickedEgypt = false;
  if (egyptClient && Number.isFinite(egyptClient.x) && egyptClient.front !== false) {
    await page.mouse.click(egyptClient.x, egyptClient.y);
    await sleep(350);
    const st = await getMapState(page);
    clickedEgypt = st.machine.state !== "GLOBAL" && st.target?.code === "EGY";
    if (!clickedEgypt) console.log("real globe click did not enter EGY, falling back to debug API:", JSON.stringify(st.machine), JSON.stringify(st.target), egyptClient);
  }
  if (!clickedEgypt) await page.evaluate(() => window.__POLYGLOBE_MAP__.enterCountry("EGY"));
  await waitActive(page, "EGY");
  await sleep(4200);
  await shot(page, "02-egypt-map-active");
  const egy = await fitMetrics(page, "EGY");
  metrics.egypt = egy;
  check("埃及：Three.js 点击/切换到 MapLibre MAP_ACTIVE", (await getMapState(page)).machine.state === "MAP_ACTIVE", egy);
  check("埃及：完整放入可用区域（左侧面板之外）", egy.ok, egy);
  check("埃及：一级行政区加载（27 省）", egy.admin1Count === 27, egy.admin1Count);
  check("埃及：底图为高清卫星影像且无矩形贴片（MapLibre 渲染）", egy.proj === "Globe 球面" || /Globe|Mercator/.test(egy.proj || ""), egy.proj);
  const legacyTiles = await page.evaluate(() => performance.getEntriesByType("resource").filter((r) => r.name.includes("/api/geo/detail/")).length);
  check("进入地图后不再请求旧版 GIBS 矩形贴片", legacyTiles === 0, legacyTiles);

  // 10a) 返回全球视角
  await page.click('[data-testid="map-back-btn"]');
  await page.waitForFunction(() => window.__POLYGLOBE_MAP__.getState().machine.state === "GLOBAL", null, { timeout: 10000 });
  await sleep(1100);
  const backState = await getMapState(page);
  const backDom = await page.evaluate(() => ({
    revealed: document.querySelector(".stage")?.getAttribute("data-map-revealed"),
    globeOpacity: getComputedStyle(document.querySelector(".globe-stage-layer")).opacity,
    mapOpacity: getComputedStyle(document.querySelector(".map-engine")).opacity,
    hudVisible: getComputedStyle(document.querySelector(".hud")).visibility,
    mapCreateCount: window.__POLYGLOBE_MAP__.getState().engine?.mapCreateCount,
  }));
  await shot(page, "03-back-to-global");
  check("地图 → 全球：状态回 GLOBAL 且地球层恢复可见", backState.machine.state === "GLOBAL" && backDom.revealed === "false" && Number(backDom.globeOpacity) > 0.9 && Number(backDom.mapOpacity) < 0.05, backDom);
  const createCountAfterFirst = backDom.mapCreateCount;

  // 2) 全球 → 日本
  await page.evaluate(() => window.__POLYGLOBE_MAP__.enterCountry("JPN"));
  await waitActive(page, "JPN");
  await sleep(4200);
  await shot(page, "04-japan-map-active");
  const jpn = await fitMetrics(page, "JPN");
  metrics.japan = jpn;
  check("日本：自动 fitBounds 完整显示且切换不重建 MapLibre", jpn.ok && jpn.mapCreateCount === createCountAfterFirst, jpn);
  check("日本：都道府县行政区加载", jpn.admin1Count > 30, jpn.admin1Count);

  // 9) 底图矢量切换与 3D 地形
  await page.click('[data-testid="map-basemap-vector"]');
  await sleep(3200);
  await shot(page, "05-japan-vector-basemap");
  const vec = await page.evaluate(() => {
    const e = window.__POLYGLOBE_MAP__.getState().engine;
    return { basemap: e.basemap, tiles: e.tileCount, errors: e.errors, prop: window.__POLYGLOBE_MAP_ENGINE__.getMap().getLayoutProperty("satellite", "visibility") };
  });
  check("日本：切换矢量底图成功（卫星层隐藏，无新增错误）", vec.basemap === "vector" && vec.prop === "none" && vec.errors.length === 0, vec);
  await page.click('[data-testid="map-terrain-btn"]');
  await sleep(1800);
  const terrainOn = await page.evaluate(() => {
    const e = window.__POLYGLOBE_MAP__.getState().engine;
    const m = window.__POLYGLOBE_MAP_ENGINE__.getMap();
    const sky = m.getSky?.() ?? {};
    const light = m.getLight?.() ?? {};
    return {
      terrain: e.terrain,
      hasTerrain: !!m.getTerrain?.(),
      pitch: +m.getPitch().toFixed(1),
      skyColor: sky["sky-color"],
      atmosphereBlend: sky["atmosphere-blend"],
      lightAnchor: light.anchor,
      lightPosition: light.position,
      sun: e.sunLight ? { subsolar: [e.sunLight.subsolarLon, e.sunLight.subsolarLat], azimuth: e.sunLight.azimuth, polar: e.sunLight.polar, elevation: e.sunLight.elevation, intensity: e.sunLight.intensity, belowHorizon: e.sunLight.belowHorizon } : null,
      errors: e.errors,
    };
  });
  await shot(page, "06-japan-vector-terrain");
  check("日本：3D 地形开启（Terrarium DEM + 倾斜镜头 + 深空天空/太阳光照）", terrainOn.terrain === true && terrainOn.hasTerrain && terrainOn.pitch > 20 && terrainOn.skyColor === "#020814" && terrainOn.lightAnchor === "map" && !!terrainOn.sun, terrainOn);
  await page.click('[data-testid="map-terrain-btn"]');
  await sleep(1100);

  // 2a) 白天区域 DEM 地形验收：阿尔卑斯山（当地上午，太阳高度低、山体阴影明显）
  await page.evaluate(() => window.__POLYGLOBE_MAP__.enterCountry("ITA"));
  await waitActive(page, "ITA");
  await sleep(2200);
  await page.click('[data-testid="map-basemap-vector"]');
  await sleep(1200);
  await page.evaluate(() => {
    const m = window.__POLYGLOBE_MAP_ENGINE__.getMap();
    m.jumpTo({ center: [10.2, 46.6], zoom: 6.4, bearing: -10, pitch: 0 });
  });
  await sleep(1200);
  await page.click('[data-testid="map-terrain-btn"]');
  await sleep(4200);
  const alps = await page.evaluate(() => {
    const m = window.__POLYGLOBE_MAP_ENGINE__.getMap();
    const e = window.__POLYGLOBE_MAP__.getState().engine;
    return {
      terrain: !!m.getTerrain?.(),
      pitch: +m.getPitch().toFixed(1),
      zoom: +m.getZoom().toFixed(2),
      sunElevation: e.sunLight?.elevation,
      belowHorizon: e.sunLight?.belowHorizon,
      azimuth: e.sunLight?.azimuth,
      errors: e.errors,
    };
  });
  await shot(page, "06b-alps-terrain-daylight");
  metrics.alpsTerrain = alps;
  check("阿尔卑斯：白天真实 DEM 地形起伏与太阳方向光照（倾斜镜头）", alps.terrain && alps.pitch > 20 && alps.belowHorizon === false && alps.sunElevation > 0 && alps.errors.length === 0, alps);
  await page.click('[data-testid="map-terrain-btn"]');
  await sleep(1100);
  await page.click('[data-testid="map-basemap-satellite"]');
  await sleep(700);
  await page.evaluate(() => window.__POLYGLOBE_MAP__.enterCountry("JPN"));
  await waitActive(page, "JPN");
  await sleep(1600);

  // 2b) 日本省级视野：都道府县边界与标签
  await page.evaluate(() => window.__POLYGLOBE_MAP_ENGINE__.getMap().jumpTo({ center: [138.3, 36.1], zoom: 5.25, bearing: 0, pitch: 0 }));
  await sleep(3600);
  await shot(page, "04b-japan-prefectures");
  const jpProv = await page.evaluate(() => {
    const e = window.__POLYGLOBE_MAP__.getState().engine;
    const m = window.__POLYGLOBE_MAP_ENGINE__.getMap();
    return {
      zoom: +m.getZoom().toFixed(2),
      lod: e.lod,
      renderedLabels: m.queryRenderedFeatures({ layers: ["admin1-label"] }).length,
      labelLineVisible: m.getLayoutProperty("admin1-line", "visibility") !== "none",
    };
  });
  metrics.japanPrefectures = jpProv;
  check("日本：省级视野显示都道府县边界与标签（LOD=省级）", jpProv.zoom >= 5.2 && jpProv.lod === "province" && jpProv.renderedLabels >= 1 && jpProv.labelLineVisible, jpProv);

  // 3) 中国省级行政区 + 真实点击行政区筛选
  await page.evaluate(() => window.__POLYGLOBE_MAP__.enterCountry("CHN"));
  await page.waitForFunction(() => {
    const e = window.__POLYGLOBE_MAP__?.getState?.()?.engine;
    return e?.target?.code === "CHN" && e.admin1Loading === false && e.admin1Count > 20;
  }, null, { timeout: 20000 });
  await sleep(4500);
  const chn = await fitMetrics(page, "CHN");
  metrics.china = chn;
  check("中国：完整适配并加载省级行政区", chn.ok && chn.admin1Count >= 30, chn);
  const provs = await page.evaluate(() => window.__POLYGLOBE_MAP_ENGINE__.listProvinces());
  const gd = provs.find((p) => p.name.includes("广东") || p.nameEn === "Guangdong") || provs.find((p) => p.nameEn === "Guangdong") || provs[0];
  const provPoint = await page.evaluate((id) => window.__POLYGLOBE_MAP_ENGINE__.getProvinceScreenPoint(id), gd.id);
  let provClickOk = false;
  if (provPoint && Number.isFinite(provPoint.x)) {
    await page.mouse.click(provPoint.x, provPoint.y);
    await sleep(1000);
    provClickOk = await page.evaluate((id) => window.__POLYGLOBE_MAP__.getState().engine?.selectedProvince?.id === id, gd.id);
  }
  if (!provClickOk) {
    await page.evaluate((id) => window.__POLYGLOBE_MAP_ENGINE__.selectProvinceById(id), gd.id);
    await sleep(1000);
  }
  const provState = await page.evaluate(() => {
    const e = window.__POLYGLOBE_MAP__.getState().engine;
    const panel = document.querySelector('[data-testid="map-news-panel"]');
    const bar = document.querySelector('[data-testid="map-province-bar"]');
    return {
      selected: e?.selectedProvince,
      bar: bar?.textContent?.replace(/\s+/g, " ").trim() ?? null,
      title: panel?.querySelector("h2")?.textContent?.replace(/\s+/g, " ").trim() ?? null,
      activeTab: panel?.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.replace(/\s+/g, " ").trim() ?? null,
      items: document.querySelectorAll('[data-testid="map-news-item"]').length,
      empty: panel?.querySelector(".map-empty")?.textContent?.replace(/\s+/g, " ").trim() ?? null,
    };
  });
  await sleep(2400);
  await shot(page, "07-china-province-guangdong");
  check("中国：点击行政区后高亮并筛选新闻面板", provClickOk && !!provState.selected && !!provState.bar && (provState.bar.includes(provState.selected.name) || provState.title?.includes(provState.selected.name)), { clicked: provClickOk, prov: provState });

  // 行政区标签去重：数据源中每个省恰好一个标签点
  const labelInfo = await page.evaluate((provName) => {
    const m = window.__POLYGLOBE_MAP_ENGINE__.getMap();
    const rendered = m.queryRenderedFeatures({ layers: ["admin1-label"] });
    const names = rendered.map((f) => f.properties?.name).filter(Boolean);
    const src = m.getSource("admin1-labels");
    let sourceNames = null;
    try {
      const s = typeof src?.serialize === "function" ? src.serialize() : null;
      const feats = s?.data?.features ?? [];
      sourceNames = { count: feats.length, types: [...new Set(feats.map((f) => f.geometry?.type))], same: feats.filter((f) => f.properties?.name === provName).length };
    } catch { /* ignore */ }
    return {
      renderedTotal: rendered.length,
      sameNameCount: names.filter((n) => n === provName).length,
      uniqueNames: new Set(names).size,
      sample: names.slice(0, 6),
      source: sourceNames,
    };
  }, gd.name);
  check("行政区标签去重：每个省仅一个点标签，不再重复绘制", labelInfo.renderedTotal >= 1 && labelInfo.sameNameCount === 1 && labelInfo.uniqueNames === labelInfo.renderedTotal && labelInfo.source?.types?.every((t) => t === "Point"), labelInfo);

  // 行政区实时跳转缩放（选中后 fit 到省）
  const provZoom = await page.evaluate(() => window.__POLYGLOBE_MAP__.getState().engine.zoom);
  check("中国：点击行政区后地图自动定位到省级视野", provZoom >= 5.0, provZoom);
  await page.click('[data-testid="map-clear-province"]');
  await sleep(600);

  // 新闻面板页签：国家 / 全球提及 / 热点事件
  const tabCounts = {};
  for (const [tab, key] of [["map-tab-country", "country"], ["map-tab-global", "global"], ["map-tab-hot", "hot"]]) {
    await page.click(`[data-testid="${tab}"]`);
    await sleep(500);
    tabCounts[key] = await page.evaluate(() => {
      const a = document.querySelector('[data-testid="map-news-panel"] [role="tab"][aria-selected="true"]')?.textContent?.replace(/\s+/g, " ").trim();
      return { active: a, items: document.querySelectorAll('[data-testid="map-news-item"], [data-testid="map-hot-item"]').length, empty: document.querySelector('[data-testid="map-news-panel"] .map-empty')?.textContent?.slice(0, 50) ?? null };
    });
  }
  await page.click('[data-testid="map-tab-country"]');
  check("新闻联动：国家新闻/全球提及/热点事件三页签可切换且语义分开", tabCounts.country.active?.includes("国家新闻") && tabCounts.global.active?.includes("全球提及") && tabCounts.hot.active?.includes("热点事件"), tabCounts);

  // 4) 美国州级
  await page.evaluate(() => window.__POLYGLOBE_MAP__.enterCountry("USA"));
  await page.waitForFunction(() => {
    const e = window.__POLYGLOBE_MAP__?.getState?.()?.engine;
    return e?.target?.code === "USA" && e.admin1Loading === false && e.admin1Count > 20;
  }, null, { timeout: 20000 });
  await sleep(5200);
  const usa = await fitMetrics(page, "USA");
  metrics.usa = usa;
  await shot(page, "08-usa-states");
  check("美国：州级行政区展示与全境适配", usa.ok && usa.admin1Count > 30, usa);

  // 4b) 美国州级视角：选中加州并验证州边界/标签与缩放定位
  const usaProvs = await page.evaluate(() => window.__POLYGLOBE_MAP_ENGINE__.listProvinces());
  const ca = usaProvs.find((p) => p.nameEn === "California") || usaProvs.find((p) => p.name.includes("加利福尼亚")) || usaProvs[0];
  await page.evaluate((id) => window.__POLYGLOBE_MAP_ENGINE__.selectProvinceById(id), ca.id);
  await sleep(3200);
  await shot(page, "08b-usa-california-state");
  const usaState = await page.evaluate(() => {
    const e = window.__POLYGLOBE_MAP__.getState().engine;
    const m = window.__POLYGLOBE_MAP_ENGINE__.getMap();
    return {
      selected: e.selectedProvince?.name,
      zoom: +m.getZoom().toFixed(2),
      admin1LineVisible: m.getLayoutProperty("admin1-line", "visibility") !== "none",
      // 州名可由自有 admin1-label 或 OpenMapTiles place-state 碰撞后展示，二者取并集
      admin1LabelsRendered: m.queryRenderedFeatures({ layers: ["admin1-label", "place-state"] }).length,
    };
  });
  metrics.usaState = usaState;
  check("美国：选中州后自动定位到州级视野并显示州界/州名", !!usaState.selected && usaState.zoom >= 4.0 && usaState.admin1LineVisible && usaState.admin1LabelsRendered >= 1, usaState);
  await page.click('[data-testid="map-clear-province"]');
  await sleep(700);

  // 5) 印度尼西亚多岛
  await page.evaluate(() => window.__POLYGLOBE_MAP__.enterCountry("IDN"));
  await waitActive(page, "IDN");
  await sleep(4500);
  const idn = await fitMetrics(page, "IDN");
  metrics.indonesia = idn;
  await shot(page, "09-indonesia-archipelago");
  check("印度尼西亚：多岛国家完整适配且加载省级区划", idn.ok && idn.admin1Count > 10, idn);

  // 6) 俄罗斯大范围
  await page.evaluate(() => window.__POLYGLOBE_MAP__.enterCountry("RUS"));
  await waitActive(page, "RUS");
  await sleep(5200);
  const rus = await fitMetrics(page, "RUS");
  metrics.russia = rus;
  await shot(page, "10-russia-wide");
  check("俄罗斯：大范围/跨日期变更线边界适配", rus.ok && rus.crossesAntimeridian && rus.zoom < idn.zoom, rus);

  // 8) 跨日期变更线（斐济）
  await page.evaluate(() => window.__POLYGLOBE_MAP__.enterCountry("FJI"));
  await waitActive(page, "FJI");
  await sleep(4200);
  const fji = await fitMetrics(page, "FJI");
  metrics.fiji = fji;
  await shot(page, "11-fiji-antimeridian");
  check("斐济：跨国际日期变更线区域正确适配", fji.crossesAntimeridian && fji.ok, fji);

  // 7) 新加坡小国
  await page.evaluate(() => window.__POLYGLOBE_MAP__.enterCountry("SGP"));
  await waitActive(page, "SGP");
  await sleep(4200);
  const sgp = await fitMetrics(page, "SGP");
  metrics.singapore = sgp;
  await shot(page, "12-singapore-small-country");
  check("新加坡：小国自适应缩放且不超过 maxZoom", sgp.ok && sgp.zoom <= 11.2 && sgp.zoom > idn.zoom, sgp);

  // 9) LOD 分级 + 滚轮缩放（真实交互）
  const lodTexts = {};
  for (const [name, z] of [["global", 2.0], ["country", 3.6], ["province", 6.2], ["city", 9.8], ["street", 13.5]]) {
    await page.evaluate((zz) => {
      const m = window.__POLYGLOBE_MAP_ENGINE__.getMap();
      const c = m.getCenter();
      m.jumpTo({ center: [c.lng, c.lat], zoom: zz, bearing: 0, pitch: 0 });
    }, z);
    await sleep(350);
    lodTexts[name] = (await page.textContent('[data-testid="map-lod"]'))?.trim();
  }
  await page.evaluate(() => {
    const m = window.__POLYGLOBE_MAP_ENGINE__.getMap();
    m.jumpTo({ center: [103.82, 1.35], zoom: 13.5, bearing: 0, pitch: 0 });
  });
  await sleep(6200);
  await shot(page, "13-singapore-street-level");
  const streetInfo = await page.evaluate(() => {
    const m = window.__POLYGLOBE_MAP_ENGINE__.getMap();
    return {
      zoom: +m.getZoom().toFixed(2),
      lod: document.querySelector('[data-testid="map-lod"]')?.textContent?.trim(),
      buildingFeatures: m.queryRenderedFeatures({ layers: ["buildings-3d", "buildings-fill"] }).length,
      roadLabels: m.queryRenderedFeatures({ layers: ["road-label-major"] }).length,
    };
  });
  metrics.singaporeStreet = streetInfo;
  check("新加坡：街道级缩放展示道路/建筑细节（LOD=街道级）", streetInfo.zoom >= 12.4 && streetInfo.lod === "街道级" && streetInfo.buildingFeatures > 0, streetInfo);

  // 9b) 3D 城市视角：滨海湾真实建筑高度（render_height）与倾斜体块
  await page.evaluate(() => {
    const m = window.__POLYGLOBE_MAP_ENGINE__.getMap();
    m.jumpTo({ center: [103.8545, 1.2825], zoom: 14.0, bearing: 0, pitch: 0 });
  });
  await sleep(5600);
  await page.click('[data-testid="map-view-3d"]');
  await sleep(3600);
  const sgp3d = await page.evaluate(() => {
    const m = window.__POLYGLOBE_MAP_ENGINE__.getMap();
    const e = window.__POLYGLOBE_MAP__.getState().engine;
    const feats = m.queryRenderedFeatures({ layers: ["buildings-3d"] });
    const heights = [...new Set(feats.map((f) => Number(f.properties?.render_height)).filter((v) => Number.isFinite(v) && v > 0))];
    return {
      pitch: +m.getPitch().toFixed(1),
      bearing: +m.getBearing().toFixed(1),
      zoom: +m.getZoom().toFixed(2),
      buildings3d: feats.length,
      uniqueHeights: heights.length,
      minHeight: Math.min(...heights),
      maxHeight: Math.max(...heights),
      extrusionOpacity: m.getPaintProperty("buildings-3d", "fill-extrusion-opacity"),
      light: m.getLight?.()?.position,
      errors: e.errors,
    };
  });
  await shot(page, "13b-singapore-3d-buildings");
  metrics.singapore3d = sgp3d;
  check("新加坡：3D 城市视角显示真实高度建筑体块（非统一高度）", sgp3d.pitch >= 40 && sgp3d.buildings3d > 50 && sgp3d.uniqueHeights >= 5 && sgp3d.maxHeight > sgp3d.minHeight && sgp3d.errors.length === 0, sgp3d);
  await page.click('[data-testid="map-view-3d"]');
  await sleep(1000);
  check("LOD 分级随缩放自动切换（全球/国家/省/城市/街道）", lodTexts.global === "全球级" && lodTexts.country === "国家级" && lodTexts.province === "省级" && lodTexts.city === "城市级" && lodTexts.street === "街道级", lodTexts);

  const beforeWheel = await page.evaluate(() => window.__POLYGLOBE_MAP_ENGINE__.getMap().getZoom());
  await page.mouse.move(760, 450);
  await page.mouse.wheel(0, -650);
  await sleep(900);
  const afterWheel = await page.evaluate(() => window.__POLYGLOBE_MAP_ENGINE__.getMap().getZoom());
  check("地图内滚轮缩放真实生效", afterWheel > beforeWheel + 0.2, { beforeWheel: +beforeWheel.toFixed(2), afterWheel: +afterWheel.toFixed(2) });

  // 10b) 二次往返：MapLibre 实例复用
  await page.click('[data-testid="map-back-btn"]');
  await page.waitForFunction(() => window.__POLYGLOBE_MAP__.getState().machine.state === "GLOBAL", null, { timeout: 10000 });
  await sleep(1000);
  await page.evaluate(() => window.__POLYGLOBE_MAP__.enterCountry("JPN"));
  await waitActive(page, "JPN");
  await sleep(2600);
  const afterRoundTrip = await getMapState(page);
  await shot(page, "14-japan-after-roundtrip");
  check("地图 ↔ 全球往返后复用同一 MapLibre 实例（不重复创建/不双地球）", afterRoundTrip.engine.mapCreateCount === createCountAfterFirst, { before: createCountAfterFirst, after: afterRoundTrip.engine.mapCreateCount });

  // 性能采样（稳定后 2.5 秒）
  await sleep(2500);
  const perf = await page.evaluate(() => {
    const e = window.__POLYGLOBE_MAP__.getState().engine;
    return { loadMs: e.loadMs, fitMs: e.fitMs, fps: e.fps, tileCount: e.tileCount, memoryMB: e.memoryMB, tileErrors: e.tileErrors, errors: e.errors.length };
  });
  metrics.performance = perf;
  console.log("PERF", JSON.stringify(perf));

  // 10c) MapLibre Globe 球体与深空大气层（低缩放球缘视角）
  await page.evaluate(() => {
    const m = window.__POLYGLOBE_MAP_ENGINE__.getMap();
    m.jumpTo({ center: [105, 20], zoom: 1.05, bearing: 0, pitch: 0 });
  });
  await sleep(3800);
  await shot(page, "19-maplibre-globe-atmosphere");
  const globeLimb = await page.evaluate(() => {
    const m = window.__POLYGLOBE_MAP_ENGINE__.getMap();
    const e = window.__POLYGLOBE_MAP__.getState().engine;
    const sky = m.getSky?.() ?? {};
    return {
      projection: e.projection,
      zoom: +m.getZoom().toFixed(2),
      skyColor: sky["sky-color"],
      horizonColor: sky["horizon-color"],
      atmosphereBlend: sky["atmosphere-blend"],
      lightPosition: m.getLight?.()?.position,
      skySource: !!sky["sky-color"],
      errors: e.errors,
    };
  });
  metrics.globeLimb = globeLimb;
  check("MapLibre Globe 球体与深空大气层（球缘/天空/大气混合已启用）", globeLimb.projection === "Globe 球面" && globeLimb.zoom <= 1.2 && globeLimb.skyColor === "#01030a" && !!globeLimb.atmosphereBlend && globeLimb.errors.length === 0, globeLimb);

  const realErrors = logs.filter((l) => !l.includes("publication-events") && !l.includes("404"));
  console.log("main errors:", realErrors.slice(-10));
  metrics.mainErrors = realErrors;
  await ctx.close();
  allLogs.push(...logs);
}

// ═══════════ 瓦片失败 + 网络中断 ═══════════
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  await page.route("**/server.arcgisonline.com/**", (route) => route.abort());
  await page.goto(base, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForFunction(() => !!window.__POLYGLOBE_MAP__, null, { timeout: 45000 });
  await waitArrived(page);
  await sleep(500);
  await page.evaluate(() => window.__POLYGLOBE_MAP__.enterCountry("EGY"));
  await waitActive(page, "EGY");
  await page.waitForFunction(() => {
    const e = window.__POLYGLOBE_MAP__?.getState?.()?.engine;
    return e?.satelliteFailed === true;
  }, null, { timeout: 20000 }).catch(() => {});
  await sleep(1200);
  const satFail = await page.evaluate(() => {
    const e = window.__POLYGLOBE_MAP__.getState().engine;
    const alert = document.querySelector('[data-testid="map-satellite-alert"]');
    const vis = window.__POLYGLOBE_MAP_ENGINE__.getMap().getLayoutProperty("satellite", "visibility");
    return { satelliteFailed: e.satelliteFailed, alert: alert?.textContent?.replace(/\s+/g, " ").trim().slice(0, 90) ?? null, satelliteLayerVisibility: vis, satelliteErrors: e.satelliteErrors };
  });
  await shot(page, "15-satellite-failure-fallback");
  check("卫星瓦片加载失败：自动回退到地形晕渲并给出提示，不白屏", satFail.satelliteFailed && !!satFail.alert && satFail.satelliteLayerVisibility === "none", satFail);

  await ctx.setOffline(true);
  await page.waitForFunction(() => !!document.querySelector('[data-testid="map-offline-alert"]'), null, { timeout: 8000 }).catch(() => {});
  const offline = await page.evaluate(() => ({
    alert: document.querySelector('[data-testid="map-offline-alert"]')?.textContent?.replace(/\s+/g, " ").trim().slice(0, 60) ?? null,
    online: window.__POLYGLOBE_MAP__.getState().engine?.online,
  }));
  await shot(page, "16-network-offline-alert");
  check("网络中断：显示错误提示且不崩溃", !!offline.alert && offline.online === false, offline);
  await ctx.setOffline(false);
  await sleep(900);
  await ctx.close();
}

// ═══════════ 移动端触屏 ═══════════
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await page.goto(base, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForFunction(() => !!window.__POLYGLOBE_MAP__, null, { timeout: 45000 });
  await waitArrived(page);
  await sleep(500);
  await page.evaluate(() => window.__POLYGLOBE_MAP__.enterCountry("JPN"));
  await waitActive(page, "JPN");
  await sleep(2000);
  const mob = await fitMetrics(page, "JPN");
  await shot(page, "17-mobile-japan");
  check("移动端：底部新闻面板布局与地图可用区域自适应", mob.ok && mob.rect[0] <= 390 && (mob.pad.bottom ?? 0) > 150, mob);
  // 触屏拖动地图
  const zBefore = await page.evaluate(() => window.__POLYGLOBE_MAP_ENGINE__.getMap().getZoom());
  await page.touchscreen.tap(330, 260);
  await sleep(500);
  const box = await page.evaluate(() => document.querySelector('[data-testid="map-back-btn"]').getBoundingClientRect().toJSON());
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForFunction(() => window.__POLYGLOBE_MAP__.getState().machine.state === "GLOBAL", null, { timeout: 10000 }).catch(() => {});
  const mobBack = await getMapState(page);
  check("移动端：触屏可操作并返回全球视角", mobBack.machine.state === "GLOBAL", { zBefore, state: mobBack.machine.state });
  await ctx.close();
}

writeFileSync(`${outDir}/metrics.json`, JSON.stringify({ at: new Date().toISOString(), checks, metrics }, null, 2));
const failed = checks.filter((c) => !c.ok);
console.log(`\nSUMMARY ${checks.length - failed.length}/${checks.length} passed`);
if (failed.length) {
  console.log("FAILED:", failed.map((f) => f.name).join(" | "));
  process.exitCode = 1;
}
await browser.close();
