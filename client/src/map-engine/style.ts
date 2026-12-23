/**
 * POLYGLOBE 双引擎地图 —— MapLibre 样式（深空科技风）。
 *
 * 数据源与授权（详见 docs/POLYGLOBE-双引擎地图升级报告.md）：
 *  - OpenFreeMap / OpenMapTiles / OpenStreetMap：矢量瓦片，最大 zoom 14（更高层级由 MapLibre overzoom），
 *    Attribution 必须保留；公共实例适合本地开发与演示，生产需评估配额或自托管。
 *  - Esri World Imagery：高分辨率卫星影像，最大 zoom 19；Attribution 必须保留；
 *    商业/生产使用需遵守 Esri 条款并取得相应许可，本阶段仅本地开发验证。
 *  - Natural Earth 1:10m Admin 0 / Admin 1：Public Domain，用于国界/省界高亮与地理标注。
 *  - OpenFreeMap Natural Earth II shaded relief：卫星瓦片失败时的低分辨率地形晕渲回退（非高清卫星）。
 *  - AWS Terrain Tiles / Mapzen Terrarium：地形高程栅格，Attribution 必须保留。
 */
import type {
  LayerSpecification,
  SourceSpecification,
  StyleSpecification,
} from "maplibre-gl";
import { DEFAULT_MAP_LIGHT, skySpecFor } from "./lighting";

export type BasemapMode = "satellite" | "vector";

export const MAP_SOURCE_IDS = {
  vector: "openmaptiles",
  satellite: "satellite",
  relief: "ne2-relief",
  terrain: "terrain-dem",
  admin1: "admin1",
  admin1Labels: "admin1-labels",
  countries: "countries",
  markers: "news-markers",
} as const;

export const MAP_LAYER_IDS = {
  background: "bg",
  relief: "ne2-relief",
  satellite: "satellite",
  hillshade: "terrain-hillshade",
  coastline: "coastline-glow",
  boundaryCountry: "boundary-country",
  boundaryAdmin1: "boundary-admin1-omt",
  admin1Hit: "admin1-fill-hit",
  admin1Fill: "admin1-fill",
  admin1Line: "admin1-line",
  admin1Selected: "admin1-selected",
  admin1Label: "admin1-label",
  countriesHit: "countries-fill-hit",
  countryHighlightFill: "country-highlight-fill",
  countryHighlightGlow: "country-highlight-glow",
  countryHighlightLine: "country-highlight-line",
  buildingsFill: "buildings-fill",
  buildings3d: "buildings-3d",
  markers: "news-markers",
  markersLabel: "news-marker-label",
} as const;

export const VECTOR_BASE_LAYERS = [
  "vec-water",
  "vec-landcover-wood",
  "vec-landcover-grass",
  "vec-landcover-ice",
  "vec-landcover-sand",
  "vec-park",
  "vec-landuse-residential",
] as const;

export const OPENFREEMAP_ATTRIBUTION =
  '<a href="https://openfreemap.org" target="_blank" rel="noreferrer">OpenFreeMap</a> · ' +
  '<a href="https://www.openmaptiles.org/" target="_blank" rel="noreferrer">© OpenMapTiles</a> · ' +
  'Data from <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a>';

export const ESRI_ATTRIBUTION =
  'Imagery © Esri, Maxar, Earthstar Geographics, and the GIS User Community';

export const NE_ATTRIBUTION =
  'Boundaries: Natural Earth 1:10m (Public Domain)';

export const TERRAIN_ATTRIBUTION =
  'Terrain: Mapzen terrain tiles (AWS Open Data)';

export const RELIEF_ATTRIBUTION =
  'Relief fallback: Natural Earth II · OpenFreeMap';

const FONT_REGULAR = ["Noto Sans Regular"];
const FONT_BOLD = ["Noto Sans Bold"];
const FONT_ITALIC = ["Noto Sans Italic"];

/** 中文优先标签：OpenMapTiles 提供 name:zh / name:zh-Hans / name_en / name。 */
export function zhNameExpression(): unknown {
  return [
    "coalesce",
    ["get", "name:zh"],
    ["get", "name:zh-Hans"],
    ["get", "name"],
    ["get", "name:latin"],
    ["get", "name_en"],
  ];
}

