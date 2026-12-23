/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test";
import {
  boundsFromGeometry,
  boundsFromPolys,
  computeFitView,
  countryBoundsFromFeature,
  fitPaddingFor,
  lodForZoom,
  mercatorY,
  minimalLongitudeArc,
} from "./geo";
import {
  INITIAL_MAP_ENGINE,
  globeShouldPause,
  mapLayerInteractive,
  reduceMapEngine,
} from "./state";
import { admin1LabelsToGeoJSON, admin1ToGeoJSON, normalizeAdmin0, sanitizeProvinceCollection } from "./geojson";
import { buildMapStyle, MAP_LAYER_IDS, MAP_SOURCE_IDS } from "./style";
import { applySolarLighting, skySpecFor, solarLightAt } from "./lighting";
import {
  buildNewsMarkers,
  filterGlobalMentions,
  filterHotEvents,
  filterItemsByProvince,
  provinceSearchTokens,
} from "./news";
import { allCountries, getCountry, type Admin1Payload } from "../geo";
import type { AiHotItem, Channel, NewsItem } from "../api";

function lonInArc(lon: number, b: { west: number; east: number; crossesAntimeridian: boolean }): boolean {
  if (!b.crossesAntimeridian) return lon >= b.west - 1e-6 && lon <= b.east + 1e-6;
  return lon >= b.west - 1e-6 || lon <= b.east + 1e-6;
}

describe("双引擎地图状态机", () => {
  test("完整进出路径与 requestId 防过期", () => {
    let s = INITIAL_MAP_ENGINE;
    s = reduceMapEngine(s, { type: "ENTER", requestId: 1 });
    expect(s.state).toBe("TRANSITION_TO_MAP");
    expect(globeShouldPause(s.state)).toBe(true);
    expect(mapLayerInteractive(s.state)).toBe(false);

    // 过期 ready 必须被丢弃
    s = reduceMapEngine(s, { type: "MAP_READY", requestId: 99 });
    expect(s.state).toBe("TRANSITION_TO_MAP");

    s = reduceMapEngine(s, { type: "MAP_READY", requestId: 1 });
    expect(s.state).toBe("MAP_ACTIVE");
    expect(mapLayerInteractive(s.state)).toBe(true);

    // MAP_ACTIVE 内切换国家不重建状态
    s = reduceMapEngine(s, { type: "ENTER", requestId: 2 });
    expect(s.state).toBe("MAP_ACTIVE");
    expect(s.requestId).toBe(2);

    s = reduceMapEngine(s, { type: "LEAVE", requestId: 3 });
    expect(s.state).toBe("TRANSITION_TO_GLOBE");
    s = reduceMapEngine(s, { type: "GLOBE_READY", requestId: 3 });
    expect(s.state).toBe("GLOBAL");
    expect(globeShouldPause(s.state)).toBe(false);
  });

  test("过渡中收到反向请求只记录 pending，不打断动画", () => {
    let s = reduceMapEngine(INITIAL_MAP_ENGINE, { type: "ENTER", requestId: 1 });
    s = reduceMapEngine(s, { type: "MAP_READY", requestId: 1 });
    s = reduceMapEngine(s, { type: "LEAVE", requestId: 2 });
    s = reduceMapEngine(s, { type: "ENTER", requestId: 3 });
    expect(s.state).toBe("TRANSITION_TO_GLOBE");
    expect(s.pending).toBe("ENTER");
    s = reduceMapEngine(s, { type: "GLOBE_READY", requestId: 2 });
    expect(s.state).toBe("TRANSITION_TO_MAP");
    expect(s.pending).toBeNull();
  });

  test("进入途中要求退出直接转入回退过渡", () => {
    let s = reduceMapEngine(INITIAL_MAP_ENGINE, { type: "ENTER", requestId: 5 });
    s = reduceMapEngine(s, { type: "LEAVE", requestId: 6 });
    expect(s.state).toBe("TRANSITION_TO_GLOBE");
    s = reduceMapEngine(s, { type: "GLOBE_READY", requestId: 6 });
    expect(s.state).toBe("GLOBAL");
  });

  test("RESET 回到初始状态", () => {
    const s = reduceMapEngine(
      { state: "MAP_ACTIVE", requestId: 8, pending: null },
      { type: "RESET" },
    );
    expect(s).toEqual(INITIAL_MAP_ENGINE);
  });
});

