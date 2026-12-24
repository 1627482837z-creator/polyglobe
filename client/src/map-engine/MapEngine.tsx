import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  Map as MlMap,
  NavigationControl,
  AttributionControl,
  ScaleControl,
  setWorkerUrl,
  type GeoJSONSource,
  type MapMouseEvent,
  type MapGeoJSONFeature,
  type StyleSpecification,
} from "maplibre-gl";
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import countriesGeoUrl from "../assets/geo/ne_10m_admin_0_countries.geojson?url";
import "maplibre-gl/dist/maplibre-gl.css";

// MapLibre v6 为纯 ESM Worker；Vite 预构建依赖时相对 import.meta.url 的 worker 路径会失效，
// 这里显式指向经 Vite 处理的 Worker 资源地址，开发与生产构建均可正常加载。
setWorkerUrl(maplibreWorkerUrl);
import "./map-engine.css";
import type { AiHotItem, Channel, NewsItem } from "../api";
import { allCountries, getCountry, shortCountryName, type Admin1Payload } from "../geo";
import {
  MAX_COUNTRY_FIT_ZOOM,
  computeFitView,
  boundsFromGeometry,
  countryBoundsFromFeature,
  fitPaddingFor,
  lodForZoom,
  wrapLon,
  LOD_LABEL,
  type FitPadding,
  type LonLatBounds,
  type MapLod,
} from "./geo";
import {
  admin1LabelsToGeoJSON,
  admin1ToGeoJSON,
  countriesFromPrepared,
  normalizeAdmin0,
  sanitizeProvinceCollection,
  type Admin0Collection,
  type CountryMapCollection,
  type ProvinceMapCollection,
  type ProvinceMapProps,
} from "./geojson";
import {
  MAP_LAYER_IDS,
  MAP_SOURCE_IDS,
  applyBasemapMode,
  applyTerrainMode,
  buildMapStyle,
  type BasemapMode,
} from "./style";
import {
  buildNewsMarkers,
  channelIdForCountry,
  filterGlobalMentions,
  filterHotEvents,
  filterItemsByProvince,
  findHotSourceItem,
} from "./news";
import { applySolarLighting, type MapSunLight } from "./lighting";
import type { MapEngineState } from "./state";

export type MapTarget = {
  code: string;
  name: string;
  nameEn?: string;
  lat: number;
  lon: number;
  channelId?: string | null;
};

export type MapEngineProps = {
  state: MapEngineState;
  requestId: number;
  revealed: boolean;
  target: MapTarget | null;
  channels: Channel[];
  globalChannel: Channel | null;
  hotItems: AiHotItem[];
  /** 地图样式、瓦片与目标国边界都准备好，可以开始交叉淡入 */
  onReveal: () => void;
  /** 离开地图（显式返回 / 缩放到全球） */
  onLeave: (opts?: { toGlobal?: boolean }) => void;
  /** 在 MAP_ACTIVE 内切换到另一个国家 */
  onSwitchCountry: (target: MapTarget) => void;
  onOpenArticle: (item: NewsItem, channelId: string) => void;
  onOpenHotSource: (ev: AiHotItem) => void;
};

const IDLE_WAIT_MS = 1500;
const MIN_PRELOAD_MS = 260;
const SWITCH_FIT_MS = 900;
const TILE_ERR_UI_THRESHOLD = 3;
const MAP_MAX_ZOOM = 19.5;
const MAP_MIN_ZOOM = 0;

let countriesCache: CountryMapCollection | null = null;
let countriesSource: "ne10" | "prepared" | null = null;
let countriesInflight: Promise<CountryMapCollection> | null = null;

function loadCountriesGeoJSON(): Promise<CountryMapCollection> {
  if (countriesCache) return Promise.resolve(countriesCache);
  if (countriesInflight) return countriesInflight;
  countriesInflight = fetch(countriesGeoUrl)
    .then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const raw = (await res.json()) as Admin0Collection;
      const fc = normalizeAdmin0(raw);
      if (!fc.features.length) throw new Error("empty admin0");
      countriesCache = fc;
      countriesSource = "ne10";
      return fc;
    })
    .catch(() => {
      const fallback = countriesFromPrepared(allCountries());
      countriesCache = fallback;
      countriesSource = "prepared";
      return fallback;
    })
    .finally(() => {
      countriesInflight = null;
    });
  return countriesInflight;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 在真实投影（Globe 或 Mercator）下迭代求解国家适配视角：
 * 1) 用纯 Mercator 公式给出初值；2) 用 map.project 测量包围盒在屏幕上的实际范围；
 * 3) 按可用区域（扣除新闻面板 padding）修正中心与缩放，重复至收敛。
 * 这样在 Globe 投影的低缩放（俄罗斯/美国等大范围国家）下也不会出现边界偏移或被面板遮挡。
 */
function fitCountryOnProjection(
  map: MlMap,
  bounds: LonLatBounds,
  size: { width: number; height: number },
  padding: FitPadding,
  maxZoom: number,
): { center: [number, number]; zoom: number } {
  const initial = computeFitView(bounds, size, padding, { maxZoom });
  const eastUnwrapped = bounds.crossesAntimeridian && bounds.east < bounds.west ? bounds.east + 360 : bounds.east;
  const west = bounds.west;
  const east = Math.max(eastUnwrapped, west + 0.02);
  const points: [number, number][] = [];
  const lonSteps = 8;
  const latSteps = 3;
  for (let i = 0; i <= lonSteps; i++) {
    const raw = west + ((east - west) * i) / lonSteps;
    const lon = wrapLon(raw);
    for (let j = 0; j <= latSteps; j++) {
      const lat = bounds.south + ((bounds.north - bounds.south) * j) / latSteps;
      points.push([lon, lat]);
    }
  }
  const left = padding.left;
  const right = size.width - padding.right;
  const top = padding.top;
  const bottom = size.height - padding.bottom;
  const desiredW = Math.max(40, right - left);
  const desiredH = Math.max(40, bottom - top);
  const desiredCx = (left + right) / 2;
  const desiredCy = (top + bottom) / 2;

  let center: [number, number] = initial.center;
  let zoom = initial.zoom;
  map.stop();
  map.jumpTo({ center, zoom, bearing: 0, pitch: 0 });

  const measure = () => {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const ll of points) {
      const p = map.project(ll);
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    return { minX, maxX, minY, maxY };
  };

  for (let iter = 0; iter < 7; iter++) {
    const m = measure();
    if (!Number.isFinite(m.minX)) break;
    const w = Math.max(1, m.maxX - m.minX);
    const h = Math.max(1, m.maxY - m.minY);
    const scale = Math.min(desiredW / w, desiredH / h);
    const zNext = Math.max(MAP_MIN_ZOOM, Math.min(maxZoom, zoom + Math.log2(scale)));
    const dx = (m.minX + m.maxX) / 2 - desiredCx;
    const dy = (m.minY + m.maxY) / 2 - desiredCy;
    let nextCenter: [number, number] = center;
    try {
      const c = map.unproject([size.width / 2 + dx, size.height / 2 + dy]);
      nextCenter = [c.lng, c.lat];
    } catch {
      /* ignore */
    }
    const changed = Math.abs(zNext - zoom) < 0.001 && Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5;
    zoom = zNext;
    center = nextCenter;
    map.jumpTo({ center, zoom, bearing: 0, pitch: 0 });
    if (changed) break;
  }

  // 最终安全校验：若因 Globe 边缘非线性仍有轻微溢出，再收缩一次缩放
  const fin = measure();
  if (Number.isFinite(fin.minX)) {
    const w = Math.max(1, fin.maxX - fin.minX);
    const h = Math.max(1, fin.maxY - fin.minY);
    const scale = Math.min(desiredW / w, desiredH / h);
    if (scale < 0.995) {
      zoom = Math.max(MAP_MIN_ZOOM, zoom + Math.log2(scale * 0.998));
      map.jumpTo({ center, zoom, bearing: 0, pitch: 0 });
    }
  }
  const c = map.getCenter();
  return { center: [c.lng, c.lat], zoom: map.getZoom() };
}