function emptyFC(): { type: "FeatureCollection"; features: [] } {
  return { type: "FeatureCollection", features: [] };
}

export function buildMapStyle(mode: BasemapMode = "satellite"): StyleSpecification {
  const sat = mode === "satellite";
  const sources: Record<string, SourceSpecification> = {
    [MAP_SOURCE_IDS.vector]: {
      type: "vector",
      url: "https://tiles.openfreemap.org/planet",
      attribution: OPENFREEMAP_ATTRIBUTION,
    },
    [MAP_SOURCE_IDS.satellite]: {
      type: "raster",
      tiles: [
        "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      ],
      tileSize: 256,
      maxzoom: 19,
      attribution: ESRI_ATTRIBUTION,
    },
    [MAP_SOURCE_IDS.relief]: {
      type: "raster",
      tiles: ["https://tiles.openfreemap.org/natural_earth/ne2sr/{z}/{x}/{y}.png"],
      tileSize: 256,
      maxzoom: 6,
      attribution: RELIEF_ATTRIBUTION,
    },
    [MAP_SOURCE_IDS.terrain]: {
      type: "raster-dem",
      tiles: [
        "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png",
      ],
      tileSize: 256,
      maxzoom: 15,
      encoding: "terrarium",
      attribution: TERRAIN_ATTRIBUTION,
    },
    [MAP_SOURCE_IDS.admin1]: {
      type: "geojson",
      data: emptyFC(),
      attribution: NE_ATTRIBUTION,
    },
    [MAP_SOURCE_IDS.admin1Labels]: {
      type: "geojson",
      data: emptyFC(),
      attribution: NE_ATTRIBUTION,
    },
    [MAP_SOURCE_IDS.countries]: {
      type: "geojson",
      data: emptyFC(),
      attribution: NE_ATTRIBUTION,
    },
    [MAP_SOURCE_IDS.markers]: {
      type: "geojson",
      data: emptyFC(),
    },
  };

  const visibility = (id: string) => (sat ? "none" : "visible");

  const layers: unknown[] = [
    {
      id: MAP_LAYER_IDS.background,
      type: "background",
      paint: { "background-color": sat ? "#030712" : "#071522" },
    },
    {
      id: MAP_LAYER_IDS.relief,
      type: "raster",
      source: MAP_SOURCE_IDS.relief,
      maxzoom: 7,
      layout: { visibility: sat ? "visible" : "none" },
      paint: {
        "raster-opacity": ["interpolate", ["linear"], ["zoom"], 0, 0.7, 4, 0.85, 6, 0.5],
        "raster-fade-duration": 150,
      },
    },
    {
      id: MAP_LAYER_IDS.satellite,
      type: "raster",
      source: MAP_SOURCE_IDS.satellite,
      maxzoom: 20,
      layout: { visibility: sat ? "visible" : "none" },
      paint: {
        "raster-opacity": ["interpolate", ["linear"], ["zoom"], 0, 0.94, 4, 0.98, 12, 1],
        "raster-saturation": -0.12,
        "raster-contrast": 0.12,
        "raster-brightness-max": 0.98,
        "raster-fade-duration": 180,
      },
    },
    {
      id: MAP_LAYER_IDS.hillshade,
      type: "hillshade",
      source: MAP_SOURCE_IDS.terrain,
      minzoom: 2,
      paint: {
        "hillshade-exaggeration": 0.36,
        "hillshade-illumination-direction": 315,
        "hillshade-shadow-color": "#020814",
        "hillshade-highlight-color": "#e0f2fe",
        "hillshade-accent-color": "#0f2942",
      },
    },
    // —— 矢量模式底图（卫星模式下隐藏，避免覆盖真实影像）——
    {
      id: "vec-water",
      type: "fill",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "water",
      filter: ["!=", ["get", "brunnel"], "tunnel"],
      layout: { visibility: visibility("vec-water") },
      paint: { "fill-color": "#0e3c63" },
    },
    {
      id: "vec-landcover-wood",
      type: "fill",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "landcover",
      filter: ["==", ["get", "class"], "wood"],
      layout: { visibility: visibility("wood") },
      paint: { "fill-color": "#1a554b", "fill-opacity": 0.84 },
    },
    {
      id: "vec-landcover-grass",
      type: "fill",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "landcover",
      filter: ["==", ["get", "class"], "grass"],
      layout: { visibility: visibility("grass") },
      paint: { "fill-color": "#1e5a48", "fill-opacity": 0.76 },
    },
    {
      id: "vec-landcover-ice",
      type: "fill",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "landcover",
      filter: ["==", ["get", "class"], "ice"],
      layout: { visibility: visibility("ice") },
      paint: { "fill-color": "#3a6d8a", "fill-opacity": 0.82 },
    },
    {
      id: "vec-landcover-sand",
      type: "fill",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "landcover",
      filter: ["==", ["get", "class"], "sand"],
      layout: { visibility: visibility("sand") },
      paint: { "fill-color": "#6a5634", "fill-opacity": 0.7 },
    },
    {
      id: "vec-park",
      type: "fill",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "park",
      filter: ["match", ["geometry-type"], ["MultiPolygon", "Polygon"], true, false],
      layout: { visibility: visibility("park") },
      paint: { "fill-color": "#1c5449", "fill-opacity": 0.66 },
    },
    {
      id: "vec-landuse-residential",
      type: "fill",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "landuse",
      filter: ["==", ["get", "class"], "residential"],
      minzoom: 10,
      layout: { visibility: visibility("residential") },
      paint: { "fill-color": "#1b3a56", "fill-opacity": 0.66 },
    },
    // —— 海岸线环境光描边：增强卫星/矢量模式下的海陆边界辨识度 ——
    {
      id: MAP_LAYER_IDS.coastline,
      type: "line",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "water",
      minzoom: 2.2,
      paint: {
        "line-color": "#7dd3fc",
        "line-opacity": ["interpolate", ["linear"], ["zoom"], 2.2, 0.1, 4, 0.26, 7, 0.3, 11, 0.16],
        "line-width": ["interpolate", ["linear"], ["zoom"], 2.2, 0.4, 6, 0.8, 11, 1.2],
        "line-blur": 0.4,
      },
    },
    // —— 国界与一级行政区（OpenMapTiles 基础边界）——
    {
      id: "boundary-disputed",
      type: "line",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "boundary",
      filter: ["all", ["!=", ["get", "maritime"], 1], ["==", ["get", "disputed"], 1]],
      paint: {
        "line-color": "#94a3b8",
        "line-opacity": 0.4,
        "line-width": 0.8,
        "line-dasharray": [3, 2],
      },
    },
    {
      id: MAP_LAYER_IDS.boundaryCountry,
      type: "line",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "boundary",
      filter: [
        "all",
        ["==", ["get", "admin_level"], 2],
        ["!=", ["get", "maritime"], 1],
        ["!=", ["get", "disputed"], 1],
        ["!", ["has", "claimed_by"]],
      ],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#7dd3fc",
        "line-opacity": ["interpolate", ["linear"], ["zoom"], 0, 0.4, 3, 0.68, 7, 0.55, 12, 0.4],
        "line-width": ["interpolate", ["linear"], ["zoom"], 0, 0.5, 3, 0.9, 6, 1.3, 12, 2.2],
      },
    },
    {
      id: MAP_LAYER_IDS.boundaryAdmin1,
      type: "line",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "boundary",
      minzoom: 4.2,
      filter: [
        "all",
        ["==", ["typeof", ["get", "admin_level"]], "number"],
        [">=", ["get", "admin_level"], 3],
        ["<=", ["get", "admin_level"], 6],
        ["!=", ["get", "maritime"], 1],
        ["!=", ["get", "disputed"], 1],
        ["!", ["has", "claimed_by"]],
      ],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#38bdf8",
        "line-opacity": ["interpolate", ["linear"], ["zoom"], 4.2, 0.18, 7, 0.32],
        "line-width": ["interpolate", ["linear"], ["zoom"], 4.5, 0.5, 9, 1.0],
        "line-dasharray": [2, 2],
      },
    },
    // —— Natural Earth Admin 1 省界（选中目标国后加载）——
    {
      id: MAP_LAYER_IDS.admin1Hit,
      type: "fill",
      source: MAP_SOURCE_IDS.admin1,
      paint: { "fill-color": "#38bdf8", "fill-opacity": 0.001 },
    },
    {
      id: MAP_LAYER_IDS.admin1Fill,
      type: "fill",
      source: MAP_SOURCE_IDS.admin1,
      maxzoom: 12,
      paint: {
        "fill-color": "#0ea5e9",
        "fill-opacity": ["interpolate", ["linear"], ["zoom"], 3.5, 0.055, 6, 0.04, 10, 0.015],
      },
    },
    {
      id: MAP_LAYER_IDS.admin1Line,
      type: "line",
      source: MAP_SOURCE_IDS.admin1,
      minzoom: 3.2,
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#38bdf8",
        "line-opacity": ["interpolate", ["linear"], ["zoom"], 3.2, 0.5, 4.6, 0.62, 8, 0.72, 12, 0.5],
        "line-width": ["interpolate", ["linear"], ["zoom"], 3.2, 0.6, 9, 1.35],
        "line-dasharray": [2.4, 1.6],
      },
    },
    {
      id: MAP_LAYER_IDS.admin1Selected,
      type: "line",
      source: MAP_SOURCE_IDS.admin1,
      filter: ["==", ["get", "id"], "__none__"],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#fbbf24",
        "line-opacity": 0.95,
        "line-width": ["interpolate", ["linear"], ["zoom"], 4.5, 1.6, 10, 3.0],
      },
    },
    // —— Natural Earth 1:10m 国家边界高亮（准确贴合国家轮廓）——
    {
      id: MAP_LAYER_IDS.countriesHit,
      type: "fill",
      source: MAP_SOURCE_IDS.countries,
      paint: { "fill-color": "#38bdf8", "fill-opacity": 0.001 },
    },
    {
      id: MAP_LAYER_IDS.countryHighlightFill,
      type: "fill",
      source: MAP_SOURCE_IDS.countries,
      filter: ["==", ["get", "code"], "__none__"],
      paint: {
        "fill-color": "#22d3ee",
        "fill-opacity": ["interpolate", ["linear"], ["zoom"], 2, 0.05, 8, 0.075],
      },
    },
    {
      id: MAP_LAYER_IDS.countryHighlightGlow,
      type: "line",
      source: MAP_SOURCE_IDS.countries,
      filter: ["==", ["get", "code"], "__none__"],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#22d3ee",
        "line-opacity": 0.32,
        "line-width": ["interpolate", ["linear"], ["zoom"], 2, 5, 8, 12],
        "line-blur": ["interpolate", ["linear"], ["zoom"], 2, 4, 8, 8],
      },
    },
    {
      id: MAP_LAYER_IDS.countryHighlightLine,
      type: "line",
      source: MAP_SOURCE_IDS.countries,
      filter: ["==", ["get", "code"], "__none__"],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#67e8f9",
        "line-opacity": 0.95,
        "line-width": ["interpolate", ["linear"], ["zoom"], 2, 1.2, 5, 1.8, 10, 2.8, 14, 3.2],
      },
    },
    // —— 道路：高速 / 国道主干 / 次干 / 普通 / 街道 / 步行 ——
    {
      id: "road-casing",
      type: "line",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "transportation",
      minzoom: 5,
      filter: [
        "all",
        ["match", ["get", "brunnel"], ["bridge", "tunnel"], false, true],
        ["match", ["get", "class"], ["motorway", "trunk", "primary", "secondary", "tertiary"], true, false],
      ],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#020617",
        "line-opacity": 0.6,
        "line-width": ["interpolate", ["linear"], ["zoom"], 5, 1.4, 8, 2.2, 12, 4.2, 16, 9.5],
      },
    },
    {
      id: "road-motorway",
      type: "line",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "transportation",
      minzoom: 5,
      filter: [
        "all",
        ["match", ["get", "brunnel"], ["bridge", "tunnel"], false, true],
        ["==", ["get", "class"], "motorway"],
        ["!=", ["get", "ramp"], 1],
      ],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#f59e0b",
        "line-opacity": 0.95,
        "line-width": ["interpolate", ["linear"], ["zoom"], 5, 0.4, 7, 1.0, 10, 2.0, 14, 4.6, 18, 10],
      },
    },
    {
      id: "road-trunk-primary",
      type: "line",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "transportation",
      minzoom: 5.5,
      filter: [
        "all",
        ["match", ["get", "brunnel"], ["bridge", "tunnel"], false, true],
        ["match", ["get", "class"], ["trunk", "primary"], true, false],
        ["!=", ["get", "ramp"], 1],
      ],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#38bdf8",
        "line-opacity": 0.95,
        "line-width": ["interpolate", ["linear"], ["zoom"], 5.5, 0.3, 7.5, 0.95, 10.5, 1.9, 14.5, 4.2, 18, 9],
      },
    },
    {
      id: "road-secondary",
      type: "line",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "transportation",
      minzoom: 7.5,
      filter: ["all", ["==", ["get", "class"], "secondary"], ["!=", ["get", "ramp"], 1]],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#22d3ee",
        "line-opacity": 0.85,
        "line-width": ["interpolate", ["linear"], ["zoom"], 7.5, 0.3, 10, 0.95, 14, 2.8, 18, 7],
      },
    },
    {
      id: "road-tertiary",
      type: "line",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "transportation",
      minzoom: 8.5,
      filter: ["all", ["==", ["get", "class"], "tertiary"], ["!=", ["get", "ramp"], 1]],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#67e8f9",
        "line-opacity": 0.75,
        "line-width": ["interpolate", ["linear"], ["zoom"], 8.5, 0.3, 12, 0.9, 16, 2.8],
      },
    },
    {
      id: "road-link",
      type: "line",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "transportation",
      minzoom: 11,
      filter: ["==", ["get", "ramp"], 1],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#fbbf24",
        "line-opacity": 0.8,
        "line-width": ["interpolate", ["linear"], ["zoom"], 11, 0.35, 14, 1.0, 17, 2.8],
      },
    },
    {
      id: "road-minor",
      type: "line",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "transportation",
      minzoom: 11,
      filter: ["all", ["==", ["get", "class"], "minor"], ["!=", ["get", "ramp"], 1]],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#cbd5e1",
        "line-opacity": 0.78,
        "line-width": ["interpolate", ["linear"], ["zoom"], 11, 0.2, 14, 1.0, 17, 3.0, 19, 5],
      },
    },
    {
      id: "road-service",
      type: "line",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "transportation",
      minzoom: 12,
      filter: ["match", ["get", "class"], ["service", "track"], true, false],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#94a3b8",
        "line-opacity": 0.7,
        "line-width": ["interpolate", ["linear"], ["zoom"], 12, 0.2, 15, 0.9, 18, 2.2],
      },
    },
    {
      id: "road-path",
      type: "line",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "transportation",
      minzoom: 13.5,
      filter: ["match", ["get", "class"], ["path", "pedestrian"], true, false],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#94a3b8",
        "line-opacity": 0.72,
        "line-width": ["interpolate", ["linear"], ["zoom"], 13.5, 0.35, 17, 1.2],
        "line-dasharray": [1.4, 1.2],
      },
    },
    {
      id: "road-rail",
      type: "line",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "transportation",
      minzoom: 8,
      filter: ["==", ["get", "class"], "rail"],
      paint: {
        "line-color": "#64748b",
        "line-opacity": 0.65,
        "line-width": ["interpolate", ["linear"], ["zoom"], 8, 0.35, 12, 0.8, 16, 1.4],
        "line-dasharray": [3, 2],
      },
    },
    // —— 建筑轮廓与 3D 体块（高层级）：高度取 OpenMapTiles render_height（真实建筑高度），缺失时保守回退 6m ——
    {
      id: MAP_LAYER_IDS.buildingsFill,
      type: "fill",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "building",
      minzoom: 12.6,
      paint: {
        "fill-color": "#0f2238",
        "fill-opacity": sat ? 0.1 : 0.62,
        "fill-outline-color": sat ? "#7dd3fc" : "#1e3a5f",
      },
    },
    {
      id: MAP_LAYER_IDS.buildings3d,
      type: "fill-extrusion",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "building",
      minzoom: 12.6,
      filter: ["!", ["has", "hide_3d"]],
      paint: {
        "fill-extrusion-color": [
          "interpolate", ["linear"], ["coalesce", ["get", "render_height"], 0],
          0, "#1e3a5f",
          24, "#2563a6",
          60, "#2f8fbf",
          120, "#60c5f0",
          240, "#e0f7ff",
        ],
        "fill-extrusion-opacity": sat ? 0.72 : 0.88,
        "fill-extrusion-height": ["max", 3, ["coalesce", ["get", "render_height"], ["get", "height"], 6]],
        "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0],
        "fill-extrusion-vertical-gradient": true,
        "fill-extrusion-ambient-occlusion-wall-intensity": 0.5,
        "fill-extrusion-ambient-occlusion-ground-intensity": 0.35,
        "fill-extrusion-ambient-occlusion-ground-radius": 30,
      },
    },
    // —— 标签系统：统一在 MapLibre 内做碰撞检测，按层级控制显隐 ——
    {
      id: "road-label-major",
      type: "symbol",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "transportation_name",
      minzoom: 12,
      filter: [
        "match",
        ["get", "class"],
        ["motorway", "trunk", "primary", "secondary", "tertiary"],
        true,
        false,
      ],
      layout: {
        "symbol-placement": "line",
        "text-field": zhNameExpression(),
        "text-font": FONT_REGULAR,
        "text-size": ["interpolate", ["linear"], ["zoom"], 12, 10.5, 15, 12.5, 18, 14],
        "text-max-angle": 30,
        "text-padding": 4,
        "symbol-avoid-edges": true,
      },
      paint: {
        "text-color": "#e2e8f0",
        "text-halo-color": "#020617",
        "text-halo-width": 1.2,
        "text-opacity": 0.92,
      },
    },
    {
      id: "road-label-minor",
      type: "symbol",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "transportation_name",
      minzoom: 14.5,
      filter: ["match", ["get", "class"], ["minor", "service", "track"], true, false],
      layout: {
        "symbol-placement": "line",
        "text-field": zhNameExpression(),
        "text-font": FONT_REGULAR,
        "text-size": ["interpolate", ["linear"], ["zoom"], 14.5, 9.5, 17, 11.5],
        "text-max-angle": 30,
        "text-padding": 6,
        "symbol-avoid-edges": true,
      },
      paint: {
        "text-color": "#cbd5e1",
        "text-halo-color": "#020617",
        "text-halo-width": 1.2,
        "text-opacity": 0.85,
      },
    },
    {
      id: MAP_LAYER_IDS.admin1Label,
      type: "symbol",
      source: MAP_SOURCE_IDS.admin1Labels,
      minzoom: 4.2,
      maxzoom: 11.5,
      layout: {
        "text-field": ["coalesce", ["get", "name"], ["get", "nameEn"]],
        "text-font": FONT_REGULAR,
        "text-size": ["interpolate", ["linear"], ["zoom"], 4.2, 9.5, 7, 11.5, 10, 13],
        "text-max-width": 8,
        "text-padding": 8,
        "text-allow-overlap": false,
        "text-optional": true,
        "symbol-avoid-edges": true,
        "symbol-sort-key": ["get", "index"],
      },
      paint: {
        "text-color": "#e0f2fe",
        "text-halo-color": "#020617",
        "text-halo-width": 1.6,
        "text-opacity": 0.9,
      },
    },
    {
      id: "place-country",
      type: "symbol",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "place",
      minzoom: 1.6,
      maxzoom: 8.5,
      filter: ["==", ["get", "class"], "country"],
      layout: {
        "text-field": zhNameExpression(),
        "text-font": FONT_BOLD,
        "text-size": ["interpolate", ["linear"], ["zoom"], 1.6, 10, 3.5, 14, 6, 19],
        "text-max-width": 6,
        "text-padding": 8,
        "text-allow-overlap": false,
        "text-optional": true,
        "symbol-avoid-edges": true,
        "symbol-sort-key": ["coalesce", ["get", "rank"], 99],
      },
      paint: {
        "text-color": "#f8fafc",
        "text-halo-color": "#020617",
        "text-halo-width": 1.8,
        "text-opacity": 0.95,
      },
    },
    {
      id: "place-state",
      type: "symbol",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "place",
      minzoom: 4.2,
      maxzoom: 9,
      filter: ["==", ["get", "class"], "state"],
      layout: {
        "text-field": zhNameExpression(),
        "text-font": FONT_ITALIC,
        "text-size": ["interpolate", ["linear"], ["zoom"], 4.2, 10, 7.5, 12.5],
        "text-max-width": 9,
        "text-padding": 6,
        "text-allow-overlap": false,
        "text-optional": true,
        "symbol-avoid-edges": true,
        "symbol-sort-key": ["coalesce", ["get", "rank"], 99],
      },
      paint: {
        "text-color": "#bae6fd",
        "text-halo-color": "#020617",
        "text-halo-width": 1.4,
        "text-opacity": 0.85,
      },
    },
    {
      id: "place-city-capital",
      type: "symbol",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "place",
      minzoom: 3.2,
      filter: ["all", ["==", ["get", "class"], "city"], ["==", ["get", "capital"], 2]],
      layout: {
        "text-field": zhNameExpression(),
        "text-font": FONT_BOLD,
        "text-size": ["interpolate", ["linear"], ["zoom"], 3.2, 11, 7, 15, 12, 19],
        "text-max-width": 8,
        "text-padding": 5,
        "text-allow-overlap": false,
        "text-optional": true,
        "symbol-avoid-edges": true,
        "symbol-sort-key": ["coalesce", ["get", "rank"], 1],
      },
      paint: {
        "text-color": "#fef3c7",
        "text-halo-color": "#020617",
        "text-halo-width": 1.8,
      },
    },
    {
      id: "place-city",
      type: "symbol",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "place",
      minzoom: 4,
      filter: ["all", ["==", ["get", "class"], "city"], ["!=", ["get", "capital"], 2]],
      layout: {
        "text-field": zhNameExpression(),
        "text-font": FONT_REGULAR,
        "text-size": ["interpolate", ["linear"], ["zoom"], 4, 10, 7.5, 13.5, 12, 18],
        "text-max-width": 8,
        "text-padding": 5,
        "text-allow-overlap": false,
        "text-optional": true,
        "symbol-avoid-edges": true,
        "symbol-sort-key": ["coalesce", ["get", "rank"], 20],
      },
      paint: {
        "text-color": "#f1f5f9",
        "text-halo-color": "#020617",
        "text-halo-width": 1.6,
      },
    },
    {
      id: "place-town",
      type: "symbol",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "place",
      minzoom: 7.5,
      filter: ["==", ["get", "class"], "town"],
      layout: {
        "text-field": zhNameExpression(),
        "text-font": FONT_REGULAR,
        "text-size": ["interpolate", ["linear"], ["zoom"], 7.5, 10, 12, 14],
        "text-max-width": 8,
        "text-padding": 5,
        "text-allow-overlap": false,
        "text-optional": true,
        "symbol-avoid-edges": true,
        "symbol-sort-key": ["coalesce", ["get", "rank"], 40],
      },
      paint: {
        "text-color": "#e2e8f0",
        "text-halo-color": "#020617",
        "text-halo-width": 1.5,
      },
    },
    {
      id: "place-village",
      type: "symbol",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "place",
      minzoom: 10.5,
      filter: [
        "match",
        ["get", "class"],
        ["village", "hamlet", "suburb", "quarter", "neighbourhood"],
        true,
        false,
      ],
      layout: {
        "text-field": zhNameExpression(),
        "text-font": FONT_REGULAR,
        "text-size": ["interpolate", ["linear"], ["zoom"], 10.5, 9.5, 14, 12, 17, 13.5],
        "text-max-width": 8,
        "text-padding": 6,
        "text-allow-overlap": false,
        "text-optional": true,
        "symbol-avoid-edges": true,
        "symbol-sort-key": ["coalesce", ["get", "rank"], 60],
      },
      paint: {
        "text-color": "#cbd5e1",
        "text-halo-color": "#020617",
        "text-halo-width": 1.3,
        "text-opacity": 0.9,
      },
    },
    {
      id: "poi-label",
      type: "symbol",
      source: MAP_SOURCE_IDS.vector,
      "source-layer": "poi",
      minzoom: 15,
      filter: [
        "all",
        ["<=", ["get", "rank"], 10],
        [
          "match",
          ["get", "class"],
          ["airport", "rail", "bus", "hospital", "museum", "attraction", "park"],
          true,
          false,
        ],
      ],
      layout: {
        "text-field": zhNameExpression(),
        "text-font": FONT_REGULAR,
        "text-size": ["interpolate", ["linear"], ["zoom"], 15, 9.5, 18, 12],
        "text-max-width": 8,
        "text-padding": 5,
        "text-allow-overlap": false,
        "text-optional": true,
        "symbol-avoid-edges": true,
        "symbol-sort-key": ["coalesce", ["get", "rank"], 50],
      },
      paint: {
        "text-color": "#cbd5e1",
        "text-halo-color": "#020617",
        "text-halo-width": 1.2,
        "text-opacity": 0.88,
      },
    },
    // —— 新闻标记（只做国家级定位，不伪造事件级坐标）——
    {
      id: "news-markers-halo",
      type: "circle",
      source: MAP_SOURCE_IDS.markers,
      paint: {
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 2, 7, 6, 12],
        "circle-color": "#22d3ee",
        "circle-opacity": 0.18,
      },
    },
    {
      id: MAP_LAYER_IDS.markers,
      type: "circle",
      source: MAP_SOURCE_IDS.markers,
      paint: {
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 2, 3.6, 6, 5.6, 10, 7],
        "circle-color": "#f59e0b",
        "circle-opacity": 0.92,
        "circle-stroke-color": "#fef3c7",
        "circle-stroke-width": 1.2,
      },
    },
    {
      id: MAP_LAYER_IDS.markersLabel,
      type: "symbol",
      source: MAP_SOURCE_IDS.markers,
      minzoom: 3.2,
      maxzoom: 8.5,
      layout: {
        "text-field": ["concat", ["get", "name"], " · ", ["to-string", ["get", "count"]]],
        "text-font": FONT_BOLD,
        "text-size": 10.5,
        "text-offset": [0, 1.35],
        "text-anchor": "top",
        "text-allow-overlap": false,
        "text-optional": true,
        "symbol-avoid-edges": true,
        "symbol-sort-key": ["-", 0, ["get", "count"]],
      },
      paint: {
        "text-color": "#fde68a",
        "text-halo-color": "#020617",
        "text-halo-width": 1.4,
      },
    },
  ];

  return {
    version: 8,
    name: "Polyglobe Dual Engine",
    glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
    projection: { type: "globe" },
    sky: skySpecFor(mode),
    light: DEFAULT_MAP_LIGHT,
    sources,
    layers: layers as unknown as LayerSpecification[],
  } as StyleSpecification;
}