describe("经度最小覆盖弧与国家包围盒", () => {
  test("普通国家不跨日期变更线：埃及/日本/印尼", () => {
    const egy = minimalLongitudeArc([24.7, 36.9]);
    expect(egy.crossesAntimeridian).toBe(false);
    expect(egy.west).toBeCloseTo(24.7, 3);
    expect(egy.east).toBeCloseTo(36.9, 3);
    expect(egy.centerLon).toBeCloseTo(30.8, 3);

    const idn = minimalLongitudeArc([95.0, 120.0, 141.0]);
    expect(idn.crossesAntimeridian).toBe(false);
    expect(idn.lonSpan).toBeCloseTo(46, 3);

    const c = getCountry("JPN")!;
    const b = countryBoundsFromFeature(c);
    expect(b.crossesAntimeridian).toBe(false);
    expect(b.west).toBeLessThan(b.east);
    expect(lonInArc(139.7, b)).toBe(true);
  });

  test("俄罗斯：跨日期变更线，但覆盖弧不拉成 360°", () => {
    const rus = getCountry("RUS")!;
    const b = countryBoundsFromFeature(rus);
    expect(b.crossesAntimeridian).toBe(true);
    expect(b.west).toBeGreaterThan(b.east);
    expect(b.lonSpan).toBeGreaterThan(120);
    expect(b.lonSpan).toBeLessThan(180);
    expect(lonInArc(37.6, b)).toBe(true); // 莫斯科
    expect(lonInArc(-170, b)).toBe(true); // 楚科奇
    expect(lonInArc(-60, b)).toBe(false); // 大西洋对侧不应覆盖
  });

  test("斐济跨日期变更线；美国含阿留申群岛时跨线；中国/新加坡不跨线", () => {
    const fji = getCountry("FJI")!;
    const fb = countryBoundsFromFeature(fji);
    expect(fb.crossesAntimeridian).toBe(true);
    expect(fb.lonSpan).toBeLessThan(10);

    const usa = getCountry("USA")!;
    const ub = countryBoundsFromFeature(usa);
    expect(ub.crossesAntimeridian).toBe(true);
    expect(lonInArc(-100, ub)).toBe(true);
    expect(lonInArc(-155.5, ub)).toBe(true);

    const chn = countryBoundsFromFeature(getCountry("CHN")!);
    expect(chn.crossesAntimeridian).toBe(false);
    expect(lonInArc(116.4, chn)).toBe(true);

    const sgp = countryBoundsFromFeature(getCountry("SGP")!);
    expect(sgp.crossesAntimeridian).toBe(false);
    expect(sgp.lonSpan).toBeLessThan(2);
  });

  test("几何体包围盒：Polygon / MultiPolygon", () => {
    const b = boundsFromGeometry({
      type: "MultiPolygon",
      coordinates: [
        [[[170, 10], [180, 10], [180, 20], [170, 20], [170, 10]]],
        [[[-180, 10], [-175, 10], [-175, 20], [-180, 20], [-180, 10]]],
      ],
    });
    expect(b.crossesAntimeridian).toBe(true);
    expect(b.lonSpan).toBeLessThan(16);
    expect(b.south).toBe(10);
    expect(b.north).toBe(20);
  });

  test("所有 Natural Earth 精简国家都能得到有限包围盒", () => {
    for (const c of allCountries()) {
      const b = countryBoundsFromFeature(c);
      expect(Number.isFinite(b.west)).toBe(true);
      expect(Number.isFinite(b.east)).toBe(true);
      expect(b.south).toBeLessThanOrEqual(b.north);
      expect(b.lonSpan).toBeGreaterThan(0);
      expect(b.lonSpan).toBeLessThanOrEqual(360);
    }
  });
});

