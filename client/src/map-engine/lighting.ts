/**
 * POLYGLOBE 双引擎地图 —— 空间氛围与太阳方向光照。
 *
 * 与 Three.js 全球引擎共用 client/src/solar.ts 的 subsolarPoint（Meeus 视太阳直射点），
 * 保证 MapLibre 的 Hillshade / 3D 建筑光照方向与全球地球昼夜系统来自同一套太阳位置。
 * MapLibre light.position 语义：[r 径向距离, a 方位角（正北 0°，顺时针）, p 极角（0° 天顶，180° 天底）]。
 */
import type { LightSpecification, SkySpecification } from "maplibre-gl";
import { subsolarPoint } from "../solar";
import type { BasemapMode } from "./style";

const DEG = Math.PI / 180;

export type MapSunLight = {
  /** 太阳直射点（度） */
  subsolarLat: number;
  subsolarLon: number;
  /** 以地图中心为观察点：太阳方位角（正北 0°，顺时针，度） */
  azimuth: number;
  /** 以地图中心为观察点：太阳极角（0° 天顶，90° 地平线，>90° 地平线下，度） */
  polar: number;
  /** 太阳高度角 = 90 - polar（度） */
  elevation: number;
  /** 太阳是否在地平线以下 */
  belowHorizon: boolean;
  /** MapLibre 定向光强度（0–1） */
  intensity: number;
  /** MapLibre 环境光强度（0–1） */
  ambientIntensity: number;
  /** MapLibre light.position 三元组 */
  position: [number, number, number];
  /** MapLibre LightSpecification（可直接传给 map.setLight） */
  light: LightSpecification;
};

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function dot(a: [number, number, number], b: [number, number, number]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function unitFromLonLat(lonDeg: number, latDeg: number): [number, number, number] {
  const lon = lonDeg * DEG;
  const lat = latDeg * DEG;
  const c = Math.cos(lat);
  return [c * Math.cos(lon), c * Math.sin(lon), Math.sin(lat)];
}

/**
 * 计算地图中心处的太阳方向与 MapLibre 光照参数。
 * 中心位于直射点时 polar ≈ 0；位于夜半球时 polar > 90。
 */
export function solarLightAt(centerLon: number, centerLat: number, date: Date = new Date()): MapSunLight {
  const sub = subsolarPoint(date);
  const up = unitFromLonLat(centerLon, centerLat);
  const lon = centerLon * DEG;
  const lat = centerLat * DEG;
  const east: [number, number, number] = [-Math.sin(lon), Math.cos(lon), 0];
  const north: [number, number, number] = [-Math.sin(lat) * Math.cos(lon), -Math.sin(lat) * Math.sin(lon), Math.cos(lat)];
  const sunVec = unitFromLonLat(sub.lon, sub.lat);

  const e = dot(sunVec, east);
  const n = dot(sunVec, north);
  const u = dot(sunVec, up);

  const polar = Math.acos(clamp(u, -1, 1)) / DEG;
  const elevation = 90 - polar;
  const azimuth = ((Math.atan2(e, n) / DEG) + 360) % 360;
  // 太阳落到地平线附近时逐渐从暖白日光过渡到冷色月光，避免夜间建筑死黑或过曝。
  const day = clamp((u + 0.08) / 0.28, 0, 1);
  const belowHorizon = elevation < -0.5;
  const intensity = belowHorizon ? 0.22 : 0.2 + 0.32 * day;
  const ambientIntensity = belowHorizon ? 0.68 : 0.58 - 0.16 * day;
  const position: [number, number, number] = [
    1.25,
    Math.round(azimuth * 10) / 10,
    Math.round(clamp(polar, 0, 178) * 10) / 10,
  ];
  const light: LightSpecification = {
    anchor: "map",
    position,
    color: belowHorizon ? "#9db7dc" : "#fff3d6",
    intensity: Math.round(intensity * 100) / 100,
    "ambient-color": belowHorizon ? "#3b4f70" : "#bfdbfe",
    "ambient-intensity": Math.round(ambientIntensity * 100) / 100,
  };
  return {
    subsolarLat: Math.round(sub.lat * 1000) / 1000,
    subsolarLon: Math.round(sub.lon * 1000) / 1000,
    azimuth: Math.round(azimuth * 10) / 10,
    polar: Math.round(polar * 10) / 10,
    elevation: Math.round(elevation * 10) / 10,
    belowHorizon,
    intensity: light.intensity as number,
    ambientIntensity: light["ambient-intensity"] as number,
    position,
    light,
  };
}

/**
 * MapLibre Sky / Fog / 大气层配置：深空科技风格。
 * 低缩放（Globe 可见球缘）显示深蓝大气与边缘散射；高缩放（Mercator 街区视角）淡出，
 * 避免雾化遮挡卫星影像与道路建筑。
 */
export function skySpecFor(mode: BasemapMode): SkySpecification {
  const sat = mode === "satellite";
  return {
    "sky-color": sat ? "#01030a" : "#020814",
    "sky-horizon-blend": sat ? 0.32 : 0.28,
    "horizon-color": sat ? "#0a2744" : "#0d3352",
    "horizon-fog-blend": 0.48,
    "fog-color": sat ? "#071426" : "#061422",
    "fog-ground-blend": 0.72,
    "atmosphere-blend": ["interpolate", ["linear"], ["zoom"], 0, 1, 5, 0.96, 8, 0.78, 11, 0.34, 13, 0],
  };
}

/** 初始 light（真实太阳方向由 applySolarLighting 在样式就绪与 moveend 时写入）。 */
export const DEFAULT_MAP_LIGHT: LightSpecification = {
  anchor: "map",
  position: [1.25, 315, 32],
  color: "#fff3d6",
  intensity: 0.42,
  "ambient-color": "#bfdbfe",
  "ambient-intensity": 0.46,
};

type SolarMapLike = {
  setLight?: (...args: any[]) => unknown;
  setPaintProperty?: (...args: any[]) => unknown;
};

/**
 * 将太阳方向写入 MapLibre：定向光（3D 建筑/地形）+ Hillshade 光源方向。
 * 任一 API 失败都不抛出，避免影响地图主流程。
 */
export function applySolarLighting(
  map: SolarMapLike,
  centerLon: number,
  centerLat: number,
  date: Date = new Date(),
): MapSunLight {
  const info = solarLightAt(centerLon, centerLat, date);
  try {
    map.setLight?.(info.light);
  } catch {
    /* 忽略样式尚未就绪等情况 */
  }
  try {
    map.setPaintProperty?.("terrain-hillshade", "hillshade-illumination-direction", info.azimuth);
  } catch {
    /* 忽略 */
  }
  return info;
}