function currentProjectionName(map: MlMap): string {
  try {
    const p = (map as unknown as { getProjection?: () => { type?: string } }).getProjection?.();
    if (p?.type) return p.type;
    return String((map as unknown as { transform?: { projection?: { name?: string } } }).transform?.projection?.name ?? "");
  } catch {
    return "";
  }
}

/**
 * 投影策略：默认使用 Globe；当目标国家在预算视角下需要很低缩放（大范围国家，zoom < 2.7）时
 * 切到 Mercator，保证俄罗斯/美国等跨日期变更线大国的 fitBounds 精确且不被球面边缘扭曲。
 */
function setProjectionMode(map: MlMap, mercator: boolean): void {
  const want = mercator ? "mercator" : "globe";
  if (currentProjectionName(map) === want) return;
  try {
    map.setProjection({ type: want });
  } catch {
    /* ignore */
  }
}

function waitForMapIdle(map: MlMap, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      map.off("idle", finish);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    try {
      if (map.loaded() && map.areTilesLoaded()) {
        setTimeout(finish, 120);
        return;
      }
    } catch {
      /* 继续等 idle 或超时 */
    }
    map.once("idle", finish);
  });
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return "时间未知";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "时间未知";
  const now = Date.now();
  const diff = now - d.getTime();
  if (diff >= 0 && diff < 3600_000) return `${Math.max(1, Math.round(diff / 60_000))} 分钟前`;
  if (diff >= 0 && diff < 86_400_000) return `${Math.round(diff / 3_600_000)} 小时前`;
  return d.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
}

function provinceFromFeature(feature: MapGeoJSONFeature): ProvinceMapProps | null {
  const p = feature.properties ?? {};
  const id = p.id != null ? String(p.id) : "";
  if (!id) return null;
  return {
    id,
    code: String(p.code ?? ""),
    name: String(p.name ?? ""),
    nameEn: String(p.nameEn ?? ""),
    type: String(p.type ?? ""),
    centerLon: Number(p.centerLon) || 0,
    centerLat: Number(p.centerLat) || 0,
    index: Number(p.index) || 0,
  };
}

type ProvinceFeatureRecord = ProvinceMapCollection["features"][number];

type MapDebugSnapshot = {
  state: MapEngineState;
  requestId: number;
  target: MapTarget | null;
  mapCreated: boolean;
  mapCreateCount: number;
  mapLoaded: boolean;
  revealed: boolean;
  zoom: number;
  center: [number, number] | null;
  projection: string;
  lod: MapLod;
  basemap: BasemapMode;
  terrain: boolean;
  admin1Loading: boolean;
  admin1Count: number;
  admin1Error: boolean;
  selectedProvince: ProvinceMapProps | null;
  panelCollapsed: boolean;
  tileCount: number;
  tileErrors: number;
  satelliteErrors: number;
  satelliteFailed: boolean;
  errors: { message: string; sourceId?: string; at: number }[];
  fps: number;
  memoryMB: number | null;
  loadMs: number | null;
  fitMs: number | null;
  countriesSource: string | null;
  container: { width: number; height: number };
  bounds: LonLatBounds | null;
  padding: FitPadding | null;
  online: boolean;
  mapBounds: { west: number; south: number; east: number; north: number } | null;
  pitch: number;
  bearing: number;
  sunLight: MapSunLight | null;
};