describe("自动边界适配（fit view）与 padding", () => {
  const size = { width: 1100, height: 760 };
  const padding = fitPaddingFor(size, { panelOpen: true });

  test("大国到小国的缩放顺序：俄罗斯 < 中国 < 新加坡；新加坡不超过 maxZoom", () => {
    const rus = computeFitView(countryBoundsFromFeature(getCountry("RUS")!), size, padding);
    const chn = computeFitView(countryBoundsFromFeature(getCountry("CHN")!), size, padding);
    const idn = computeFitView(countryBoundsFromFeature(getCountry("IDN")!), size, padding);
    const sgp = computeFitView(countryBoundsFromFeature(getCountry("SGP")!), size, padding);
    expect(rus.zoom).toBeLessThan(chn.zoom);
    expect(chn.zoom).toBeLessThan(idn.zoom);
    expect(idn.zoom).toBeLessThan(sgp.zoom);
    expect(sgp.zoom).toBeLessThanOrEqual(11.2);
    expect(rus.zoom).toBeGreaterThan(0.5);
  });

  test("计算出的缩放让国家包围盒放进可用像素区域", () => {
    for (const code of ["EGY", "JPN", "CHN", "USA", "IDN", "RUS", "SGP", "FJI"]) {
      const b = countryBoundsFromFeature(getCountry(code)!);
      const v = computeFitView(b, size, padding);
      const availW = size.width - padding.left - padding.right;
      const availH = size.height - padding.top - padding.bottom;
      const world = 512 * 2 ** v.zoom;
      expect((b.lonSpan / 360) * world).toBeLessThanOrEqual(availW + 0.5);
      const ySpan = Math.abs(mercatorY(b.north) - mercatorY(b.south));
      expect(ySpan * world).toBeLessThanOrEqual(availH + 0.5);
      expect(Number.isFinite(v.center[0])).toBe(true);
      expect(Number.isFinite(v.center[1])).toBe(true);
    }
  });

  test("桌面左侧面板与移动端底部面板的 padding 自适应", () => {
    const desk = fitPaddingFor({ width: 1200, height: 800 }, { panelOpen: true, mobile: false });
    expect(desk.left).toBeGreaterThan(280);
    expect(desk.bottom).toBeLessThan(100);
    const deskClosed = fitPaddingFor({ width: 1200, height: 800 }, { panelOpen: false, mobile: false });
    expect(deskClosed.left).toBeLessThan(100);

    const mob = fitPaddingFor({ width: 390, height: 700 }, { panelOpen: true, mobile: true });
    expect(mob.left).toBeLessThan(60);
    expect(mob.bottom).toBeGreaterThan(150);
    expect(mob.bottom).toBeLessThan(360);
  });

  test("LOD 分级随缩放级别切换", () => {
    expect(lodForZoom(1.8)).toBe("global");
    expect(lodForZoom(3.8)).toBe("country");
    expect(lodForZoom(6.0)).toBe("province");
    expect(lodForZoom(9.5)).toBe("city");
    expect(lodForZoom(13.2)).toBe("street");
    expect(lodForZoom(6.0, false)).toBe("country");
  });

  test("跨日期变更线包围盒中心位于覆盖弧内", () => {
    const b = boundsFromPolys([[[170, 10, 180, 10, 180, 20, 170, 20]]]);
    const v = computeFitView(
      { ...b, crossesAntimeridian: true, west: 170, east: -170, lonSpan: 20, center: [180, 15] },
      size,
      padding,
    );
    // 非对称左侧 padding 会平移相机中心，使其围绕覆盖弧中心（180°）偏移但仍落在合理范围内
    const d = ((v.center[0] - 180 + 540) % 360) - 180;
    expect(Math.abs(d)).toBeLessThan(12);
  });

  test("非对称 padding：包围盒视觉中心落在可用区域中心而非画布中心", () => {
    const b = countryBoundsFromFeature(getCountry("EGY")!);
    const v = computeFitView(b, size, padding);
    const world = 512 * 2 ** v.zoom;
    const boundsMidX = (b.center[0] + 180) / 360;
    const centerX = (v.center[0] + 180) / 360;
    let delta = boundsMidX - centerX;
    if (delta > 0.5) delta -= 1;
    if (delta < -0.5) delta += 1;
    const screenX = size.width / 2 + delta * world;
    const expectedX = padding.left + (size.width - padding.left - padding.right) / 2;
    expect(Math.abs(screenX - expectedX)).toBeLessThan(2);
  });
});

