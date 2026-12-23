/**
 * POLYGLOBE 双引擎地图 —— 国家/行政区包围盒、自动适配与 LOD 纯函数。
 * 不依赖 MapLibre 运行时，便于单测覆盖跨日期变更线、多岛、小国等情况。
 */

export type LngLatTuple = [number, number];
export type LonLatBounds = {
  west: number;
  east: number;
  south: number;
  north: number;
  /** 包围盒跨国际日期变更线（west > east，经度弧从 west 向东经 180° 到 east） */
  crossesAntimeridian: boolean;
  /** 经度弧宽度（度），0–360 */
  lonSpan: number;
  center: LngLatTuple;
};

export type FitPadding = { top: number; right: number; bottom: number; left: number };
export type MapSize = { width: number; height: number };

export const WEB_MERCATOR_TILE_SIZE = 512;
export const MAX_COUNTRY_FIT_ZOOM = 11.2;

export function wrapLon(lon: number): number {
  let x = ((lon + 180) % 360 + 360) % 360 - 180;
  if (x === -180 && lon > 0) x = 180;
  return x;
}

/**
 * 经度最小覆盖弧：把所有经度点排序后找最大间隙，覆盖弧就是“最大间隙之外”的部分。
 * 这样不会把跨日期变更线的国家（俄罗斯、斐济、美国阿留申）错误地拉成 360°；
 * 也不会用简单算术平均把中心算到非洲/大西洋。
 */
export function minimalLongitudeArc(lons: number[]): {
  west: number;
  east: number;
  crossesAntimeridian: boolean;
  lonSpan: number;
  centerLon: number;
} {
  if (lons.length === 0) {
    return { west: -180, east: 180, crossesAntimeridian: false, lonSpan: 360, centerLon: 0 };
  }
  const normalized = lons.map((v) => {
    let x = ((v + 180) % 360 + 360) % 360 - 180;
    return x;
  }).sort((a, b) => a - b);

  // 去重（保留 1e-9 精度）
  const uniq: number[] = [];
  for (const v of normalized) {
    if (!uniq.length || Math.abs(v - uniq[uniq.length - 1]) > 1e-9) uniq.push(v);
  }
  if (uniq.length === 1) {
    return { west: uniq[0], east: uniq[0], crossesAntimeridian: false, lonSpan: 0, centerLon: uniq[0] };
  }

  let maxGap = -1;
  let gapIndex = -1; // 间隙位于 uniq[gapIndex] 与 uniq[(gapIndex + 1) % n] 之间
  for (let i = 0; i < uniq.length; i++) {
    const next = i + 1 < uniq.length ? uniq[i + 1] : uniq[0] + 360;
    const gap = next - uniq[i];
    if (gap > maxGap) {
      maxGap = gap;
      gapIndex = i;
    }
  }
  if (maxGap >= 359.999) {
    return { west: -180, east: 180, crossesAntimeridian: false, lonSpan: 360, centerLon: 0 };
  }

  const startIdx = (gapIndex + 1) % uniq.length;
  const rawWest = uniq[startIdx];
  const rawEastRaw = uniq[gapIndex] + (gapIndex < startIdx ? 360 : 0);
  const rawEast = rawEastRaw < rawWest ? rawEastRaw + 360 : rawEastRaw;
  const lonSpan = Math.min(360, rawEast - rawWest);

  let centerLon = rawWest + lonSpan / 2;
  centerLon = wrapLon(centerLon);

  if (rawWest > 180 || rawEast > 180) {
    // 覆盖弧穿过 180°：把西端归一到 [-180,180)，东端归一到 (-180,180]
    const west = wrapLon(rawWest);
    let east = rawEast - 360 * Math.floor((rawEast + 180) / 360);
    if (east <= -180) east += 360;
    if (east > 180) east -= 360;
    return { west, east, crossesAntimeridian: true, lonSpan, centerLon };
  }
  return {
    west: rawWest,
    east: rawEast,
    crossesAntimeridian: false,
    lonSpan,
    centerLon,
  };
}

export function boundsFromLonLatPoints(points: LngLatTuple[], fallback?: LonLatBounds): LonLatBounds {
  if (!points.length) {
    return fallback ?? {
      west: -180, east: 180, south: -85, north: 85,
      crossesAntimeridian: false, lonSpan: 360, center: [0, 0],
    };
  }
  const lons: number[] = [];
  let south = 90, north = -90;
  for (const [lon, lat] of points) {
    lons.push(lon);
    if (lat < south) south = lat;
    if (lat > north) north = lat;
  }
  const arc = minimalLongitudeArc(lons);
  return {
    west: arc.west,
    east: arc.east,
    south,
    north,
    crossesAntimeridian: arc.crossesAntimeridian,
    lonSpan: arc.lonSpan,
    center: [arc.centerLon, (south + north) / 2],
  };
}