export default function MapEngine(props: MapEngineProps) {
  const {
    state,
    requestId,
    target,
    channels,
    globalChannel,
    hotItems,
    onReveal,
    onLeave,
    onSwitchCountry,
    onOpenArticle,
    onOpenHotSource,
  } = props;

  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MlMap | null>(null);
  const mapLoadedRef = useRef(false);
  const [mapLoadedTick, setMapLoadedTick] = useState(0);

  const [basemap, setBasemap] = useState<BasemapMode>("satellite");
  const [terrainOn, setTerrainOn] = useState(false);
  const [admin1Count, setAdmin1Count] = useState(0);
  const [admin1Loading, setAdmin1Loading] = useState(false);
  const [admin1Error, setAdmin1Error] = useState(false);
  const [selectedProvince, setSelectedProvince] = useState<ProvinceMapProps | null>(null);
  const [panelTab, setPanelTab] = useState<"country" | "global" | "hot">("country");
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine));
  const [satelliteFailed, setSatelliteFailed] = useState(false);
  const [errorTick, setErrorTick] = useState(0);
  const [, setHudTick] = useState(0);
  const [zoom, setZoom] = useState(2);
  const [projection, setProjection] = useState("globe");
  const [tilted, setTilted] = useState(false);
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });

  const propsRef = useRef(props);
  propsRef.current = props;
  const stateRef = useRef(state);
  stateRef.current = state;
  const requestIdRef = useRef(requestId);
  requestIdRef.current = requestId;
  const targetRef = useRef(target);
  targetRef.current = target;
  const basemapRef = useRef(basemap);
  basemapRef.current = basemap;
  const terrainRef = useRef(terrainOn);
  terrainRef.current = terrainOn;
  const panelCollapsedRef = useRef(panelCollapsed);
  panelCollapsedRef.current = panelCollapsed;
  const selectedProvinceRef = useRef(selectedProvince);
  selectedProvinceRef.current = selectedProvince;
  const onlineRef = useRef(online);
  onlineRef.current = online;
  const satelliteFailedRef = useRef(satelliteFailed);
  satelliteFailedRef.current = satelliteFailed;
  const admin1CountRef = useRef(admin1Count);
  admin1CountRef.current = admin1Count;
  const admin1LoadingRef = useRef(admin1Loading);
  admin1LoadingRef.current = admin1Loading;
  const admin1ErrorRef = useRef(admin1Error);
  admin1ErrorRef.current = admin1Error;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const projectionRef = useRef(projection);
  projectionRef.current = projection;
  const sizeRef = useRef(containerSize);
  sizeRef.current = containerSize;

  const countriesDataRef = useRef<CountryMapCollection | null>(null);
  const countriesSetRef = useRef(false);
  const boundsRef = useRef<LonLatBounds | null>(null);
  const paddingRef = useRef<FitPadding | null>(null);
  const admin1ByIdRef = useRef(new Map<string, ProvinceFeatureRecord>());
  const fittedRequestRef = useRef(-1);
  const revealedRequestRef = useRef(-1);
  const prevTargetCodeRef = useRef<string | null>(null);
  const runSeqRef = useRef(0);
  const mapCreateCountRef = useRef(0);
  const tilesRef = useRef(new Set<string>());
  const tileErrorCountRef = useRef(0);
  const satelliteErrorCountRef = useRef(0);
  const tiltedRef = useRef(false);
  const sunLightRef = useRef<MapSunLight | null>(null);
  const terrainTiltRef = useRef(false);
  const errorsLogRef = useRef<{ message: string; sourceId?: string; at: number }[]>([]);
  const loadStartRef = useRef(0);
  const loadMsRef = useRef<number | null>(null);
  const fitMsRef = useRef<number | null>(null);
  const fpsRef = useRef(0);
  const lastHoverQueryRef = useRef(0);
  const errUiTimerRef = useRef<number | null>(null);
  const clickHandlerRef = useRef<((e: MapMouseEvent) => void) | null>(null);
  const selectProvinceRef = useRef<(prov: ProvinceMapProps | null, opts?: { fit?: boolean; silent?: boolean }) => void>(() => {});

  const activeProvince = selectedProvince && selectedProvince.code === target?.code ? selectedProvince : null;

  // —— 地图初始化：只创建一次，后续进出/切换国家全部复用 ——
  const hasTarget = target !== null;
  useEffect(() => {
    if (!hasTarget || mapRef.current || !containerRef.current) return;
    const container = containerRef.current;
    const startTarget = targetRef.current;
    const style = buildMapStyle(basemapRef.current) as StyleSpecification;
    loadStartRef.current = performance.now();
    const map = new MlMap({
      container,
      style,
      center: startTarget ? [startTarget.lon, startTarget.lat] : [0, 20],
      zoom: 3.1,
      minZoom: MAP_MIN_ZOOM,
      maxZoom: MAP_MAX_ZOOM,
      maxPitch: 68,
      dragRotate: true,
      pitchWithRotate: true,
      touchPitch: true,
      renderWorldCopies: true,
      attributionControl: false,
      fadeDuration: 120,
      validateStyle: false,
    });
    mapRef.current = map;
    mapCreateCountRef.current += 1;

    try {
      map.addControl(new NavigationControl({ visualizePitch: true, showCompass: true, showZoom: true }), "bottom-right");
      map.addControl(new AttributionControl({ compact: true }), "bottom-right");
      map.addControl(new ScaleControl({ maxWidth: 96, unit: "metric" }), "bottom-right");
      // 移动端默认收起 Attribution 展开面板，仅保留 ⓘ 按钮，避免遮挡地图；桌面端保持完整署名可见
      const collapseMobileAttribution = () => {
        try {
          if ((containerRef.current?.clientWidth ?? 999) > 720) return;
          container.querySelectorAll(".maplibregl-ctrl-attrib.maplibregl-compact-show").forEach((el) => {
            el.classList.remove("maplibregl-compact-show");
            el.removeAttribute("open");
          });
        } catch {
          /* ignore */
        }
      };
      requestAnimationFrame(collapseMobileAttribution);
      map.once("idle", collapseMobileAttribution);
    } catch {
      /* 控件失败不影响地图主流程 */
    }

    const syncProjection = () => {
      try {
        const name = currentProjectionName(map) || "globe";
        const next = name === "globe" ? "Globe 球面" : "Mercator 平面";
        if (next !== projectionRef.current) {
          projectionRef.current = next;
          setProjection(next);
        }
      } catch {
        /* ignore */
      }
    };
    const projectionEventTarget = map as unknown as { on: (type: string, cb: () => void) => void };
    projectionEventTarget.on("projectiontransition", syncProjection);

    let styleReady = false;
    const updateSolarLight = () => {
      try {
        const center = map.getCenter();
        const next = applySolarLighting(map, center.lng, center.lat);
        sunLightRef.current = next;
      } catch {
        /* 光照失败不影响地图主流程 */
      }
    };
    const handleStyleReady = () => {
      if (styleReady) return;
      styleReady = true;
      mapLoadedRef.current = true;
      try {
        applyBasemapMode(map, basemapRef.current);
        applyTerrainMode(map, terrainRef.current);
        updateSolarLight();
        syncProjection();
      } catch {
        /* 样式图层尚未完全就绪时由 load 事件补一次；MapLibre 样式已校验 */
      }
      setMapLoadedTick((v) => v + 1);
    };
    map.on("style.load", handleStyleReady);
    map.on("load", handleStyleReady);

    map.on("pitch", () => {
      const next = map.getPitch() > 8;
      if (next !== tiltedRef.current) {
        tiltedRef.current = next;
        setTilted(next);
      }
    });

    map.on("zoom", () => {
      const z = map.getZoom();
      zoomRef.current = z;
      setZoom(z);
      syncProjection();
    });
    map.on("moveend", () => {
      zoomRef.current = map.getZoom();
      setZoom(map.getZoom());
      const nextTilt = map.getPitch() > 8;
      if (nextTilt !== tiltedRef.current) {
        tiltedRef.current = nextTilt;
        setTilted(nextTilt);
      }
      updateSolarLight();
      syncProjection();
    });
    try {
      map.on("projectiontransition", () => syncProjection());
    } catch {
      /* 个别 MapLibre 构建没有该事件时忽略 */
    }

    map.on("data", (e: unknown) => {
      const ev = e as unknown as {
        tile?: { tileID?: { canonical?: { z?: number; x?: number; y?: number }; key?: string } };
        sourceId?: string;
      };
      if (ev.tile) {
        const c = ev.tile.tileID?.canonical;
        const key = c
          ? `${ev.sourceId ?? ""}:${c.z}/${c.x}/${c.y}`
          : `${ev.sourceId ?? ""}:${ev.tile.tileID?.key ?? Math.random()}`;
        if (!tilesRef.current.has(key)) {
          tilesRef.current.add(key);
          if (tilesRef.current.size < 5000) {
            /* 高频事件只记集合，不触发 React 重渲染 */
          } else {
            tilesRef.current.delete(key);
          }
        }
      }
    });

    map.on("error", (e: unknown) => {
      const err = e as unknown as { error?: { message?: string }; sourceId?: string; message?: string };
      const message = String(err.error?.message ?? err.message ?? "地图瓦片加载失败").slice(0, 240);
      const sourceId = err.sourceId;
      tileErrorCountRef.current += 1;
      errorsLogRef.current.push({ message, sourceId, at: Date.now() });
      if (errorsLogRef.current.length > 30) errorsLogRef.current.shift();
      const isSatellite = sourceId === MAP_SOURCE_IDS.satellite || /arcgisonline|World_Imagery|Esri/i.test(message);
      if (isSatellite) {
        satelliteErrorCountRef.current += 1;
        if (
          satelliteErrorCountRef.current >= TILE_ERR_UI_THRESHOLD &&
          basemapRef.current === "satellite" &&
          !satelliteFailedRef.current
        ) {
          satelliteFailedRef.current = true;
          setSatelliteFailed(true);
          // 真正切换到 OpenFreeMap Natural Earth II 晕渲回退底图，避免继续显示空白卫星层
          try {
            map.setLayoutProperty(MAP_LAYER_IDS.satellite, "visibility", "none");
          } catch {
            /* ignore */
          }
        }
      }
      if (errUiTimerRef.current === null) {
        errUiTimerRef.current = window.setTimeout(() => {
          errUiTimerRef.current = null;
          setErrorTick((v) => v + 1);
        }, 180);
      }
    });

    map.on("click", (e: unknown) => {
      clickHandlerRef.current?.(e as MapMouseEvent);
    });

    map.on("mousemove", (e: unknown) => {
      const ev = e as MapMouseEvent;
      if (stateRef.current !== "MAP_ACTIVE") return;
      const now = performance.now();
      if (now - lastHoverQueryRef.current < 90) return;
      lastHoverQueryRef.current = now;
      try {
        const layers = [MAP_LAYER_IDS.markers, MAP_LAYER_IDS.admin1Hit, MAP_LAYER_IDS.countriesHit].filter(
          (id) => !!map.getLayer(id),
        );
        if (!layers.length) return;
        const feats = map.queryRenderedFeatures(ev.point, { layers });
        map.getCanvas().style.cursor = feats.length ? "pointer" : "";
      } catch {
        /* ignore */
      }
    });

    const applySize = () => {
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (!w || !h) return;
      if (w !== sizeRef.current.width || h !== sizeRef.current.height) {
        sizeRef.current = { width: w, height: h };
        setContainerSize({ width: w, height: h });
      }
    };
    applySize();
    const ro = new ResizeObserver(() => {
      applySize();
      try {
        map.resize();
      } catch {
        /* ignore */
      }
    });
    ro.observe(container);

    const onOnline = () => {
      onlineRef.current = true;
      setOnline(true);
      setHudTick((v) => v + 1);
    };
    const onOffline = () => {
      onlineRef.current = false;
      setOnline(false);
      setHudTick((v) => v + 1);
    };
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);

    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      ro.disconnect();
      if (errUiTimerRef.current !== null) {
        window.clearTimeout(errUiTimerRef.current);
        errUiTimerRef.current = null;
      }
      map.remove();
      mapRef.current = null;
      mapLoadedRef.current = false;
      countriesSetRef.current = false;
      tilesRef.current.clear();
    };
    // 仅在首次获得目标时创建；之后 MapLibre 实例一直复用
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasTarget]);

  const currentPadding = useCallback((opts?: { panelOpen?: boolean; provinceOnly?: boolean }): FitPadding => {
    const rect = containerRef.current?.getBoundingClientRect();
    const w = rect?.width || sizeRef.current.width || window.innerWidth;
    const h = rect?.height || sizeRef.current.height || window.innerHeight;
    return fitPaddingFor(
      { width: w, height: h },
      { panelOpen: opts?.panelOpen ?? !panelCollapsedRef.current, mobile: w < 720 },
    );
  }, []);

  const fitProvinceBounds = useCallback(
    (prov: ProvinceMapProps, duration: number) => {
      const map = mapRef.current;
      if (!map) return;
      const rec = admin1ByIdRef.current.get(prov.id);
      if (!rec) return;
      const bounds = boundsFromGeometry(rec.geometry);
      const rect = containerRef.current?.getBoundingClientRect();
      const sz = {
        width: rect?.width || sizeRef.current.width || 1000,
        height: rect?.height || sizeRef.current.height || 700,
      };
      const padding = currentPadding();
      const view = computeFitView(bounds, sz, { ...padding, top: padding.top + 12 }, { maxZoom: 9.8 });
      const targetZoom = Math.max(5.1, view.zoom);
      map.stop();
      if (duration > 0) {
        map.easeTo({ center: view.center, zoom: targetZoom, bearing: 0, pitch: 0, duration, essential: true });
      } else {
        map.jumpTo({ center: view.center, zoom: targetZoom, bearing: 0, pitch: 0 });
      }
    },
    [currentPadding],
  );

  const selectProvinceInternal = useCallback(
    (prov: ProvinceMapProps | null, opts?: { fit?: boolean }) => {
      selectedProvinceRef.current = prov;
      setSelectedProvince(prov);
      if (prov) setPanelTab("country");
      const map = mapRef.current;
      if (map && mapLoadedRef.current) {
        try {
          map.setFilter(MAP_LAYER_IDS.admin1Selected, ["==", ["get", "id"], prov?.id ?? "__none__"]);
        } catch {
          /* ignore */
        }
      }
      if (prov && opts?.fit !== false) fitProvinceBounds(prov, 720);
    },
    [fitProvinceBounds],
  );
  selectProvinceRef.current = selectProvinceInternal;

  const refitCurrent = useCallback(
    (duration: number) => {
      const map = mapRef.current;
      const tgt = targetRef.current;
      if (!map || !tgt) return;
      const prov = selectedProvinceRef.current;
      if (prov && prov.code === tgt.code) {
        fitProvinceBounds(prov, duration);
        return;
      }
      const bounds = boundsRef.current;
      if (!bounds) return;
      const rect = containerRef.current?.getBoundingClientRect();
      const sz = {
        width: rect?.width || sizeRef.current.width || 1000,
        height: rect?.height || sizeRef.current.height || 700,
      };
      const padding = currentPadding();
      const view = computeFitView(bounds, sz, padding, { maxZoom: MAX_COUNTRY_FIT_ZOOM });
      map.stop();
      if (duration > 0) {
        map.easeTo({ center: view.center, zoom: view.zoom, bearing: 0, pitch: 0, duration, essential: true });
      } else {
        map.jumpTo({ center: view.center, zoom: view.zoom, bearing: 0, pitch: 0 });
      }
    },
    [currentPadding, fitProvinceBounds],
  );

  // —— 进入 / 切换国家：抓取 1:10m 国界、计算 fitBounds、预加载瓦片后通知 App 淡入 ——
  useEffect(() => {
    if (!target || state === "GLOBAL") return;
    if (state !== "TRANSITION_TO_MAP" && state !== "MAP_ACTIVE") return;
    if (!mapLoadedTick) return;
    const map = mapRef.current;
    if (!map) return;
    const entering = state === "TRANSITION_TO_MAP";
    if (!entering && fittedRequestRef.current === requestId) return;

    let cancelled = false;
    const run = ++runSeqRef.current;
    const code = target.code;
    const reqId = requestId;

    const apply = async () => {
      const transitionStart = performance.now();
      if (entering) loadStartRef.current = transitionStart;
      const countries = await loadCountriesGeoJSON();
      if (cancelled || run !== runSeqRef.current || !mapRef.current) return;
      countriesDataRef.current = countries;
      if (!countriesSetRef.current) {
        try {
          (map.getSource(MAP_SOURCE_IDS.countries) as GeoJSONSource | undefined)?.setData(countries as never);
          countriesSetRef.current = true;
        } catch {
          /* ignore */
        }
      }

      const feat = countries.features.find((f) => f.properties.code === code);
      const prepared = getCountry(code);
      const bounds = feat
        ? boundsFromGeometry(feat.geometry, prepared ? countryBoundsFromFeature(prepared) : undefined)
        : prepared
          ? countryBoundsFromFeature(prepared)
          : {
              west: target.lon - 2, east: target.lon + 2, south: target.lat - 2, north: target.lat + 2,
              crossesAntimeridian: false, lonSpan: 4, center: [target.lon, target.lat] as [number, number],
            };
      boundsRef.current = bounds;

      try {
        map.setFilter(MAP_LAYER_IDS.countryHighlightFill, ["==", ["get", "code"], code]);
        map.setFilter(MAP_LAYER_IDS.countryHighlightGlow, ["==", ["get", "code"], code]);
        map.setFilter(MAP_LAYER_IDS.countryHighlightLine, ["==", ["get", "code"], code]);
      } catch {
        /* ignore */
      }

      if (prevTargetCodeRef.current !== code) {
        prevTargetCodeRef.current = code;
        selectedProvinceRef.current = null;
        setSelectedProvince(null);
        setPanelTab("country");
        try {
          map.setFilter(MAP_LAYER_IDS.admin1Selected, ["==", ["get", "id"], "__none__"]);
        } catch {
          /* ignore */
        }
      }

      const rect = containerRef.current?.getBoundingClientRect();
      const sz = {
        width: rect?.width || sizeRef.current.width || window.innerWidth || 1000,
        height: rect?.height || sizeRef.current.height || window.innerHeight || 700,
      };
      const mobile = sz.width < 720;
      const padding = fitPaddingFor(sz, { panelOpen: !panelCollapsedRef.current, mobile });
      paddingRef.current = padding;
      // 纯 Mercator 初值（用于切换前/降级）；实际 Country fit 在真实投影下迭代校准
      const initialView = computeFitView(bounds, sz, padding, { maxZoom: MAX_COUNTRY_FIT_ZOOM });
      // 低缩放大范围国家使用 Mercator 精确适配；其余国家保持 Globe 投影
      const useMercator = initialView.zoom < 2.7;

      const t0 = performance.now();
      map.stop();
      if (entering) {
        setProjectionMode(map, useMercator);
        let view: { center: [number, number]; zoom: number } = initialView;
        if (!useMercator) {
          try {
            view = fitCountryOnProjection(map, bounds, sz, padding, MAX_COUNTRY_FIT_ZOOM);
          } catch {
            /* fallback to Mercator fit */
          }
        }
        map.jumpTo({ center: view.center, zoom: view.zoom, bearing: 0, pitch: 0 });
        zoomRef.current = view.zoom;
        setZoom(view.zoom);
        fittedRequestRef.current = reqId;
        const preloadStart = performance.now();
        await waitForMapIdle(map, IDLE_WAIT_MS);
        const remain = MIN_PRELOAD_MS - (performance.now() - preloadStart);
        if (remain > 0) await sleep(remain);
        if (cancelled || run !== runSeqRef.current || stateRef.current !== "TRANSITION_TO_MAP") return;
        if (requestIdRef.current !== reqId) return;
        loadMsRef.current = Math.round(performance.now() - transitionStart);
        fitMsRef.current = Math.round(performance.now() - t0);
        if (revealedRequestRef.current !== reqId) {
          revealedRequestRef.current = reqId;
          propsRef.current.onReveal();
        }
      } else {
        let view: { center: [number, number]; zoom: number } = initialView;
        // 平滑切换国家前，先记录旧相机；在真实投影下求目标视角后恢复旧相机再 easeTo
        const oldCam = {
          center: [map.getCenter().lng, map.getCenter().lat] as [number, number],
          zoom: map.getZoom(),
          bearing: map.getBearing(),
          pitch: map.getPitch(),
        };
        setProjectionMode(map, useMercator);
        if (!useMercator) {
          try {
            view = fitCountryOnProjection(map, bounds, sz, padding, MAX_COUNTRY_FIT_ZOOM);
            map.stop();
            map.jumpTo(oldCam);
          } catch {
            view = initialView;
            setProjectionMode(map, false);
            map.stop();
            map.jumpTo(oldCam);
          }
        } else {
          view = initialView;
          map.stop();
          map.jumpTo(oldCam);
        }
        const reduceMotion = typeof window !== "undefined" &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        if (reduceMotion) {
          map.jumpTo({ center: view.center, zoom: view.zoom, bearing: 0, pitch: 0 });
        } else {
          // Apple-Keynote 式连续镜头：先用 van Wijk 飞行弧完成「拉远 → 滑行 → 推近」，
          // 避免跨洲长距离切换时平面式平移 + 缩放同时硬切造成的眩晕和跳变。
          map.flyTo({
            center: view.center,
            zoom: view.zoom,
            bearing: 0,
            pitch: 0,
            curve: 1.34,
            speed: 1.55,
            essential: true,
          });
        }
        fittedRequestRef.current = reqId;
        zoomRef.current = view.zoom;
        setZoom(view.zoom);
        fitMsRef.current = SWITCH_FIT_MS;
      }
    };
    void apply();
    return () => {
      cancelled = true;
    };
  }, [state, requestId, target, mapLoadedTick]);

  // —— 一级行政区数据加载（按目标国家缓存由服务端 CDN/HTTP 缓存负责）——
  useEffect(() => {
    if (!target || !mapLoadedTick) return;
    const map = mapRef.current;
    if (!map) return;
    const code = target.code;
    let cancelled = false;
    setAdmin1Count(0);
    setAdmin1Loading(true);
    setAdmin1Error(false);
    admin1ByIdRef.current = new Map();
    const empty: ProvinceMapCollection = { type: "FeatureCollection", features: [] };
    const source = map.getSource(MAP_SOURCE_IDS.admin1) as GeoJSONSource | undefined;
    const labelSource = map.getSource(MAP_SOURCE_IDS.admin1Labels) as GeoJSONSource | undefined;
    try {
      source?.setData(empty as never);
      labelSource?.setData(empty as never);
    } catch {
      /* ignore */
    }

    fetch(`/api/geo/admin1/${encodeURIComponent(code)}`)
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as Admin1Payload;
      })
      .then((payload) => {
        if (cancelled || !mapRef.current) return;
        if (!payload || !Array.isArray(payload.provinces)) {
          setAdmin1Count(0);
          setAdmin1Error(true);
          setAdmin1Loading(false);
          return;
        }
        const fc = sanitizeProvinceCollection(admin1ToGeoJSON(payload));
        const byId = new Map<string, ProvinceFeatureRecord>();
        for (const f of fc.features) byId.set(f.properties.id, f);
        admin1ByIdRef.current = byId;
        try {
          (mapRef.current.getSource(MAP_SOURCE_IDS.admin1) as GeoJSONSource | undefined)?.setData(fc as never);
          // 每个省仅一个标签点，避免 MultiPolygon 离岛逐面重复标注
          (mapRef.current.getSource(MAP_SOURCE_IDS.admin1Labels) as GeoJSONSource | undefined)?.setData(
            admin1LabelsToGeoJSON(payload) as never,
          );
          mapRef.current.setFilter(MAP_LAYER_IDS.admin1Selected, ["==", ["get", "id"], "__none__"]);
        } catch {
          /* ignore */
        }
        setAdmin1Count(fc.features.length);
        setAdmin1Loading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setAdmin1Count(0);
        setAdmin1Error(true);
        setAdmin1Loading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [target, mapLoadedTick]);

  // —— 新闻标记数据源同步 ——
  useEffect(() => {
    if (!mapLoadedTick) return;
    const map = mapRef.current;
    if (!map) return;
    try {
      (map.getSource(MAP_SOURCE_IDS.markers) as GeoJSONSource | undefined)?.setData(
        buildNewsMarkers(channels) as never,
      );
    } catch {
      /* ignore */
    }
  }, [channels, mapLoadedTick]);

  // —— 点击地图：新闻标记 > 一级行政区 > 邻国切换 ——
  clickHandlerRef.current = (e: MapMouseEvent) => {
    const map = mapRef.current;
    if (!map || stateRef.current !== "MAP_ACTIVE") return;
    let feats: MapGeoJSONFeature[] = [];
    try {
      const layers = [MAP_LAYER_IDS.markers, MAP_LAYER_IDS.admin1Hit, MAP_LAYER_IDS.countriesHit].filter(
        (id) => !!map.getLayer(id),
      );
      if (!layers.length) return;
      feats = map.queryRenderedFeatures(e.point, { layers });
    } catch {
      return;
    }
    if (!feats.length) return;

    const marker = feats.find((f) => f.layer.id === MAP_LAYER_IDS.markers);
    if (marker) {
      const code = String(marker.properties?.code ?? "");
      const c = code ? getCountry(code) : null;
      if (c && code !== targetRef.current?.code) {
        propsRef.current.onSwitchCountry({
          code: c.id,
          name: shortCountryName(c),
          nameEn: c.nameEn,
          lat: c.label[1],
          lon: c.label[0],
          channelId: channelIdForCountry(c.id),
        });
      }
      return;
    }

    const admin = feats.find((f) => f.layer.id === MAP_LAYER_IDS.admin1Hit);
    if (admin) {
      const prov = provinceFromFeature(admin);
      if (prov) {
        selectProvinceRef.current(prov, { fit: true });
        return;
      }
    }

    const countryHit = feats.find((f) => f.layer.id === MAP_LAYER_IDS.countriesHit);
    if (countryHit) {
      const code = String(countryHit.properties?.code ?? "");
      if (code && code !== targetRef.current?.code) {
        const c = getCountry(code);
        const props = countryHit.properties ?? {};
        propsRef.current.onSwitchCountry({
          code,
          name: String(props.name ?? c?.name ?? code),
          nameEn: String(props.nameEn ?? c?.nameEn ?? ""),
          lat: c?.label[1] ?? 0,
          lon: c?.label[0] ?? 0,
          channelId: channelIdForCountry(code),
        });
      } else if (code) {
        selectProvinceRef.current(null);
      }
    }
  };

  // —— 3D 地形 / 卫星底图切换 ——
  const changeBasemap = (mode: BasemapMode) => {
    if (mode === basemapRef.current) return;
    basemapRef.current = mode;
    setBasemap(mode);
    const map = mapRef.current;
    if (map && mapLoadedRef.current) applyBasemapMode(map, mode);
    if (mode === "satellite" && satelliteFailedRef.current) retrySatelliteInternal();
  };

  const retrySatelliteInternal = () => {
    const map = mapRef.current;
    satelliteErrorCountRef.current = 0;
    satelliteFailedRef.current = false;
    setSatelliteFailed(false);
    if (!map) return;
    try {
      map.setLayoutProperty(MAP_LAYER_IDS.satellite, "visibility", "none");
      requestAnimationFrame(() => {
        try {
          map.setLayoutProperty(MAP_LAYER_IDS.satellite, "visibility", "visible");
          map.triggerRepaint();
        } catch {
          /* ignore */
        }
      });
    } catch {
      /* ignore */
    }
  };

  const toggleTerrain = () => {
    const next = !terrainRef.current;
    terrainRef.current = next;
    setTerrainOn(next);
    const map = mapRef.current;
    if (map && mapLoadedRef.current) {
      applyTerrainMode(map, next);
      // 开启 DEM 地形时自动倾斜镜头，让真实高程起伏可见；关闭时回正（不影响用户手动 3D 视角之外的状态）。
      if (next) {
        if (map.getZoom() >= 3.0 && map.getPitch() < 10) {
          terrainTiltRef.current = true;
          map.easeTo({ pitch: 45, bearing: map.getBearing(), duration: 950, essential: true });
        }
      } else if (terrainTiltRef.current) {
        terrainTiltRef.current = false;
        if (map.getPitch() > 8) {
          map.easeTo({ pitch: 0, bearing: 0, duration: 850, essential: true });
        }
      }
    }
  };

  /** 3D 城市视角：真实建筑高度（render_height）在倾斜镜头下以 fill-extrusion 立体呈现。 */
  const toggle3DView = () => {
    const map = mapRef.current;
    if (!map) return;
    if (map.getPitch() > 8) {
      terrainTiltRef.current = false;
      map.easeTo({ pitch: 0, bearing: 0, duration: 900, essential: true });
      return;
    }
    const targetZoom = Math.max(map.getZoom(), 13.2);
    terrainTiltRef.current = false;
    map.easeTo({
      center: map.getCenter(),
      zoom: targetZoom,
      pitch: 50,
      bearing: -18,
      duration: 1300,
      essential: true,
    });
  };

  const togglePanel = () => {
    const next = !panelCollapsedRef.current;
    panelCollapsedRef.current = next;
    setPanelCollapsed(next);
    requestAnimationFrame(() => {
      window.setTimeout(() => refitCurrent(460), 30);
    });
  };

  // —— 调试与验收接口（只读快照，不参与业务逻辑）——
  useEffect(() => {
    const debug = {
      getMap: () => mapRef.current,
      getSnapshot: (): MapDebugSnapshot => {
        const map = mapRef.current;
        const z = map ? map.getZoom() : zoomRef.current;
        let mapBounds: MapDebugSnapshot["mapBounds"] = null;
        try {
          if (map) {
            const b = map.getBounds();
            mapBounds = { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() };
          }
        } catch {
          /* ignore */
        }
        let memoryMB: number | null = null;
        try {
          const perf = performance as unknown as { memory?: { usedJSHeapSize?: number } };
          if (perf.memory?.usedJSHeapSize) memoryMB = Math.round((perf.memory.usedJSHeapSize / 1048576) * 10) / 10;
        } catch {
          /* ignore */
        }
        return {
          state: stateRef.current,
          requestId: requestIdRef.current,
          target: targetRef.current,
          mapCreated: !!map,
          mapCreateCount: mapCreateCountRef.current,
          mapLoaded: mapLoadedRef.current,
          revealed:
            stateRef.current === "MAP_ACTIVE" ||
            revealedRequestRef.current === requestIdRef.current,
          zoom: Math.round(z * 100) / 100,
          center: map ? [map.getCenter().lng, map.getCenter().lat] : null,
          projection: projectionRef.current,
          lod: lodForZoom(z, admin1CountRef.current > 0),
          basemap: basemapRef.current,
          terrain: terrainRef.current,
          admin1Loading: admin1LoadingRef.current,
          admin1Count: admin1CountRef.current,
          admin1Error: admin1ErrorRef.current,
          selectedProvince: selectedProvinceRef.current,
          panelCollapsed: panelCollapsedRef.current,
          tileCount: tilesRef.current.size,
          tileErrors: tileErrorCountRef.current,
          satelliteErrors: satelliteErrorCountRef.current,
          satelliteFailed: satelliteFailedRef.current,
          errors: errorsLogRef.current.slice(-8),
          fps: Math.round(fpsRef.current * 10) / 10,
          memoryMB,
          loadMs: loadMsRef.current,
          fitMs: fitMsRef.current,
          countriesSource,
          container: { ...sizeRef.current },
          bounds: boundsRef.current,
          padding: paddingRef.current,
          online: onlineRef.current,
          mapBounds,
          pitch: map ? Math.round(map.getPitch() * 10) / 10 : 0,
          bearing: map ? Math.round(map.getBearing() * 10) / 10 : 0,
          sunLight: sunLightRef.current,
        };
      },
      project: (lon: number, lat: number) => {
        const map = mapRef.current;
        if (!map || !containerRef.current) return null;
        try {
          const p = map.project([lon, lat]);
          const rect = containerRef.current.getBoundingClientRect();
          return { x: rect.left + p.x, y: rect.top + p.y };
        } catch {
          return null;
        }
      },
      getProvinceScreenPoint: (id: string) => {
        const map = mapRef.current;
        const rec = admin1ByIdRef.current.get(id);
        if (!map || !rec || !containerRef.current) return null;
        try {
          const p = map.project([rec.properties.centerLon, rec.properties.centerLat]);
          const rect = containerRef.current.getBoundingClientRect();
          return { x: rect.left + p.x, y: rect.top + p.y };
        } catch {
          return null;
        }
      },
      listProvinces: () =>
        [...admin1ByIdRef.current.values()].map((f) => ({
          ...f.properties,
        })),
      selectProvinceById: (id: string) => {
        const rec = admin1ByIdRef.current.get(id);
        if (!rec) return false;
        selectProvinceRef.current(rec.properties, { fit: true });
        return true;
      },
      clearProvince: () => selectProvinceRef.current(null),
      setBasemap: (mode: BasemapMode) => changeBasemap(mode),
      setTerrain: (on: boolean) => {
        if (on !== terrainRef.current) toggleTerrain();
      },
      retrySatellite: retrySatelliteInternal,
      refit: (duration = 0) => refitCurrent(duration),
    };
    (window as unknown as { __POLYGLOBE_MAP_ENGINE__?: unknown }).__POLYGLOBE_MAP_ENGINE__ = debug;
    return () => {
      const w = window as unknown as { __POLYGLOBE_MAP_ENGINE__?: unknown };
      if (w.__POLYGLOBE_MAP_ENGINE__ === debug) delete w.__POLYGLOBE_MAP_ENGINE__;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // —— 活跃状态 FPS 采样 ——
  useEffect(() => {
    if (state !== "MAP_ACTIVE") return;
    let raf = 0;
    let frames = 0;
    let last = performance.now();
    const tick = (now: number) => {
      frames += 1;
      if (now - last >= 1000) {
        fpsRef.current = (frames * 1000) / (now - last);
        frames = 0;
        last = now;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [state]);

  // —— 新闻面板派生数据 ——
  const effectiveChannelId = target ? target.channelId ?? channelIdForCountry(target.code) : null;
  const countryChannel = useMemo(
    () => (effectiveChannelId ? channels.find((c) => c.id === effectiveChannelId) ?? null : null),
    [channels, effectiveChannelId],
  );
  const countryItems = countryChannel?.items ?? [];
  const countryFiltered = useMemo(
    () => filterItemsByProvince(countryItems, activeProvince),
    [countryItems, activeProvince],
  );
  const countryTarget = useMemo(
    () =>
      target
        ? {
            code: target.code,
            name: target.name,
            nameEn: target.nameEn,
            channelId: countryChannel?.id ?? null,
          }
        : null,
    [target, countryChannel?.id],
  );
  const globalFiltered = useMemo(
    () => filterGlobalMentions(globalChannel?.items ?? [], countryTarget, activeProvince),
    [globalChannel?.items, countryTarget, activeProvince],
  );
  const hotFiltered = useMemo(
    () => filterHotEvents(hotItems, countryTarget, activeProvince),
    [hotItems, countryTarget, activeProvince],
  );

  const z = zoom;
  const lod = lodForZoom(z, admin1Count > 0);
  const activeCount = panelTab === "country" ? countryFiltered.length : panelTab === "global" ? globalFiltered.length : hotFiltered.length;
  const panelOpen = !panelCollapsed;
  const mapOn = state !== "GLOBAL";
  const styleVars = {
    "--map-panel-width": panelOpen ? "350px" : "0px",
  } as CSSProperties;

  return (
    <section
      className={`map-engine ${mapOn ? "on" : ""} ${props.revealed ? "revealed" : ""} ${state === "MAP_ACTIVE" ? "active" : ""}`}
      data-map-state={state}
      data-testid="map-engine"
      aria-label="POLYGLOBE 双引擎地图"
      aria-hidden={!mapOn}
      style={styleVars}
    >
      <div className="map-canvas" ref={containerRef} data-testid="map-canvas" />

      {/* 顶栏：返回太空 / 国家标题 / LOD / 投影 / 底图 / 地形 */}
      <header className="map-topbar">
        <button
          type="button"
          className="map-btn map-back-btn"
          data-testid="map-back-btn"
          onClick={() => onLeave()}
          aria-label="返回太空地球视图"
        >
          <span aria-hidden="true">←</span> 太空地球
        </button>
        <div className="map-title" title={target?.name ?? ""}>
          <strong key={target?.code ?? "global"} className="pg-swap" data-testid="map-country-name">{target?.name ?? "全球"}</strong>
          <span>POLYGLOBE MAP</span>
        </div>
        <span className="map-chip map-chip-lod" data-testid="map-lod" title="当前缩放层级 LOD">
          {LOD_LABEL[lod]}
        </span>
        <span className="map-chip map-chip-proj" title="MapLibre 投影">
          {projection}
        </span>
        <div className="map-seg" role="group" aria-label="底图类型">
          <button
            type="button"
            className={basemap === "satellite" ? "active" : ""}
            onClick={() => changeBasemap("satellite")}
            aria-pressed={basemap === "satellite"}
            data-testid="map-basemap-satellite"
          >
            卫星
          </button>
          <button
            type="button"
            className={basemap === "vector" ? "active" : ""}
            onClick={() => changeBasemap("vector")}
            aria-pressed={basemap === "vector"}
            data-testid="map-basemap-vector"
          >
            矢量
          </button>
        </div>
        <button
          type="button"
          className={`map-btn map-terrain-btn ${terrainOn ? "active" : ""}`}
          onClick={toggleTerrain}
          aria-pressed={terrainOn}
          data-testid="map-terrain-btn"
          title="真实 DEM 高程 + 太阳方向山体阴影"
        >
          3D 地形
        </button>
        {zoom >= 11.6 && (
          <button
            type="button"
            className={`map-btn map-view-3d-btn ${tilted ? "active" : ""}`}
            onClick={toggle3DView}
            aria-pressed={tilted}
            data-testid="map-view-3d"
            title="倾斜镜头查看真实高度的 3D 建筑（OpenMapTiles render_height）"
          >
            3D 视角
          </button>
        )}
      </header>

      {/* 载入提示（地图尚未 revealed 前显示，避免误判黑屏） */}
      {mapOn && !props.revealed && (
        <div className="map-loading" role="status" aria-live="polite">
          <span className="map-spinner" aria-hidden="true" />
          正在定位 {target?.name ?? "目标区域"}，预加载卫星影像、国界与行政区…
        </div>
      )}

      {/* 错误提示：离线 / 卫星瓦片失败回退 */}
      {mapOn && !online && (
        <div className="map-alert offline" role="alert" data-testid="map-offline-alert">
          <strong>网络已断开</strong>
          <span>地图瓦片暂时无法加载；当前画面与新闻列表仍可查看。</span>
          <button type="button" className="map-btn small" disabled={!online} onClick={() => window.location.reload()}>
            重试
          </button>
        </div>
      )}
      {mapOn && online && satelliteFailed && basemap === "satellite" && (
        <div className="map-alert warn" role="status" data-testid="map-satellite-alert">
          <strong>卫星影像加载失败</strong>
          <span>已回退到 Natural Earth 地形晕渲底图（低分辨率，仅作回退），矢量道路与标签仍可使用。</span>
          <button type="button" className="map-btn small" onClick={retrySatelliteInternal} data-testid="map-satellite-retry">
            重试卫星
          </button>
        </div>
      )}

      {/* 左侧/移动端底部新闻面板 */}
      <aside
        key={target?.code ?? "global"}
        className={`map-news-panel ${panelCollapsed ? "collapsed" : ""}`}
        aria-label="地图新闻面板"
        data-testid="map-news-panel"
      >
        <div className="map-panel-head">
          <div className="map-panel-title">
            <span className="map-eyebrow">POLYGLOBE MAP · 新闻联动</span>
            <h2>
              {target?.name ?? "全球"}
              {activeProvince ? <em> · {activeProvince.name}</em> : null}
            </h2>
            <p>
              {countryChannel
                ? `国家频道「${countryChannel.name}」 · ${countryChannel.items.length} 条`
                : "该国家/地区暂无独立新闻频道"}
              {activeProvince ? " · 按标题/摘要文本提及筛选" : ""}
            </p>
          </div>
          <button
            type="button"
            className="map-panel-toggle"
            onClick={togglePanel}
            aria-expanded={panelOpen}
            aria-label={panelOpen ? "收起新闻面板" : "展开新闻面板"}
            data-testid="map-panel-toggle"
          >
            {panelOpen ? "收起" : "展开"}
          </button>
        </div>

        {panelOpen && (
          <>
            {activeProvince && (
              <div className="map-province-bar" data-testid="map-province-bar">
                <span>
                  行政区：<strong>{activeProvince.name}</strong>
                  <small>
                    {countryFiltered.length > 0
                      ? `匹配 ${countryFiltered.length} 条`
                      : "国家频道标题/摘要未提及，不代表该地区无事件"}
                  </small>
                </span>
                <button
                  type="button"
                  className="map-clear-btn"
                  onClick={() => selectProvinceRef.current(null)}
                  data-testid="map-clear-province"
                >
                  清除
                </button>
              </div>
            )}

            <div className="map-tabs" role="tablist" aria-label="新闻分类">
              <button
                type="button"
                role="tab"
                aria-selected={panelTab === "country"}
                className={panelTab === "country" ? "active" : ""}
                onClick={() => setPanelTab("country")}
                data-testid="map-tab-country"
              >
                国家新闻 <span>{countryFiltered.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={panelTab === "global"}
                className={panelTab === "global" ? "active" : ""}
                onClick={() => setPanelTab("global")}
                data-testid="map-tab-global"
              >
                全球提及 <span>{globalFiltered.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={panelTab === "hot"}
                className={panelTab === "hot" ? "active" : ""}
                onClick={() => setPanelTab("hot")}
                data-testid="map-tab-hot"
              >
                热点事件 <span>{hotFiltered.length}</span>
              </button>
            </div>

            <div className="map-news-list" data-testid="map-news-list">
              {panelTab === "country" && (
                countryFiltered.length ? (
                  countryFiltered.slice(0, 30).map((it, idx) => (
                    <button
                      key={`${it.url}-${idx}`}
                      type="button"
                      className="map-news-item"
                      onClick={() => onOpenArticle(it, countryChannel?.id ?? effectiveChannelId ?? "global")}
                      data-testid="map-news-item"
                    >
                      <span className="map-news-meta">
                        <i>{idx + 1}</i> {it.source || "未知来源"} · {formatTime(it.publishedAt)}
                      </span>
                      <strong>{it.title}</strong>
                    </button>
                  ))
                ) : (
                  <div className="map-empty">
                    {countryChannel
                      ? activeProvince
                        ? `「${countryChannel.name}」频道标题/摘要中未检索到「${activeProvince.name}」相关条目。此筛选仅基于文本提及，不代表该地区没有事件。`
                        : "该频道当前暂无条目。"
                      : "该国家/地区暂无独立新闻频道；可切换到「全球提及」或「热点事件」查看相关报道。"}
                  </div>
                )
              )}

              {panelTab === "global" && (
                globalFiltered.length ? (
                  globalFiltered.slice(0, 30).map((it, idx) => (
                    <button
                      key={`${it.url}-${idx}`}
                      type="button"
                      className="map-news-item"
                      onClick={() => onOpenArticle(it, "global")}
                      data-testid="map-news-item"
                    >
                      <span className="map-news-meta">
                        <i>{idx + 1}</i> 全球头条 · {it.source || "未知来源"} · {formatTime(it.publishedAt)}
                      </span>
                      <strong>{it.title}</strong>
                    </button>
                  ))
                ) : (
                  <div className="map-empty">
                    {activeProvince
                      ? `全球头条标题/摘要中未检索到「${activeProvince.name}」相关条目。`
                      : "全球头条标题/摘要中暂未提及该国家/地区。"}
                  </div>
                )
              )}

              {panelTab === "hot" && (
                hotFiltered.length ? (
                  hotFiltered.slice(0, 20).map((ev, idx) => {
                    const sourceHit = findHotSourceItem(ev, countryItems);
                    return (
                      <article key={ev.eventKey} className="map-hot-item" data-testid="map-hot-item">
                        <span className="map-news-meta">
                          <i>{idx + 1}</i> {ev.mode === "ai" ? "AI 事件簇" : "规则事件簇"} · 热度 {Math.round(ev.heat)} ·{" "}
                          {ev.participants} 家来源
                        </span>
                        <strong>{ev.titleZh}</strong>
                        {ev.summaryZh && <p>{ev.summaryZh}</p>}
                        <div className="map-hot-sources">
                          {(ev.sources ?? []).slice(0, 4).map((src, si) => (
                            <button
                              key={`${src.url}-${si}`}
                              type="button"
                              className="map-source-link"
                              onClick={() => {
                                if (sourceHit && sourceHit.item.url === src.url) {
                                  onOpenArticle(sourceHit.item, sourceHit.channelId);
                                } else {
                                  onOpenHotSource(ev);
                                }
                              }}
                            >
                              {src.channelName || src.source} ↗
                            </button>
                          ))}
                        </div>
                      </article>
                    );
                  })
                ) : (
                  <div className="map-empty">
                    {activeProvince
                      ? `当前 48 小时热点事件中未检索到「${activeProvince.name}」相关条目。`
                      : "当前 48 小时热点事件中暂未发现与该国家/地区关联的事件。"}
                  </div>
                )
              )}
            </div>

            <footer className="map-panel-foot">
              <span>新闻定位口径：国家频道为国家级；行政区仅按标题/摘要文本提及筛选。</span>
              <span aria-live="polite">
                当前 {activeCount} 条 · 瓦片 {tilesRef.current.size}
                {errorTick >= 0 && tileErrorCountRef.current > 0 ? ` · 错误 ${tileErrorCountRef.current}` : ""}
              </span>
            </footer>
          </>
        )}
      </aside>

      {/* 移动端悬浮信息 */}
      <div className="map-mobile-badge" aria-hidden="true">
        <span>{LOD_LABEL[lod]}</span>
        <span>z {z.toFixed(1)}</span>
      </div>
    </section>
  );
}