describe("GeoJSON 适配与 MapLibre 样式校验", () => {
  test("admin1 转换闭合外环并生成 MultiPolygon", () => {
    const payload: Admin1Payload = {
      code: "TST",
      provinces: [
        {
          id: "TST-1",
          name: "测试省",
          nameEn: "Test Province",
          type: "Province",
          c: [10, 20],
          polys: [[[0, 0, 10, 0, 10, 10, 0, 10]]],
        },
      ],
    };
    const fc = admin1ToGeoJSON(payload);
    expect(fc.features.length).toBe(1);
    const coords = fc.features[0].geometry.coordinates;
    expect(coords[0][0].length).toBe(5);
    expect(coords[0][0][0]).toEqual(coords[0][0][4]);
    expect(sanitizeProvinceCollection(fc).features.length).toBe(1);

    const empty = sanitizeProvinceCollection({
      type: "FeatureCollection",
      features: [{ ...fc.features[0], geometry: { type: "MultiPolygon", coordinates: [] } }],
    });
    expect(empty.features.length).toBe(0);
  });

  test("admin1 标签点：MultiPolygon 省份只生成一个 Point 标签，无效坐标跳过", () => {
    const payload: Admin1Payload = {
      code: "TST",
      provinces: [
        {
          id: "TST-1",
          name: "多岛省",
          nameEn: "Island Province",
          type: "Province",
          c: [113.7, 23.3],
          polys: [
            [[0, 0, 10, 0, 10, 10, 0, 10]],
            [[20, 0, 21, 0, 21, 1, 20, 1]],
          ],
        },
        {
          id: "TST-2",
          name: "无坐标省",
          nameEn: "No Coord",
          type: "Province",
          c: [Number.NaN, Number.NaN],
          polys: [[[0, 0, 1, 0, 1, 1, 0, 1]]],
        },
      ],
    };
    const labels = admin1LabelsToGeoJSON(payload);
    expect(labels.features.length).toBe(1);
    expect(labels.features[0].geometry).toEqual({ type: "Point", coordinates: [113.7, 23.3] });
    expect(labels.features[0].properties.name).toBe("多岛省");
    expect(admin1ToGeoJSON(payload).features.filter((f) => f.geometry.coordinates.length > 0).length).toBe(2);
  });

  test("NE 10m Admin 0 标准化：保留国家代码并剥离冗余字段", () => {
    const fc = normalizeAdmin0({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { ADM0_A3: "EGY", ISO_A3: "EGY", NAME: "Egypt", NAME_ZH: "埃及", NAME_EN: "Egypt", CONTINENT: "Africa", POP_EST: 1 },
          geometry: { type: "Polygon", coordinates: [] },
        },
      ],
    });
    expect(fc.features.length).toBe(1);
    expect(fc.features[0].properties).toEqual({
      code: "EGY", name: "埃及", nameEn: "Egypt", iso3: "EGY", continent: "Africa",
    });
    expect(fc.features[0].properties).not.toHaveProperty("POP_EST");
  });

  test("深空科技风 MapLibre 样式通过官方 style-spec 校验（卫星与矢量两套）", () => {
    for (const mode of ["satellite", "vector"] as const) {
      const style = buildMapStyle(mode);
      expect(style.version).toBe(8);
      expect(style.projection).toEqual({ type: "globe" });
      expect(style.sources[MAP_SOURCE_IDS.vector]).toBeDefined();
      expect(style.sources[MAP_SOURCE_IDS.satellite]).toBeDefined();
      expect(style.sources[MAP_SOURCE_IDS.terrain]).toBeDefined();
      const ids = new Set(style.layers.map((l) => l.id));
      expect(ids.size).toBe(style.layers.length);
      for (const id of Object.values(MAP_LAYER_IDS)) expect(ids.has(id)).toBe(true);
      // 通过样式规范校验（若表达式非法会返回 error）
      const { validateStyleMin } = require("@maplibre/maplibre-gl-style-spec");
      const errors = validateStyleMin(style);
      expect(errors).toEqual([]);
    }
  });
});