type FlatRing = number[];

function collectFlatRing(ring: FlatRing, lons: number[], latBox: { south: number; north: number }): void {
  for (let i = 0; i + 1 < ring.length; i += 2) {
    lons.push(ring[i]);
    const lat = ring[i + 1];
    if (lat < latBox.south) latBox.south = lat;
    if (lat > latBox.north) latBox.north = lat;
  }
}

/** 现有 countries.json / admin1 的 { polys: number[][][] }（polys[poly][ring]=扁平静纬度数组）。 */
export function boundsFromPolys(polys: number[][][]): LonLatBounds {
  const lons: number[] = [];
  const latBox = { south: 90, north: -90 };
  for (const poly of polys) {
    for (const ring of poly) collectFlatRing(ring, lons, latBox);
  }
  if (!lons.length) {
    return { west: -180, east: 180, south: -85, north: 85, crossesAntimeridian: false, lonSpan: 360, center: [0, 0] };
  }
  const arc = minimalLongitudeArc(lons);
  return {
    west: arc.west,
    east: arc.east,
    south: latBox.south,
    north: latBox.north,
    crossesAntimeridian: arc.crossesAntimeridian,
    lonSpan: arc.lonSpan,
    center: [arc.centerLon, (latBox.south + latBox.north) / 2],
  };
}

/** 从任意 GeoJSON 几何体提取经纬度点（Point/MultiPoint/LineString/Polygon/MultiPolygon/GeometryCollection）。 */
export function collectGeometryPoints(geometry: unknown, out: LngLatTuple[] = []): LngLatTuple[] {
  if (!geometry || typeof geometry !== "object") return out;
  const g = geometry as { type?: string; coordinates?: unknown; geometries?: unknown[] };
  const walk = (value: unknown): void => {
    if (!Array.isArray(value)) return;
    if (typeof value[0] === "number" && typeof value[1] === "number") {
      out.push([value[0], value[1]]);
      return;
    }
    for (const child of value) walk(child);
  };
  if (g.type === "GeometryCollection" && Array.isArray(g.geometries)) {
    for (const child of g.geometries) collectGeometryPoints(child, out);
  } else {
    walk(g.coordinates);
  }
  return out;
}

export function boundsFromGeometry(geometry: unknown, fallback?: LonLatBounds): LonLatBounds {
  return boundsFromLonLatPoints(collectGeometryPoints(geometry), fallback);
}

export function boundsFromFlatPolysOrCoordinates(value: unknown): LonLatBounds | null {
  if (!Array.isArray(value) || !value.length) return null;
  const points: LngLatTuple[] = [];
  const walk = (v: unknown): void => {
    if (!Array.isArray(v)) return;
    if (typeof v[0] === "number" && typeof v[1] === "number") {
      points.push([v[0], v[1]]);
    } else {
      for (const child of v) walk(child);
    }
  };
  walk(value);
  return points.length ? boundsFromLonLatPoints(points) : null;
}

/**
 * 墨卡托 Y（0 在北极，1 在南极），纬度钳制在 ±85.051129°。
 * 用于纯数学计算 fitZoom，避免依赖地图实例做单元测试。
 */