/** 切换卫星/矢量底图（同步切换背景色、回退地形显隐、建筑透明度与深空大气）。 */
export function applyBasemapMode(map: mapLibreMapLike, mode: BasemapMode): void {
  const sat = mode === "satellite";
  try {
    map.setLayoutProperty(MAP_LAYER_IDS.satellite, "visibility", sat ? "visible" : "none");
    map.setLayoutProperty(MAP_LAYER_IDS.relief, "visibility", sat ? "visible" : "none");
    for (const id of VECTOR_BASE_LAYERS) {
      map.setLayoutProperty(id, "visibility", sat ? "none" : "visible");
    }
    map.setPaintProperty(MAP_LAYER_IDS.background, "background-color", sat ? "#030712" : "#071522");
    map.setPaintProperty(MAP_LAYER_IDS.hillshade, "hillshade-exaggeration", sat ? 0.34 : 0.72);
    map.setPaintProperty(MAP_LAYER_IDS.buildingsFill, "fill-opacity", sat ? 0.1 : 0.62);
    map.setPaintProperty(MAP_LAYER_IDS.buildingsFill, "fill-outline-color", sat ? "#7dd3fc" : "#1e3a5f");
    map.setPaintProperty(MAP_LAYER_IDS.buildings3d, "fill-extrusion-opacity", sat ? 0.72 : 0.88);
    map.setSky?.(skySpecFor(mode));
  } catch {
    /* 样式尚未加载完成时忽略；MapLibre load 后会再次应用 */
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any */
type mapLibreMapLike = {
  setLayoutProperty: (...args: any[]) => any;
  setPaintProperty: (...args: any[]) => any;
  setSky?: (...args: any[]) => any;
  setTerrain?: (...args: any[]) => any;
};

/** 3D 地形开关：Terrarium DEM 高程由 MapLibre 地形引擎渲染（真实网格起伏，非颜色模拟）。 */
export function applyTerrainMode(map: mapLibreMapLike & { setTerrain: (...args: any[]) => any }, enabled: boolean): void {
  try {
    if (enabled) map.setTerrain({ source: MAP_SOURCE_IDS.terrain, exaggeration: 1.35 });
    else map.setTerrain(null);
  } catch {
    /* 部分旧版/异常 WebGL 上下文不支持地形时保持 2D hillshade */
  }
}