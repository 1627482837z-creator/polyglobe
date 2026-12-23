/**
 * POLYGLOBE 双引擎地图 —— GeoJSON 适配层。
 * 把现有 Natural Earth 精简数据（countries.json / admin1/*.json）与
 * Natural Earth 1:10m Admin 0 原始 GeoJSON 转成 MapLibre 可用的 FeatureCollection。
 */
import type { Admin1Payload, ProvinceFeature } from "../geo";

export type Admin0SourceFeature = {
  type: "Feature";
  properties?: Record<string, unknown> | null;
  geometry?: { type: string; coordinates: unknown } | null;
};

export type Admin0Collection = {
  type: "FeatureCollection";
  features: Admin0SourceFeature[];
};

export type CountryMapProps = {
  code: string;
  name: string;
  nameEn: string;
  iso3: string;
  continent: string;
};

export type CountryMapFeature = {
  type: "Feature";
  id?: string | number;
  properties: CountryMapProps;
  geometry: { type: string; coordinates: unknown };
};

export type CountryMapCollection = {
  type: "FeatureCollection";
  features: CountryMapFeature[];
};

function str(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

/** NE 1:10m 原始数据 -> 只保留地图需要的字段，体积与内存显著下降，且字段名统一。 */
export function normalizeAdmin0(raw: Admin0Collection): CountryMapCollection {
  const features: CountryMapFeature[] = [];
  for (const f of raw.features ?? []) {
    if (!f?.geometry) continue;
    const p = f.properties ?? {};
    const code = str(p.ADM0_A3 || p.ISO_A3 || p.SOV_A3).toUpperCase();
    if (!code) continue;
    const nameEn = str(p.NAME_EN || p.NAME || p.ADMIN || code);
    const name = str(p.NAME_ZH || p.NAME || nameEn);
    features.push({
      type: "Feature",
      properties: {
        code,
        name,
        nameEn,
        iso3: str(p.ISO_A3 || code).toUpperCase(),
        continent: str(p.CONTINENT),
      },
      geometry: f.geometry as CountryMapFeature["geometry"],
    });
  }
  return { type: "FeatureCollection", features };
}

/**
 * 1:10m 原始数据获取失败时的兜底：用现有 1:50m Natural Earth 精简国家数据拼出同结构 GeoJSON。
 * 精度略低但不影响地图可用性，且不会因单一静态文件失败而让国界高亮消失。
 */
export function countriesFromPrepared(
  countries: {
    id: string; name: string; nameEn?: string; continent?: string;
    polys: number[][][];
  }[],
): CountryMapCollection {
  const features: CountryMapFeature[] = [];
  for (const c of countries) {
    const polygons: [number, number][][][] = [];
    for (const poly of c.polys ?? []) {
      const rings = poly.map(closeRing).filter((ring) => ring.length >= 4);
      if (rings.length) polygons.push(rings);
    }
    if (!polygons.length) continue;
    features.push({
      type: "Feature",
      properties: {
        code: c.id,
        name: c.name,
        nameEn: c.nameEn ?? c.name,
        iso3: c.id,
        continent: c.continent ?? "",
      },
      geometry: { type: "MultiPolygon", coordinates: polygons },
    });
  }
  return { type: "FeatureCollection", features };
}

function closeRing(flat: number[]): [number, number][] {
  const ring: [number, number][] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) ring.push([flat[i], flat[i + 1]]);
  if (ring.length) {
    const first = ring[0], last = ring[ring.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) ring.push([first[0], first[1]]);
  }
  return ring;
}

export type ProvinceMapProps = {
  id: string;
  code: string;
  name: string;
  nameEn: string;
  type: string;
  centerLon: number;
  centerLat: number;
  index: number;
};

export type ProvinceMapCollection = {
  type: "FeatureCollection";
  features: {
    type: "Feature";
    id: string;
    properties: ProvinceMapProps;
    geometry: { type: "MultiPolygon"; coordinates: [number, number][][][] };
  }[];
};

export function provinceFeature(prov: ProvinceFeature, code: string, index: number): {
  type: "Feature";
  id: string;
  properties: ProvinceMapProps;
  geometry: { type: "MultiPolygon"; coordinates: [number, number][][][] };
} {
  const polygons: [number, number][][][] = [];
  for (const poly of prov.polys ?? []) {
    const rings = poly
      .map(closeRing)
      .filter((ring) => ring.length >= 4);
    if (rings.length) polygons.push(rings);
  }
  return {
    type: "Feature",
    id: prov.id,
    properties: {
      id: prov.id,
      code,
      name: prov.name,
      nameEn: prov.nameEn,
      type: prov.type,
      centerLon: prov.c?.[0] ?? 0,
      centerLat: prov.c?.[1] ?? 0,
      index,
    },
    geometry: { type: "MultiPolygon", coordinates: polygons },
  };
}

export function admin1ToGeoJSON(payload: Admin1Payload): ProvinceMapCollection {
  return {
    type: "FeatureCollection",
    features: (payload.provinces ?? []).map((p, i) => provinceFeature(p, payload.code, i)),
  };
}

export type ProvinceLabelCollection = {
  type: "FeatureCollection";
  features: {
    type: "Feature";
    id: string;
    properties: ProvinceMapProps;
    geometry: { type: "Point"; coordinates: [number, number] };
  }[];
};

/**
 * 行政区标签点集：每个省份只生成一个代表点，避免 MultiPolygon（含离岛）在 MapLibre
 * 符号层被逐面片重复排版造成“广东省 / 广东省 / 广东省”重叠。
 */
export function admin1LabelsToGeoJSON(payload: Admin1Payload): ProvinceLabelCollection {
  const features: ProvinceLabelCollection["features"] = [];
  (payload.provinces ?? []).forEach((p, i) => {
    const lon = p.c?.[0];
    const lat = p.c?.[1];
    if (typeof lon !== "number" || typeof lat !== "number" || !Number.isFinite(lon) || !Number.isFinite(lat)) return;
    let polygons = 0;
    for (const poly of p.polys ?? []) {
      if (poly.some((ring) => ring.length >= 8)) polygons += 1;
    }
    if (!polygons) return;
    features.push({
      type: "Feature",
      id: p.id,
      properties: {
        id: p.id,
        code: payload.code,
        name: p.name,
        nameEn: p.nameEn,
        type: p.type,
        centerLon: lon,
        centerLat: lat,
        index: i,
      },
      geometry: { type: "Point", coordinates: [lon, lat] },
    });
  });
  return { type: "FeatureCollection", features };
}

/** 仅返回仍然有效的面要素（空 geometry 的行政区会被跳过，避免 MapLibre 校验报错）。 */
export function sanitizeProvinceCollection(fc: ProvinceMapCollection): ProvinceMapCollection {
  return {
    type: "FeatureCollection",
    features: fc.features.filter((f) => f.geometry.coordinates.length > 0),
  };
}