export function mercatorY(lat: number): number {
  const clamped = Math.max(-85.051129, Math.min(85.051129, lat));
  const rad = (clamped * Math.PI) / 180;
  return (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2;
}

export type FitView = { center: LngLatTuple; zoom: number; lonSpan: number; latSpan: number };

/** 墨卡托 Y（0 在北极，1 在南极）的反函数（纬度，度）。 */
export function mercatorLat(yNorm: number): number {
  const y = Math.max(0, Math.min(1, yNorm));
  return (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
}

/**
 * 根据国家包围盒、容器尺寸和 padding（px）计算相机中心与缩放级别。
 * 经度用最小覆盖弧（支持跨日期变更线）；纬度用墨卡托投影后的 y 跨度。
 * 非对称 padding（左侧新闻面板、移动端底部抽屉）会把“包围盒视觉中心”推到可用区域中心，
 * 而不是简单地把国家放在整个画布中心导致一部分被面板遮挡。
 */
export function computeFitView(
  bounds: LonLatBounds,
  size: MapSize,
  padding: FitPadding,
  opts: { maxZoom?: number; minZoom?: number } = {},
): FitView {
  const availW = Math.max(120, size.width - padding.left - padding.right);
  const height = Math.max(120, size.height - padding.top - padding.bottom);
  const maxZoom = opts.maxZoom ?? MAX_COUNTRY_FIT_ZOOM;
  const minZoom = opts.minZoom ?? 0;

  const lonSpan = Math.max(0.02, Math.min(360, bounds.lonSpan || 360));
  const yTop = mercatorY(bounds.north);
  const yBottom = mercatorY(bounds.south);
  const latSpan = Math.max(0.0008, Math.abs(yBottom - yTop));
  const widthNorm = lonSpan / 360;

  const worldSize = Math.min(availW / widthNorm, height / latSpan);
  const rawZoom = Math.log2(worldSize / WEB_MERCATOR_TILE_SIZE);
  const zoom = Math.max(minZoom, Math.min(maxZoom, Math.round(rawZoom * 1000) / 1000));

  // 计算使包围盒视觉中心落在可用区域中心的相机中心（Web Mercator 归一化坐标）。
  const worldAtZoom = WEB_MERCATOR_TILE_SIZE * 2 ** zoom;
  // 包围盒中心由覆盖弧计算（跨日期变更线的美国/俄罗斯不能用国家标签点或算术平均）
  let midLon: number;
  if (bounds.crossesAntimeridian) {
    const eastUnwrapped = bounds.east < bounds.west ? bounds.east + 360 : bounds.east;
    midLon = (bounds.west + eastUnwrapped) / 2;
  } else {
    midLon = (bounds.west + bounds.east) / 2;
  }
  const midXNorm = ((((midLon + 180) % 360) + 360) % 360) / 360;
  const yNorth = mercatorY(bounds.north);
  const ySouth = mercatorY(bounds.south);
  const midYNorm = (yNorth + ySouth) / 2;
  const fx = (padding.left + availW / 2) / size.width;
  const fy = (padding.top + height / 2) / size.height;
  const centerXNorm = midXNorm - (fx - 0.5) * (size.width / worldAtZoom);
  const centerYNorm = midYNorm - (fy - 0.5) * (size.height / worldAtZoom);
  const centerLon = wrapLon(centerXNorm * 360 - 180);
  const centerLat = mercatorLat(centerYNorm);

  return {
    center: [centerLon, centerLat],
    zoom,
    lonSpan,
    latSpan: bounds.north - bounds.south,
  };
}

/** 地图内叠加的面板布局：桌面左侧面板，移动端底部抽屉；padding 同步给 fitBounds。 */
export function fitPaddingFor(
  size: MapSize,
  opts: { panelOpen: boolean; mobile?: boolean; hasTopbar?: boolean } = { panelOpen: true },
): FitPadding {
  const mobile = opts.mobile ?? size.width < 720;
  if (mobile) {
    const panelH = opts.panelOpen ? Math.min(290, Math.max(160, size.height * 0.4)) : 0;
    return {
      top: 78,
      right: 18,
      bottom: panelH + (panelH ? 24 : 24),
      left: 18,
    };
  }
  const panelW = opts.panelOpen ? Math.min(350, Math.max(270, size.width * 0.32)) : 0;
  return {
    top: 82,
    right: 38,
    bottom: 58,
    left: Math.round(panelW + 32),
  };
}

export type MapLod = "global" | "country" | "province" | "city" | "street";

export const LOD_LABEL: Record<MapLod, string> = {
  global: "全球级",
  country: "国家级",
  province: "省级",
  city: "城市级",
  street: "街道级",
};

export function lodForZoom(zoom: number, hasProvinceLayer = true): MapLod {
  if (zoom < 2.4) return "global";
  if (zoom < 4.8) return "country";
  if (zoom < 8.4) return hasProvinceLayer ? "province" : "country";
  if (zoom < 12.4) return "city";
  return "street";
}

/** 给测试和调试用的国家中心/范围摘要（来自 countries.json 的精简结构）。 */
export type CountryBoundsSource = {
  id: string;
  name: string;
  nameEn?: string;
  label: [number, number];
  bbox?: [number, number, number, number];
  polys?: number[][][];
};

export function countryBoundsFromFeature(c: CountryBoundsSource): LonLatBounds {
  if (c.polys?.length) {
    // 保留 minimalLongitudeArc 计算出的覆盖弧中心（跨日期变更线时不能用国家标签点代替）
    return boundsFromPolys(c.polys);
  }
  if (c.bbox) {
    const [minLon, minLat, maxLon, maxLat] = c.bbox;
    const arc = minimalLongitudeArc([minLon, maxLon]);
    return {
      west: arc.west,
      east: arc.east,
      south: minLat,
      north: maxLat,
      crossesAntimeridian: arc.crossesAntimeridian,
      lonSpan: arc.lonSpan,
      center: [c.label[0], (minLat + maxLat) / 2],
    };
  }
  return {
    west: c.label[0] - 1, east: c.label[0] + 1,
    south: c.label[1] - 1, north: c.label[1] + 1,
    crossesAntimeridian: false, lonSpan: 2, center: [c.label[0], c.label[1]],
  };
}