describe("新闻与行政区联动纯函数", () => {
  const prov = {
    id: "CHN-1", code: "CHN", name: "广东省", nameEn: "Guangdong Province", type: "Province",
    centerLon: 113, centerLat: 23, index: 0,
  };
  const items = [
    { rank: 1, title: "广东发布新举措", url: "https://a.test/1", source: "新华网", publishedAt: null, channelId: "cn" } as NewsItem,
    { rank: 2, title: "Guangdong trade data", url: "https://a.test/2", source: "China Daily", publishedAt: null, channelId: "global" } as NewsItem,
    { rank: 3, title: "全国天气", url: "https://a.test/3", source: "央视", publishedAt: null, channelId: "cn" } as NewsItem,
  ];
  const itemChannel = new Map(items.map((it) => [it.url, (it as NewsItem & { channelId?: string }).channelId]));

  test("行政区匹配词与标题/摘要筛选", () => {
    expect(provinceSearchTokens(prov)).toContain("广东");
    expect(provinceSearchTokens({ name: "新疆维吾尔自治区", nameEn: "Xinjiang Uygur Autonomous Region" })).toContain("新疆");
    const filtered = filterItemsByProvince(items, prov);
    expect(filtered.map((i) => i.url)).toEqual(["https://a.test/1", "https://a.test/2"]);
    expect(filterItemsByProvince(items, null).length).toBe(3);
  });

  test("全球提及按国家名/省名匹配，不把国家频道自身条目混入", () => {
    const globalOnly = items.filter((i) => itemChannel.get(i.url) === "global");
    const res = filterGlobalMentions(globalOnly, { code: "CHN", name: "中国", nameEn: "China", channelId: "cn" }, prov);
    expect(res.map((i) => i.url)).toEqual(["https://a.test/2"]);
  });

  test("热点事件按国家代码/文本筛选", () => {
    const ev = (countries: string[], title: string): AiHotItem => ({
      eventKey: title, rank: 1, titleZh: title, titleIsAi: false, summaryZh: "摘要",
      heat: 1, participants: 1, countries, mode: "rule", windowEnd: "", updatedAt: "", sources: [],
    });
    const events = [ev(["CHN"], "中国会议"), ev(["JPN"], "日本选举"), ev([], "广东经贸")];
    const res = filterHotEvents(events, { code: "CHN", name: "中国", nameEn: "China" }, prov);
    expect(res.map((e) => e.titleZh)).toEqual(["中国会议", "广东经贸"]);
  });

  test("新闻标记只生成有国家频道的国家级参考点", () => {
    const channels = [
      { id: "global", name: "全球", items: [{ url: "u" }] },
      { id: "cn", name: "中国", items: [{ url: "u" }, { url: "v" }] },
      { id: "eg", name: "埃及", items: [] },
    ] as unknown as Channel[];
    const fc = buildNewsMarkers(channels);
    expect(fc.features.map((f) => f.properties.code).sort()).toEqual(["CHN", "EGY"]);
    expect(fc.features.find((f) => f.properties.code === "CHN")!.properties.count).toBe(2);
    expect(fc.features.find((f) => f.properties.code === "CHN")!.geometry.type).toBe("Point");
  });
});

describe("空间氛围与太阳方向光照", () => {
  test("直射点正下方极角接近 0，夜半球极角大于 90°", () => {
    const noon = new Date("2026-12-23T12:00:00Z");
    const sub = solarLightAt(0, 0, noon);
    // 12 月太阳直射南回归线附近：直射点处的极角应接近 0
    const under = solarLightAt(sub.subsolarLon, sub.subsolarLat, noon);
    expect(under.polar).toBeLessThan(1);
    expect(under.elevation).toBeGreaterThan(89);
    expect(under.belowHorizon).toBe(false);
    // 对跖点应为夜半球
    const oppositeLon = sub.subsolarLon > 0 ? sub.subsolarLon - 180 : sub.subsolarLon + 180;
    const night = solarLightAt(oppositeLon, -sub.subsolarLat, noon);
    expect(night.polar).toBeGreaterThan(179);
    expect(night.belowHorizon).toBe(true);
    expect(night.intensity).toBeLessThan(under.intensity);
  });

  test("地图中心太阳方位角随时间/经度合理变化，MapLibre light 与 hillshade 同步写入", () => {
    const morning = new Date("2026-12-23T02:00:00Z"); // 新加坡约 10:00 当地太阳时
    const light = solarLightAt(103.82, 1.35, morning);
    expect(light.azimuth).toBeGreaterThan(60);
    expect(light.azimuth).toBeLessThan(150); // 上午太阳在东侧
    expect(light.elevation).toBeGreaterThan(20);
    expect(light.position[1]).toBeCloseTo(light.azimuth, 0);
    expect(light.light.anchor).toBe("map");

    const calls: { light?: unknown; paint?: [string, string, unknown] } = {};
    const fakeMap = {
      setLight: (l: unknown) => { calls.light = l; },
      setPaintProperty: (layer: string, name: string, value: unknown) => { calls.paint = [layer, name, value]; },
    };
    const applied = applySolarLighting(fakeMap, 103.82, 1.35, morning);
    expect(calls.light).toEqual(applied.light);
    expect(calls.paint).toEqual(["terrain-hillshade", "hillshade-illumination-direction", applied.azimuth]);
  });

  test("样式包含深空 sky、太阳默认 light、真实高度 3D 建筑、海岸线描边与默认光照方向", () => {
    const style = buildMapStyle("satellite") as unknown as {
      sky: Record<string, unknown>;
      light: Record<string, unknown>;
      layers: { id: string; type: string; paint?: Record<string, unknown> }[];
    };
    expect(style.sky).toEqual(skySpecFor("satellite") as unknown as Record<string, unknown>);
    expect(style.sky["sky-color"]).toBe("#01030a");
    expect(style.sky["atmosphere-blend"]).toBeDefined();
    expect(style.light.anchor).toBe("map");
    const building = style.layers.find((l) => l.id === MAP_LAYER_IDS.buildings3d)!;
    expect(building.type).toBe("fill-extrusion");
    expect(JSON.stringify(building.paint?.["fill-extrusion-height"])).toContain("render_height");
    expect(building.paint?.["fill-extrusion-ambient-occlusion-wall-intensity"]).toBeGreaterThan(0);
    const coast = style.layers.find((l) => l.id === MAP_LAYER_IDS.coastline)!;
    expect(coast.type).toBe("line");
    const hill = style.layers.find((l) => l.id === MAP_LAYER_IDS.hillshade)!;
    expect(hill.paint?.["hillshade-illumination-direction"]).toBe(315);
  });
});