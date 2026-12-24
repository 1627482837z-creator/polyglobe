import { precessStars, starField } from "./starField";
import { returnDistance, type NewsPose } from "./spaceView";
import { solarDisc, type SolarSource } from "./sunDisc";
import hmiLarge from "./sdo-hmi-2014-1024.webp?url";
import hmiSmall from "./sdo-hmi-2014-512.webp?url";
import nightLarge from "./viirs-2016-4k.webp?url";
import { lunarBody } from "./moon";
import { LunarFrame } from "./lunarFrame";
import { LunarTour } from "./lunarTour";
import { homeLens, type Body } from "./spaceFlight";
import { isSkyTap, skyPicker, type SkyPress } from "./skyPick";
import { polarLight } from "./aurora";
import { arrival, earthArrival, INTRO_MS, settled, sunriseShot, projectedEarthRadius, preserveArrivalBeat, sunriseFraming } from "./arrival";
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { bands, type Controls, type View } from "./globeV3";
import { heatPoints } from "./heatPoints";
import * as THREE from "three";
import { emptyMask, loadMask, solarShading } from "./earthLayers";
import { AstronomyClock, earthKm, Ephemeris, SkyObserver } from "./astronomy";
import { atmosphereMode, atmosphereShellRatio, atmosphereVertex, thinAtmosphere } from "./globeAtmosphere";
import { correctedSpaceWaterMask } from "./spaceWaterMask";
import { CLOUD_SHELL_RATIO, fullGlobeLimb, spaceSurface } from "./spaceOptics";
import nightUrl from "./viirs-2016.webp?url";
import cloudsUrl from "./clouds-2002.webp?url";
import surface2 from "./earth-2k.webp?url";
import surface4 from "./earth-4k.webp?url";
import surface8 from "./earth-8k.webp?url";
import relief from "./relief-2k.jpg?url";
import { surfaceSize } from "./earthQuality";
import compactCloudsUrl from "./clouds-2002-768.webp?url";
import { decodeLandMask, isLandCell, LAND_MASK_W, LAND_MASK_H } from "./landMask";
import { clusterThresholds, collisionPadding, fitDistance, labelVisibility } from "./labelVisibility";
import { focusDistanceFor, getCountry, ISO_TO_CHANNEL, lookupCountryAt } from "./geo";
import { createGeoOverlay, type GeoOverlay } from "./globeGeoLayer";

const SpaceConsole = lazy(() => import("./LunarConsole").catch(() => ({
  // A failed optional chunk must not unmount the globe and its saved news pose.
  default: () => <p className="sky-load-status" role="status">天体导航未能加载。可继续环绕地球，或退出观景后刷新重试。</p>,
})));
export type GlobeChannel = {
  id: string;
  name: string;
  lat: number;
  lon: number;
  hasNew: boolean;
  /** 热度（条目数）：标记大小分档用，封顶见 marker effect；缺省按有新闻处理 */
  heat?: number;
  band?: number;
};

export type GlobeLayers = {
  sun?: boolean;
  moon?: boolean;
  aurora?: boolean;
  markers: boolean;
  daylight: boolean;
  particles: boolean;
  rates: boolean;
  labels: boolean;
  arcs: boolean;
  iss: boolean;
  autoRotate: boolean;
};

export type GlobeProps = {
  controls?: {current: Controls | null};
  initialView?: View;
  highlight?: string[];
  onHemisphere?: (ids:string[])=>void;
  channels: GlobeChannel[];
  selectedId: string | null;
  /** 变化时地球转到该国家（{id, nonce}，nonce 用于重复定位同一国家）。
      可选 lat/lon/distance：按经纬度与自定义相机距离聚焦（任意国家/行政区）；
      hold=false 时聚焦结束后不延长 12 秒保持期。 */
  focus: { id: string; nonce: number; lat?: number; lon?: number; distance?: number; fit?: boolean; span?: number; area?: number; hold?: boolean } | null;
  /** 当前高亮的国家（Natural Earth ADM0_A3）；同时驱动边界高亮、行政区/城市叠加、局部高清层 */
  geoCode?: string | null;
  /** 点击陆地但该国没有独立新闻频道时回调（命中频道时仍走 onSelect） */
  onCountryClick?: (hit: { code: string; name: string; lat: number; lon: number }) => void;
  /** 双引擎地图：任意国家陆地点击统一入口（优先于旧的频道/无频道分流，由 App 决定进入地图并同步频道） */
  onCountryActivate?: (hit: { code: string; name: string; lat: number; lon: number }) => void;
  /** 双引擎地图：用户手动滚轮/捏合放大到国家级阈值时回调（只在 GLOBAL 使用） */
  onZoomNear?: (hit: { code: string; name: string; lat: number; lon: number }) => void;
  /** 双引擎地图接管时暂停 Three.js 渲染循环（保留场景状态，返回时恢复） */
  paused?: boolean;
  layers: GlobeLayers;
  spaceView?: boolean;
  solarSource?: SolarSource;
  auroraStatus?: string;
  onAuroraStatus?: (label:string)=>void;
  onSolarSource?: (state:SolarSource)=>void;
  iss: { lat: number; lon: number } | null;
  /** 自动旋转速度倍率，默认 1 */
  rotationSpeed?: number;
  /** 详情卡是否打开：打开时暂停自动旋转 */
  detailOpen?: boolean;
  readerOpen?: boolean;
  onSelect: (id: string) => void;
  /** 点中空白球面（非国家）时的回调 */
  onEmptyClick?: () => void;
  /** 桌面悬停国家（约 300ms 后）：id 与标记屏幕坐标（client 坐标）；移开/拖动/聚焦动画中传 null */
  onHover?: (hover: { id: string; x: number; y: number } | null) => void;
  /** 质量档位变化通知（2.0 第五阶段，可选）：High / Balanced / Low 切换时调用一次，
      App 层可据此把详情卡/阅读弹窗的 GlassCard live 降为非 live（120ms 节奏）。
      不传则 Globe 只做内部三档（弧线、星空、标签、DPR），不影响任何现有回调语义。 */
  onQualityTier?: (tier: QualityTier) => void;
};

const RADIUS = 2;
const MAX_PITCH = 1.15; // ±66°，与原项目一致
const MIN_DIST = 2.08;
const MAX_DIST = 12;

// ---- 2.0 第四阶段：交互与动画调参（全部集中此处，便于真机手感微调）----
// 保持期：聚焦到具体国家后 12s、详情卡关闭后 8s（旧值均为 20s，见 I4）。
const HOLD_AFTER_FOCUS_MS = 12000;
const HOLD_AFTER_CLOSE_MS = 8000;
// 拖动惯性（I1）：释放速度按指数衰减继续转，衰减常数 6.4/s（最多 790ms）；
// 速度 < 0.02 rad/s 停下；低于 0.05 rad/s 不启动（轻点/慢拖不滑）；峰值钳制 3.5 rad/s。
const INERTIA_DECAY = 6.4;
const INERTIA_STOP = 0.02;
const INERTIA_MIN_SPEED = 0.05;
const INERTIA_MAX_SPEED = 3.5;
const DRAG_SETTLE_MS = 110;
// 缩放平滑（I2）：目标距离 + 指数插值，插值速率 10/s（时间常数 0.1s），
// 误差 < 0.002 直接贴合，避免无限渐近抖动。
const ZOOM_LERP_RATE = 10;
const ZOOM_SNAP = 0.002;
// 点击容差（I7）：基准 z=6、DPR=1 时 36px；拉远/高 DPR 时收紧（标记间距变小），
// 拉近时放宽；钳制 16–44px。悬停检测共用同一容差（pickChannelAt）。

// ---- 2.0 第五阶段：自适应渲染三档（High / Balanced / Low，审计 §5.4）----
// 档位内容（审计建议值，见 applyTier）：
//   High：DPR ladder 首档（min(DPR,2)）、弧线、星空全量、全部标签、玻璃 live 每帧；
//   Balanced：DPR 1.5、弧线保留、暗星减量、标签全量（碰撞淡出保持）、玻璃 live
//     （引擎无“隔帧重绘”参数，Balanced 的玻璃与 High 同为 live，见 §3.8 注）；
//   Low：DPR 1、弧线隐藏、仅保留亮星和部分暗星、标签不裁剪（手机端标签专项：33 个精灵开销可忽略，裁剪只会让国家名成片消失）、玻璃 live 降为
//     非 live（120ms 节奏——引擎只有布尔 live，没有“暂停”参数，见 applyTier 注）。
// 判定：最近 60 帧平均帧率 fps60（见 perf 块注释）；阈值是初值，未经真机验证，
// 待真机基线再定。帧率目标（60Hz→60、90Hz→90、120Hz→120、144Hz→144）是任务书
// 目标值；档位阈值是绝对 FPS，未按屏幕刷新率缩放——120Hz 屏上 55 FPS 仍算 High
// 档，不代表达成 120 FPS 目标；刷新率自适应缩放留待真机基线后评估。
// 降级顺序说明：档位内容严格按审计 §5.4 的表（Balanced 先降 DPR、弧线/星空/标签
// 保留；Low 再降弧线/星空 + DPR 到 1，标签不裁剪）。“先降非核心视觉、再降 DPR”
// 的原则体现在：标记、标签与点选逻辑永不降级；DPR 在 Balanced 档先降是因为它是单项收益最大、可逆成本
// 最低的杠杆，且审计表明确写在 Balanced 行。
export type QualityTier = "high" | "balanced" | "low";
const TIER_FPS_HIGH = 55; // ≥55 FPS → High 档位区间
const TIER_FPS_LOW = 30; // <30 FPS → Low 档位区间；30–55 → Balanced 档位区间
const TIER_DOWN_STREAK = 3; // 降档：连续 3 秒处在更低档位区间（降档快）
const TIER_UP_STREAK = 10; // 升档：连续 10 秒处在更高档位区间（升档比降档慢，防反复横跳）


// 窄屏 fit 距离与标签可见性纯逻辑见 labelVisibility.ts（手机端标签专项：
// 聚合阈值随 fit 缩放、球边误杀修复、碰撞间距随屏宽收紧）。

// POLYGLOBE AI：允许主动拉近到省级/城市级（原为 fit*0.5，桌面端 3.0 无法看清 10° 以内的小国）。
function minZoomDist(_aspect: number): number {
  return MIN_DIST;
}

/**
 * 起止视角的大圆角距离（度），经度取最短路径。
 * focusDurationFor 与聚焦 effect 的“已在目标附近”判断共用。
 */
export function angularDistanceDeg(startX: number, startY: number, targetX: number, targetY: number): number {
  // 经度差用最短路径（调用方已把 targetY 折到 startY ± π 内，此处再包一层防呆）
  let dLon = targetY - startY;
  dLon = ((dLon + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  const dLat = targetX - startX;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(startX) * Math.cos(targetX) * Math.sin(dLon / 2) ** 2;
  return THREE.MathUtils.radToDeg(2 * Math.asin(Math.min(1, Math.sqrt(a))));
}

/**
 * 聚焦时长按起止视角的大圆角距离自适应。
 * 公式（2.0 第四阶段，I3）：duration = clamp(400 + 4.4 × 角距离(度), 400, 1200) 毫秒。
 * 旧公式（2026-12-11 动效审查）是 clamp(450 + 2.8 × 角距离, 450, 1000)：
 * 下限 450ms、上限 1000ms（对跖点实测约 954ms），不符合审计 §5.3 的
 * 400→1200ms 规范，故调整——不是重复造轮子，是把已有的自适应公式
 * 对齐到规范范围。定标依据：短途（相邻国家约 15–30°）466–532ms，
 * 落在复杂动画 400–700ms 规范内；跨半球（约 160°）约 1104ms；
 * 对跖点（180°）约 1192ms，峰值角速度约 227°/s，与旧 1200ms 转 180°
 * 的峰值 225°/s 同量级，不会晕；上限 1200ms 兜底（角距离最大 180°，
 * 公式值恒 ≤1192ms，上限平时不触发）。0°（重复点同一国家）取下限 400ms。
 */
export function focusDurationFor(startX: number, startY: number, targetX: number, targetY: number): number {
  const angleDeg = angularDistanceDeg(startX, startY, targetX, targetY);
  return Math.round(Math.min(1200, Math.max(400, 400 + 4.4 * angleDeg)));
}

/**
 * 点击容差（I7，2.0 第四阶段）：按相机距离与 DPR 自适应。
 * 基准 z=6、DPR=1 时 36px（与旧固定值一致）；拉远时标记在屏幕上靠得更近，
 * 容差按 sqrt(6/z) 收缩；高 DPR 小屏上物理尺寸更小，容差按 1/sqrt(DPR) 收缩；
 * 拉近时放宽。钳制 16–44px，避免容差过小点不中、过大误触相邻国家。
 */
export function pickTolerance(camZ: number, dpr: number): number {
  return THREE.MathUtils.clamp(
    36 * Math.sqrt(6 / Math.max(1, camZ)) / Math.sqrt(Math.max(1, dpr)),
    16,
    44,
  );
}

function latLonToVec3(lat: number, lon: number, r: number): THREE.Vector3 {
  const phi = THREE.MathUtils.degToRad(lat);
  const theta = THREE.MathUtils.degToRad(lon);
  return new THREE.Vector3(
    r * Math.cos(phi) * Math.sin(theta),
    r * Math.sin(phi),
    r * Math.cos(phi) * Math.cos(theta),
  );
}

// 写入式坐标转换：与 latLonToVec3 同公式，只是不再每调一次就 new 一个 Vector3，
// 供每帧/高频路径（updateLabelFacing、pickChannelAt）复用。
function latLonToVec3Into(lat: number, lon: number, r: number, target: THREE.Vector3): THREE.Vector3 {
  const phi = THREE.MathUtils.degToRad(lat);
  const theta = THREE.MathUtils.degToRad(lon);
  return target.set(
    r * Math.cos(phi) * Math.sin(theta),
    r * Math.sin(phi),
    r * Math.cos(phi) * Math.cos(theta),
  );
}

// 每帧路径复用的临时向量（2.0 第二阶段）：只在同步计算内使用，不跨帧持有。
// updateLabelFacing 原先每帧约 70 次 new Vector3（35 标签 × 2 次 latLonToVec3，
// 另加 project 内部的分配）；改后每帧 0 次分配。
const _tmpV1 = new THREE.Vector3();
const _tmpV2 = new THREE.Vector3();

function makeGlowTexture(color: string): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const ctx = c.getContext("2d")!;
  const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, color);
  g.addColorStop(0.35, color);
  g.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  const glow = new THREE.CanvasTexture(c);
  glow.colorSpace=THREE.SRGBColorSpace;
  return glow;
}

function makeLabelTexture(text: string, highlight: boolean): THREE.CanvasTexture {
  const font = "600 44px system-ui, -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif";
  const measure = document.createElement("canvas").getContext("2d")!;
  measure.font = font;
  const w = Math.ceil(measure.measureText(text).width) + 28;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = 64;
  const ctx = c.getContext("2d")!;
  ctx.font = font;
  ctx.textBaseline = "middle";
  // 深色底衬 + 描边保证在亮/暗背景上都可读（浅色主题下白字压亮地球
  // 对比度不足，2026-12-18 复核后加半透明底衬）。
  ctx.fillStyle = "rgba(2,6,23,0.42)";
  ctx.beginPath();
  ctx.roundRect(2, 6, w - 4, 52, 14);
  ctx.fill();
  ctx.lineWidth = 7;
  ctx.strokeStyle = "rgba(2,6,23,0.9)";
  ctx.strokeText(text, 14, 34);
  ctx.fillStyle = highlight ? "#f0abfc" : "#f1f5f9";
  ctx.fillText(text, 14, 34);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace=THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}




// ---- 地球优化：真实太阳位置 / 夜面灯光 / 云层 / 海洋高光（程序化，无外部纹理）----
/** 海洋高光图：海洋亮、陆地黑，Phong specularMap 用（海洋镜面、陆地哑光）。 */
function makeSpecularTexture(): THREE.DataTexture {
  // R8 keeps the full 2K coastline at the byte cost of the old 1K RGBA canvas.
  const bits = correctedSpaceWaterMask(decodeLandMask());
  const pixels = new Uint8Array(LAND_MASK_W * LAND_MASK_H);
  const lookup = Array.from({length:256}, (_, b) =>
    Uint8Array.from({length:8}, (_, bit) => b & (1 << bit) ? 0 : 138));
  for (let y=0; y<LAND_MASK_H; y++) {
    const row = (LAND_MASK_H-1-y)*LAND_MASK_W; // DataTexture rows start in the south.
    for (let x=0; x<LAND_MASK_W; x+=8)
      pixels.set(lookup[bits[(y*LAND_MASK_W+x) >> 3]],row+x);
  }
  const texture = new THREE.DataTexture(pixels,LAND_MASK_W,LAND_MASK_H,THREE.RedFormat);
  texture.wrapS = THREE.RepeatWrapping;
  texture.offset.x = .25;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = texture.needsUpdate = true;
  return texture;
}

/** 欧洲密集区判定（聚合用）：英法德意西波兰等，俄罗斯/土耳其不入簇 */
export function isEuropeCluster(lat: number, lon: number): boolean {
  return lat >= 35 && lat <= 62 && lon >= -12 && lon <= 32;
}

function makeGlobeTexture(anisotropy: number): THREE.CanvasTexture {

  const W = 512, H = W/2;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const ctx = c.getContext("2d")!;
  // 海洋加深（旧 #0b1e3a/#0a2a52 → 更深的 #071426/#0a2547），与陆地拉开层次
  const grad = ctx.createLinearGradient(0, 0, 0, H);
  grad.addColorStop(0, "#071426");
  grad.addColorStop(0.5, "#0a2547");
  grad.addColorStop(1, "#071426");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);
  // 大尺度深海斑驳：极淡的柔光团，避免纯渐变显平（60 个，alpha ≤0.03）
  for (let i = 0; i < 60; i++) {
    const bx = Math.random() * W;
    const by = Math.random() * H;
    const br = 60 + Math.random() * 160;
    const bg = ctx.createRadialGradient(bx, by, 0, bx, by, br);
    bg.addColorStop(0, `rgba(56, 120, 190, ${0.015 + Math.random() * 0.02})`);
    bg.addColorStop(1, "rgba(56, 120, 190, 0)");
    ctx.fillStyle = bg;
    ctx.fillRect(bx - br, by - br, br * 2, br * 2);
  }
  // One pixel buffer, including the antimeridian seam. No canvas call per cell.
  const mask = decodeLandMask();
  const image = ctx.createImageData(W,H);
  const data = image.data;
  const step = LAND_MASK_W/W;
  for(let y=0;y<H;y++){
    const gy=Math.floor(y*step);
    const polar=Math.pow(Math.abs(y/H*2-1),3);
    for(let x=0;x<W;x++){
      const gx=Math.floor((x+W/4)%W*step);
      if(!isLandCell(mask,gx,gy)) continue;
      const coast=!isLandCell(mask,(gx+1)%LAND_MASK_W,gy) ||
        !isLandCell(mask,(gx+LAND_MASK_W-1)%LAND_MASK_W,gy) ||
        !isLandCell(mask,gx,gy-1) || !isLandCell(mask,gx,gy+1);
      const i=(y*W+x)*4;
      const lift=coast?42:0;
      data[i]=42+polar*55+lift;
      data[i+1]=98+polar*35+lift;
      data[i+2]=121+polar*62+lift;
      data[i+3]=238;
    }
  }
  const land=document.createElement("canvas");
  land.width=W; land.height=H;
  land.getContext("2d")!.putImageData(image,0,0);
  ctx.drawImage(land,0,0);
  // 极地冰盖：南北两极罩一层向中纬渐隐的冰色（极点最实，约 64° 处隐没）。
  // 盖在海洋与陆地上：北冰洋海冰、格陵兰与南极洲本就是冰原；64° 以北的
  // 加拿大/俄罗斯北岸在 110m 精度下以冰原/冻土过渡色呈现，不单独描边。
  const iceY = (lat: number) => ((90 - lat) / 180) * H;
  const northIce = ctx.createLinearGradient(0, 0, 0, iceY(64));
  northIce.addColorStop(0, "rgba(222, 238, 248, 0.76)");
  northIce.addColorStop(0.52, "rgba(222, 238, 248, 0.24)");
  northIce.addColorStop(1, "rgba(222, 238, 248, 0)");
  ctx.fillStyle = northIce;
  ctx.fillRect(0, 0, W, iceY(64));
  const southIce = ctx.createLinearGradient(0, iceY(-64), 0, H);
  southIce.addColorStop(0, "rgba(222, 238, 248, 0)");
  southIce.addColorStop(0.48, "rgba(222, 238, 248, 0.24)");
  southIce.addColorStop(1, "rgba(222, 238, 248, 0.76)");
  ctx.fillStyle = southIce;
  ctx.fillRect(0, iceY(-64), W, H - iceY(-64));
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = Math.max(1, Math.min(8, anisotropy));
  return tex;
}

// Blue Marble: Next Generation, July 2004, NASA Earth Observatory.
// Tag only the loaded color image. The procedural fallback retains its original encoding.
function tryBlueMarble(map: THREE.CanvasTexture, size: number, wake: () => void, failed: () => void) {
  const image = new Image();
  image.fetchPriority = 'high';
  const canvas = map.image as HTMLCanvasElement;
  image.onload = () => {
    if (image.naturalWidth !== size || image.naturalHeight !== size / 2) return failed();
    map.dispose(); // Release a fallback allocation if interaction started before load.
    canvas.width = size;
    canvas.height = size/2;
    const { width, height } = canvas;
    const ctx = canvas.getContext("2d");
    if (!ctx) return failed();
    // Sphere UV zero is 90° W. The unshifted NASA image starts at 180° W.
    ctx.drawImage(image, -width / 4, 0);
    ctx.drawImage(image, 3 * width / 4, 0);
    map.colorSpace = THREE.SRGBColorSpace;
    map.needsUpdate = true;
    wake();
  };
  image.onerror = failed;
  image.src = size === 8192 ? surface8 : size === 4096 ? surface4 : surface2;
  return {
    dispose() { image.onload = image.onerror = null; },
  };
}

export default function Globe({ controls, initialView, highlight, onHemisphere, channels, selectedId, focus, geoCode = null, layers, spaceView = false, solarSource = "model", auroraStatus, onAuroraStatus, onSolarSource, iss, rotationSpeed = 1, detailOpen = false, readerOpen = false, paused = false, onSelect, onEmptyClick, onCountryClick, onCountryActivate, onZoomNear, onHover, onQualityTier }: GlobeProps) {
  const mountRef = useRef<HTMLDivElement>(null);
  const skyHint = useRef<HTMLSpanElement>(null);
  // R-11：WebGL 初始化失败（无 WebGL2/驱动异常）时，effect 里抛错不会被
  // 错误边界捕获——改成记 state、在渲染阶段 throw，边界才能兜底显示。
  const [webglError, setWebglError] = useState<Error | null>(null);
  // 欧洲聚合：相机拉远（z>7.8）时欧洲标记聚合为一簇，拉近（z<7.2）展开（迟滞防抖）
  const clusterRef = useRef(initialView?.cluster ?? false);
  const invalidate = useRef(()=>{});
  const switchMode = useRef<((space: boolean) => void) | null>(null);
  const spaceViewRef = useRef(spaceView);
  useLayoutEffect(() => {
    spaceViewRef.current = spaceView;
    switchMode.current?.(spaceView);
  }, [spaceView]);
  const [tourControl, setTourControl] = useState<LunarTour | null>(null);
  const observers = useRef({highlight,onHemisphere});
  observers.current = {highlight,onHemisphere};
  if (webglError) throw webglError;
  const stateRef = useRef<{
    renderer: THREE.WebGLRenderer;
    scene: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    group: THREE.Group;
    markerGroup: THREE.Group;
    labelGroup: THREE.Group;
    arcGroup: THREE.Group;
    issGroup: THREE.Group;
    /** 聚焦动画（smootherstep 五次缓动：起止速度/加速度均为 0，可被新聚焦/拖动立即打断；
        时长按角距离自适应（见 focusDurationFor），400–1200ms
        （2.0 第四阶段：旧 450–1000ms 已对齐审计 §5.3 的 400→1200ms 规范）。 */
    focusAnim: {
      startX: number; startY: number; targetX: number; targetY: number; startTime: number;
      /** 本次聚焦的时长（毫秒），聚焦请求时按起止角距离算好，动画循环只读它 */
      duration: number;
      /** POLYGLOBE AI：聚焦同时插值相机距离（未给时为 undefined，保持旧行为） */
      startDist?: number;
      targetDist?: number;
      /** 跨半球聚焦时的轻微拉远弧线（世界单位），给长距离转场增加呼吸感 */
      arcLift?: number;
      /** 聚焦结束后是否保持 12 秒不自动旋转（undefined 时按 selectedId 旧规则） */
      hold?: boolean;
    } | null;
    /** 拖动惯性（2.0 第四阶段，I1）：释放时的角速度（rad/s），每帧指数衰减；
        为 null 表示无惯性。写入方唯一：animate 里的惯性分支。
        交接规则：pointerdown / 新聚焦 / 减速模式开启时立即取消；
        惯性期间不启动自转，且每帧刷新 lastInteract，惯性结束后再进 3 秒空闲计时。 */
    inertia: { vx: number; vy: number } | null;
    /** 缩放目标距离（2.0 第四阶段，I2）：滚轮/捏合只改目标值，
        相机实际距离由 animate 每帧指数插值逼近；写入方唯一（animate 除外，
        onResize 只在窄屏下限变化时同步抬目标值）。钳制：
        下限 max(MIN_DIST, fitDistance(aspect))，上限 MAX_DIST。 */
    targetDist: number;
    /** 拖动速度跟踪（2.0 第四阶段，I1）：最近一次 pointermove 的
        平滑角速度（rad/s），释放时作为惯性初速度；pointerdown 时清零。 */
    dragVel: { x: number; y: number };
    /** 上一次拖动 move 事件的时间戳（performance.now），供速度计算用 dt。 */
    lastMoveTime: number;
    dragging: boolean;
    lastPointer: { x: number; y: number };
    moved: number;
    pointers: Map<number, { x: number; y: number }>;
    pinchDist: number | null;
    lastInteract: number;
    /** 在此时间戳之前不自动旋转：聚焦完成保持 12 秒、详情卡关闭保持 8 秒
        （2.0 第四阶段，I4：旧值均为 20 秒，按“用户是否还在看”衰减）。 */
    holdUntil: number;
    prevDetailOpen: boolean;
    /** prefers-reduced-motion：CSS 的 animation:none 管不到 rAF 动画，
        自转与弧线脉动必须在这里显式停掉（2026-12-11 修）。 */
    reducedMotion: boolean;
    /** 脏标记（2026-12-11 修，空闲停渲）：场景静态时跳过 renderer.render，
        只在旋转/聚焦/拖动/数据变化/缩放时才渲染，省 GPU 与电量。
        标记/弧线/ISS 重建、缩放、拖动都会把它置 true。 */
    dirty: boolean;
    /** 标签纹理缓存（2.0 第二阶段）：key = `${id}|${name}|sel|norm`；
        5 分钟轮询只重建变化的，失效的逐出并 dispose。 */
    labelCache: Map<string, THREE.CanvasTexture>;
    /** 辉光纹理缓存（2.0 第二阶段）：key = 颜色，挂载期内常驻（仅 4 种颜色），
        不逐出，卸载时统一 dispose。 */
    glowCache: Map<string, THREE.CanvasTexture>;
    /** ISS 精灵（2.0 第二阶段）：只建一次，10 秒轮询只改位置，不重建纹理。 */
    issSprites: { dot: THREE.Sprite; label: THREE.Sprite } | null;
    /** ISS 标签纹理（2.0 第二阶段）：只建一次，随 issSprites 卸载时释放。 */
    issLabelTex: THREE.CanvasTexture | null;
    /** 标签集签名（2.0 第二阶段）：频道 id + hasNew + selectedId 的摘要；
        变化时 labelsVersion +1，updateLabelFacing 必须重算一次。 */
    labelSig: string;
    /** ISS 位置签名（2.0 第二阶段）：`lat,lon`（4 位小数），不变时轮询零工作。 */
    issSig: string;
    /** 标签集版本号（2.0 第二阶段）：updateLabelFacing 脏检查的输入之一。 */
    labelsVersion: number;
    /** updateLabelFacing 上次运行的输入快照（2.0 第二阶段）：
        旋转角/相机距离/选中态/标签集版本/两组可见性/画布尺寸全等则整段跳过。
        标签透明度与缩放是这些输入的纯函数，无插值过渡状态，故可全等跳过；
        弧线脉动是时间函数，不走这里，不受影响。 */
    lastLabelKey: {
      rotX: number; rotY: number; camZ: number; sel: string | null;
      ver: number; labVis: boolean; issVis: boolean; w: number; h: number;
      /** 2.0 第五阶段：档位进快照——档位进快照保留（历史兼容），
          档位变了必须重算一次（applyTier 也会把 lastLabelKey 置 null，
          此处是双保险；缓存 key 本身不含档位，点选逻辑也不含档位）。 */
      tier: QualityTier;
    } | null;
    /** FPS 监控 + 自适应像素比（2.0 第二阶段地基）：
        1 秒滑动窗口计帧；像素比 ladder [min(DPR,2), 1.5, 1]。
        2.0 第五阶段起，ladder 档位的决策权交给档位状态机（quality）：
        第二阶段那套独立的 lowStreak/highStreak（1 秒窗口 fps <25 降档、
        >50 升档）已移除——两个控制器同时写 dprIndex 会打架。采样窗口、
        ladder 与 applyDpr 原样保留；阈值方向不变（降档快、升档慢），
        只是判定依据改为最近 60 帧平均帧率 fps60（见 animate 的 perf 块）。
        注意：无头 SwiftShader 的 0.9–3 FPS 是环境产物，阈值按审计建议实现，
        档位阈值最终以真机基线为准，不要据此过度降质。 */
    perf: {
      frames: number;
      windowStart: number;
      lastFps: number;
      dprLevels: number[];
      dprIndex: number;
    };
    /** 自适应渲染三档（2.0 第五阶段）：档位状态机。
        tier 初始 high（先全开再按实测降级）；times 是最近 60 帧的帧间隔
        （毫秒，未钳制，环形写入），fps60 = 1000 / 均值；downStreak /
        upStreak 是连续处在更低/更高档位区间的秒数（降档 3 秒、升档 10 秒）；
        history 记最近 20 次档位切换（档位、当时 fps60、时间戳），供调试口读取。 */
    quality: {
      tier: QualityTier;
      downStreak: number;
      upStreak: number;
      times: number[];
      idx: number;
      count: number;
      lastFrameNow: number;
      history: { tier: QualityTier; fps60: number; at: number }[];
    };
    cloud: THREE.Mesh;
    /** 悬停标记时自转减速（不暂停）：hover 候选/显示期间为 true */
    hoverSlow: boolean;
    /** 选中标记精灵（呼吸脉动用），标记重建时更新 */
    selMarker: THREE.Sprite | null;
    raf: number;
  } | null>(null);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const propsRef = useRef({ channels, selectedId, focus, geoCode, layers, iss, rotationSpeed, detailOpen, readerOpen, paused, onSelect, onEmptyClick, onCountryClick, onCountryActivate, onZoomNear, onHover, onQualityTier });
  propsRef.current = { channels, selectedId, focus, geoCode, layers, iss, rotationSpeed, detailOpen, readerOpen, paused, onSelect, onEmptyClick, onCountryClick, onCountryActivate, onZoomNear, onHover, onQualityTier };

  // 双引擎地图：paused 切换时不销毁 Three.js 场景；暂停时停掉 rAF，恢复时重绘一帧。
  useEffect(() => {
    const st = stateRef.current as { dirty?: boolean } | null;
    if (!paused) {
      if (st) st.dirty = true;
      invalidate.current();
    }
  }, [paused]);

  // ---- 初始化场景（只一次）----
  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    const width = mount.clientWidth || 800;
    const height = mount.clientHeight || 600;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    } catch (err) {
      // R-11：无 WebGL 环境时记错、走错误边界兜底，不白屏、不继续初始化
      window.dispatchEvent(new Event('arrivalcomplete'));
      setWebglError(
        err instanceof Error
          ? err
          : new Error("WebGL 初始化失败：浏览器不支持 WebGL，无法渲染 3D 地球"),
      );
      return;
    }
    const mobile = width < 640;
    const baseDpr = Math.min(window.devicePixelRatio||1,mobile?1.75:2);
    renderer.setPixelRatio(baseDpr);
    renderer.setSize(width, height);
    mount.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(42, width / height, 0.04, 100);
    camera.position.set(0, 0, fitDistance(width / height));

    const group = new THREE.Group();
    scene.add(group);

    const ambient = new THREE.AmbientLight(0xffffff, 2.45);
    scene.add(ambient);
    const dir = new THREE.DirectionalLight(0xfff5ea, .95);
    group.add(dir,dir.target);
    const texStart = performance.now();

    const caps = renderer.capabilities;
    const memory = (navigator as Navigator & {deviceMemory?:number}).deviceMemory ?? 4;
    const size = surfaceSize(mobile, Math.min(width,height)*baseDpr, caps.maxTextureSize,
      memory, navigator.hardwareConcurrency, caps.getMaxAnisotropy());
    const root = document.documentElement;
    const finish = () => window.dispatchEvent(new Event("arrivalcomplete"));
    let opening = !!root.dataset.arrival;
    let disposed = false, ready = false, start = -1, warmFrames = 0;
    let frame = opening ? arrival(0) : settled;
    let pendingMarker: THREE.Sprite | undefined;
    const reveal = { value:frame.surface }, air = { value:frame.air };
    const nightGain = { value:frame.lights }, cloudGain = {value:frame.clouds};
    const introRim = { value: 0 };
    const loaded = new Set<string>();
    const assetReady = (key:string) => {
      if (disposed) return;
      invalidate.current();
      if (!opening || loaded.has(key)) return;
      loaded.add(key);
      if (loaded.size !== 4) return;
      performance.mark("earth-textures-ready");
      // News columns can finish layout while the textures are loading. Warm
      // the final buffer, not the stale one that would be discarded on frame 1.
      onResize();
      applyViewport();
      // Warm the same programs and allocations used by the animation.
      for (const tex of [globeMat.map!,globeMat.specularMap!,terrain,nightUniform.value,cloudShadowTexture.value])
        renderer.initTexture(tex);
      // The channel sprites can be replaced between tasks. Do not poll disposed
      // programs asynchronously. Warm the complete scene behind the loading dot.
      camera.updateMatrixWorld();
      updateLabelFacing();
      for (const sprite of markerGroup.children)
        sprite.visible = _tmpV1.copy(sprite.position).applyEuler(group.rotation).z > 0;
      // Retain one program reference through the shot even if the initial
      // channel snapshot replaces every sprite between warm-up and reveal.
      pendingMarker = new THREE.Sprite(new THREE.SpriteMaterial({
        map: st.glowCache.get("#7dd3fc") ?? globeMat.map, transparent: true, opacity: 0,
      }));
      scene.add(pendingMarker);
      solar.mesh.visible = !!propsRef.current.layers.sun; // Warm the zero-gain disc before the first visible frame.
      renderer.compile(scene,camera);
      renderer.render(scene,camera);
      solar.mesh.visible = false;
      pendingMarker?.removeFromParent();
      // Allow the GPU to present the hidden warm-up before starting the clock.
      warmFrames = 2;
      ready = true;
      invalidate.current();
    };
    const terrain = new THREE.TextureLoader().load(relief, () => assetReady("terrain"),undefined,()=>{ if (!disposed && opening) finish(); });
    terrain.wrapS = THREE.RepeatWrapping;
    terrain.offset.x = .25;
    terrain.anisotropy = Math.min(4,caps.getMaxAnisotropy());
    // 地球本体
    const globeMat = new THREE.MeshPhongMaterial({
      map: makeGlobeTexture(renderer.capabilities.getMaxAnisotropy()),
      // 海洋镜面、陆地哑光：specularMap 海洋亮陆地黑
      specularMap: makeSpecularTexture(),
      normalMap: terrain,
      normalScale: new THREE.Vector2(.24,.24),
      shininess: 22,
      specular: new THREE.Color(0x2a4a73),

    });
    // The Earth shaders and directional light share the same mutable vector.
    const clock = new AstronomyClock();
    const lunar = new LunarFrame();
    const tour = new LunarTour(clock, () => invalidate.current());
    tour.resize(width,height);
    tour.homeZoom=homeLens(width,height,camera.fov);
    setTourControl(tour);
    const ephemeris = new Ephemeris().update(Date.now());
    const observer = new SkyObserver();
    const precession = new THREE.Quaternion();
    const newsSky = new THREE.Quaternion();
    let observing = false, orbitChanged = false;
    const sunUniform = { value: ephemeris.sunEarthFixed.clone() };
    const daylight = { value: +propsRef.current.layers.daylight };
    dir.position.copy(sunUniform.value);
    const nightUniform = { value: emptyMask() };
    const spaceOptics = { value: +spaceViewRef.current };
    const cloudShadowTexture = { value: emptyMask() };
    const cloudOffset = { value: 0 };
    const sunTimer = window.setInterval(() => {
      const layers = propsRef.current.layers;
      if (!document.hidden && (layers.daylight || layers.sun || layers.moon || layers.aurora)) invalidate.current();
    }, 60000);
    const thinAir = atmosphereMode(window.location.search) === "thin";
    globeMat.customProgramCacheKey = () => thinAir ? "polyglobe-globe-thin" : "polyglobe-globe";
    globeMat.onBeforeCompile = function (shader) {
      shader.uniforms.uSunDir = sunUniform;
      shader.uniforms.uNight = nightUniform;
      shader.uniforms.uReveal = reveal;
      shader.uniforms.uNightGain = nightGain;
      shader.uniforms.uCloudGain = cloudGain;
      shader.uniforms.uDaylight = daylight;
      shader.uniforms.uSpaceOptics = spaceOptics;
      shader.uniforms.uCloudMask = cloudShadowTexture;
      shader.uniforms.uCloudOffset = cloudOffset;
      shader.uniforms.uIntroGrade = introRim;
      shader.vertexShader = shader.vertexShader
        .replace("#include <common>", "#include <common>\nvarying vec3 vLocalNormal;\nvarying vec3 vLocalEye;\nvarying vec2 vGlobeUv;\n")
        .replace(
          "#include <begin_vertex>",
          "#include <begin_vertex>\nvLocalNormal = normal;\nvGlobeUv = uv;\nvec3 e = -(modelViewMatrix * vec4(position, 1.)).xyz;\nvLocalEye = vec3(dot(e,modelViewMatrix[0].xyz),dot(e,modelViewMatrix[1].xyz),dot(e,modelViewMatrix[2].xyz));",
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          "#include <common>",
          "#include <common>\nvarying vec3 vLocalNormal;\nvarying vec3 vLocalEye;\nvarying vec2 vGlobeUv;\nuniform vec3 uSunDir;\nuniform float uDaylight; uniform sampler2D uNight;\nuniform float uSpaceOptics;\nuniform sampler2D uCloudMask;\nuniform float uCloudOffset; uniform float uReveal, uNightGain, uCloudGain, uIntroGrade;\n" + solarShading + spaceSurface,
        )
        .replace("#include <map_fragment>", `
          #include <map_fragment>
          // Keep the same texture allocation on both sides of the transition.
          // The 15° grid is a screen-filtered overlay on the news view only.
          if (uSpaceOptics < .5) {
            vec2 cell = vGlobeUv * vec2(24.,12.);
            vec2 width = max(fwidth(cell),vec2(.00001));
            vec2 dist = abs(fract(cell+.5)-.5)/width;
            vec2 lines = (1.-smoothstep(vec2(.05),vec2(.85),dist)) *
                         (1.-smoothstep(vec2(.09),vec2(.3),width));
            float grid = max(lines.x,lines.y*mix(1.,1.5,step(abs(cell.y-6.),.5)));
            diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.32,.63,.83), grid*.031);
          }
        `)
        .replace("#include <specularmap_fragment>", `
          float specularStrength = 1.;
          #ifdef USE_SPECULARMAP
            vec4 oceanMask = texture2D(specularMap,vSpecularMapUv);
            specularStrength = oceanMask.r;
          #endif
        `)
        .replace(
          "#include <opaque_fragment>",
          `
          float sunAmt = dot(normalize(vLocalNormal), uSunDir);
          float dayF = daylightAt(sunAmt, uDaylight);
          float dusk = duskAt(sunAmt, uDaylight);
          float horizon = 1. - clamp(dot(normal,normalize(vViewPosition)), 0., 1.);
          float rim = pow(horizon, 3.25);
          float cover = cloudColumn(vGlobeUv,normalize(vLocalNormal),uSunDir,sunAmt);
          {
            vec3 n = normalize(vLocalNormal);
            vec3 eye = normalize(vLocalEye);
            // Replace broad Phong bloom with the solar reflection over water.
            outgoingLight -= reflectedLight.directSpecular;
            float shadow = uDaylight*uCloudGain*.35*smoothstep(.18,.81,cover)*smoothstep(.055,.24,sunAmt);
            outgoingLight *= (1.-shadow) * mix(1.,mix(.54,1.,smoothstep(-.04,.8,sunAmt)),uDaylight);
            float water = smoothstep(.08,.45,specularStrength);
            // Fresnel-like directional highlight, limited by historical cloud shadow.
            float shelf = smoothstep(.018,.155,diffuseColor.b);
            // Retain the same map and mask. Deep ocean stays blue-black, while
            // shallow water keeps a gentle cyan shelf and the existing sun glint.
            vec3 sea = mix(vec3(.52,.73,.98),vec3(.77,.92,.94),shelf);
            outgoingLight *= mix(vec3(1.025,1.018,1.),sea,water);
            outgoingLight += vec3(.99,.94,.84)*modeledOceanGlint(n,eye,uSunDir,water)*uDaylight*(1.-1.65*shadow);
          }
          // Linear light. Keep some terrain detail without washing out the night.
          vec3 diffuseTint = mix(vec3(.038,.066,.136), vec3(1.,.992,.973), dayF);
          outgoingLight *= diffuseTint * mix(vec3(1.), vec3(1.18,.91,.74), dusk);
          // Low sky radiance keeps unlit coasts distinct from the space background.
          outgoingLight += vec3(.0008,.0019,.0048) * (1. - dayF);
          float lights = texture2D(uNight, vGlobeUv).r;
          outgoingLight += cityRadiance(lights,cover,sunAmt,1.-horizon,specularStrength);
          // Short, backlit exposure for the cinematic pass, not the normal globe.
          float dawnBand = pow(horizon, 5.)*smoothstep(.20,.74,sunAmt)*uIntroGrade;
          float luminance = dot(outgoingLight,vec3(.2126,.7152,.0722));
          vec3 dawnLand = mix(outgoingLight, luminance*vec3(.91,.86,.81),.71);
          outgoingLight = mix(outgoingLight, dawnLand*(.30+.25*smoothstep(.1,.95,sunAmt)),uIntroGrade);
          outgoingLight += vec3(.82,.23,.095)*dawnBand*.76;
          vec3 haze = mix(vec3(.026,.125,.30),vec3(.19,.093,.069),.68*dusk);
          // The preview's external shell carries most of the limb color.
          float hazeStrength = uSpaceOptics > .5 ? .18 : ${thinAir ? "0.46" : "1.0"};
          outgoingLight = outgoingLight * (1.-.21*rim*dayF*hazeStrength) + haze*rim*mix(.115,1.,dayF)*hazeStrength;
          if (uReveal < 1.) {
            float crescent = pow(max(0.,1. - clamp(dot(normal,normalize(vViewPosition)),0.,1.)),2.);
            vec3 seed = vec3(.002,.004,.008) + mix(vec3(.04,.12,.26),vec3(.42,.095,.014),uIntroGrade)*crescent*(.2+.8*max(0.,sunAmt));
            outgoingLight = mix(seed,outgoingLight,uReveal);
          }
          #include <opaque_fragment>`,
        );
    };
    const globe = new THREE.Mesh(new THREE.SphereGeometry(RADIUS, 72, 48), globeMat);
    group.add(globe);
    // Inner haze shares the surface pass. Outer shell uses the same local sun.
    const halo = new THREE.Mesh(
      new THREE.SphereGeometry(RADIUS * atmosphereShellRatio, 72, 48),
      new THREE.ShaderMaterial({
        uniforms: { sun:sunUniform, enabled:daylight, spaceOptics, air },
        vertexShader: atmosphereVertex,
        fragmentShader: thinAir ? thinAtmosphere + fullGlobeLimb + `
          uniform vec3 sun;
          uniform float enabled, air;
          uniform float spaceOptics, introRim;
          varying vec3 localN, localEye;
          void main(){
            vec3 view = normalize(localEye);
            gl_FragColor = spaceOptics > .5
              ? fullGlobeLimbAt(localN*${atmosphereShellRatio.toFixed(3)}, view, sun, enabled)
              : thinAtmosphereAt(normalize(localN), view, sun, enabled);
            // Decorative sunrise warmth only during the cinematic close-up.
            float sunriseMu = dot(normalize(localN), sun);
            float edgeSun = smoothstep(.30,.84,sunriseMu);
            gl_FragColor.rgb += vec3(.66,.18,.045) * gl_FragColor.a * introRim * edgeSun;
            gl_FragColor *= air;
          }` : solarShading + `
          uniform vec3 sun;
          uniform float enabled, air;
          varying vec3 localN, eyeN, eye;
          void main(){
            float mu = dot(normalize(localN),sun);
            float path = abs(dot(normalize(eyeN),normalize(eye)));
            float day = daylightAt(mu,enabled);
            float dusk = duskAt(mu,enabled);
            vec3 sky = mix(vec3(.18,.50,.94),vec3(.86,.42,.25),.55*dusk);
            float falloff = pow(clamp(path/.213,0.,1.),3.);
            gl_FragColor = vec4(sky, air * falloff * (.065+.41*day+.095*dusk));
          }`,
        transparent: true,
        blending: THREE.AdditiveBlending,
        premultipliedAlpha: thinAir,
        side: THREE.BackSide,
        depthWrite: false,
      }),
    );
    halo.renderOrder = -1;
    group.add(halo);

    // 云层：独立球面低透明缓慢漂移，只做氛围不挡标记（depthWrite 关）；
    // 窄屏使用半分辨率云图。仅在贴图就绪时显示，交互和档位不切换云层。
    const cloud = new THREE.Mesh(
      new THREE.SphereGeometry(RADIUS * CLOUD_SHELL_RATIO, 72, 48),
      new THREE.MeshLambertMaterial({
        map: cloudShadowTexture.value, transparent: true, opacity: .64, depthWrite: false,
      }),
    );
    cloud.material.onBeforeCompile = shader => {
      shader.uniforms.sun = sunUniform;
      shader.uniforms.enabled = daylight;
      shader.uniforms.spaceOptics = spaceOptics;
      shader.vertexShader = "varying vec3 cloudNormal;\n" + shader.vertexShader.replace(
        "#include <begin_vertex>", "#include <begin_vertex>\ncloudNormal = normal;");
      shader.fragmentShader = solarShading +
        "uniform vec3 sun; uniform float enabled; uniform float spaceOptics; varying vec3 cloudNormal;\n" +
        shader.fragmentShader.replace("#include <map_fragment>", `
          float coverage = texture2D(map, vMapUv).r;
          float mu = dot(normalize(cloudNormal), sun);
          float day = daylightAt(mu+.04, enabled);
          diffuseColor.rgb *= mix(vec3(.055,.079,.13),vec3(.92,.96,1.),day);
          diffuseColor.rgb *= mix(vec3(1.),vec3(1.,.73,.51),duskAt(mu,enabled));
          {
            // Keep thin lows translucent, with denser, sunlit cloud cores.
            diffuseColor.a = opacity*smoothstep(.115,.79,coverage)*mix(.064,1.10,day);
            diffuseColor.rgb *= mix(.69,1.10,smoothstep(.18,.82,coverage));
          }
        `);
    };
    cloud.renderOrder = -2;
    cloud.visible = false;
    let lastCloudFrame = 0;
    group.add(cloud);
    const textureMs=performance.now()-texStart;
    const heat=heatPoints();
    group.add(heat.points);

    const sky=starField(mobile);
    if (spaceViewRef.current) void sky.deepen(()=>invalidate.current());
    const compactSun = mobile || size < 4096;
    onSolarSource?.("model");
    const solar=solarDisc({compact:compactSun, url:compactSun?hmiSmall:hmiLarge,
      wake:()=>invalidate.current(),source:state=>onSolarSource?.(state)});
    const solarFrame={view:observer.view,eyeKm:0,earthRadius:RADIUS,time:0,scale:5,range:66,
      offset:undefined as THREE.Vector3 | undefined};
    let captionTop = false;
    const moon=lunarBody(compactSun,()=>invalidate.current(),caps.getMaxAnisotropy());
    const aurora=polarLight(RADIUS,mobile,sunUniform,()=>invalidate.current(),label=>onAuroraStatus?.(label));
    scene.add(sky.points,solar.mesh,solar.body,moon.mesh,tour.trail.line);
    group.add(aurora.mesh);
    const skyShift=sky.uniforms.shift.value;
    halo.material.uniforms.introRim = introRim;
    let densityTarget=1;

    const markerGroup = new THREE.Group();
    const labelGroup = new THREE.Group();
    const arcGroup = new THREE.Group();
    const issGroup = new THREE.Group();
    group.add(markerGroup, labelGroup, arcGroup);
    group.add(issGroup);

    const st = {
      renderer,
      scene,
      camera,
      group,
      markerGroup,
      labelGroup,
      arcGroup,
      issGroup,
      focusAnim: null as { startX: number; startY: number; targetX: number; targetY: number; startTime: number; duration: number; startDist?: number; targetDist?: number; arcLift?: number; hold?: boolean } | null,
      inertia: null as { vx: number; vy: number } | null,
      targetDist: fitDistance(width / height),
      dragVel: { x: 0, y: 0 },
      lastMoveTime: 0,
      dragging: false,
      lastPointer: { x: 0, y: 0 },
      moved: 0,
      pointers: new Map<number, { x: number; y: number }>(),
      pinchDist: null as number | null,
      lastInteract: 0,
      // 打开时若已选中具体国家（localStorage 恢复），先保持 12 秒不动
      // （2.0 第四阶段：与聚焦后保持期一致，旧值 20 秒）
      holdUntil:
        propsRef.current.selectedId !== null && propsRef.current.selectedId !== "global"
          ? performance.now() + HOLD_AFTER_FOCUS_MS
          : 0,
      prevDetailOpen: false,
      reducedMotion:
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
      dirty: true, // 首帧必须渲染
      labelCache: new Map(),
      glowCache: new Map(),
      issSprites: null as { dot: THREE.Sprite; label: THREE.Sprite } | null,
      issLabelTex: null as THREE.CanvasTexture | null,
      labelSig: "",
      issSig: "null",
      labelsVersion: 0,
      lastLabelKey: null as {
        rotX: number; rotY: number; camZ: number; sel: string | null;
        ver: number; labVis: boolean; issVis: boolean; w: number; h: number;
        tier: QualityTier;
      } | null,
      perf: {
        frames: 0,
        windowStart: performance.now(),
        lastFps: 0,
        dprLevels:[baseDpr,baseDpr*.875,baseDpr*.75],
        dprIndex: 0,
      },
      // 2.0 第五阶段：档位状态机初始 high（先全开再按实测降级）；
      // 帧间隔环形缓冲初始为空，首个 1 秒窗口用已有样本算 fps60。
      quality: {
        tier: "high" as QualityTier,
        downStreak: 0,
        upStreak: 0,
        times: new Array<number>(60).fill(0),
        idx: 0,
        count: 0,
        lastFrameNow: performance.now(),
        history: [] as { tier: QualityTier; fps60: number; at: number }[],
      },
      cloud,
      // 地球视觉升级阶段1：Performance Debug（?perf=1 才启用，生产默认关）
      perfDebug: {
        enabled: typeof window !== "undefined" && new URLSearchParams(window.location.search).has("perf"),
        manualTier: null as QualityTier | null,
        samples: [] as number[],
        renderFrames: 0,
        action: null as { type: string; until: number } | null,
        records: [] as Record<string, unknown>[],
        panel: null as HTMLDivElement | null,
        timer: 0,
      },
      hoverSlow: false,
      selMarker: null as THREE.Sprite | null,
      raf: 0,
      // 双引擎地图：仅用户手动放大到国家级阈值时触发一次进入地图（拉远后重新武装）
      zoomIntent: 0,
      zoomTriggerArmed: true,
    };
    stateRef.current = st;

    // POLYGLOBE AI：地理叠加层（国界高亮 / 一级行政区 / 城市 / 局部高清影像）。
    // 局部高清层复用地球同一套 onBeforeCompile 着色器与 uniform（昼夜/云影/夜灯一致）。
    const geoOverlay: GeoOverlay = createGeoOverlay({
      radius: RADIUS,
      invalidate: () => invalidate.current(),
      makeDetailMaterial: (tex) => {
        const m = new THREE.MeshPhongMaterial({
          map: tex,
          specularMap: globeMat.specularMap,
          normalMap: globeMat.normalMap,
          normalScale: globeMat.normalScale?.clone(),
          shininess: globeMat.shininess,
          specular: globeMat.specular?.clone(),
          transparent: true,
          depthWrite: false,
        });
        // 局部高清层与底图共用同一套地球着色器；夜间（白天因子→0）让细节层淡出，
        // 交给夜灯/夜景贴图表现，避免白天卫星影像在夜侧形成一个亮矩形。
        // 单独 cacheKey → 独立 program（按 uv 采样方式不同不影响结果，只多一个变体）。
        m.customProgramCacheKey = () => (thinAir ? "polyglobe-globe-detail-thin" : "polyglobe-globe-detail");
        m.onBeforeCompile = function (shader) {
          globeMat.onBeforeCompile!.call(this, shader, renderer);
          shader.fragmentShader = shader.fragmentShader.replace(
            "#include <opaque_fragment>",
            "diffuseColor.a *= smoothstep(.06, .62, dayF);\n          #include <opaque_fragment>",
          );
        };
        return m;
      },
    });
    geoOverlay.setCountry(propsRef.current.geoCode ?? null);
    group.add(geoOverlay.group);
    (st as unknown as { geoOverlay: GeoOverlay }).geoOverlay = geoOverlay;
    if(initialView){
      group.rotation.set(initialView.lat*Math.PI/180,-initialView.lon*Math.PI/180,0);
      st.targetDist=camera.position.z=THREE.MathUtils.clamp(initialView.z,minZoomDist(camera.aspect),MAX_DIST);
      st.holdUntil=performance.now()+HOLD_AFTER_FOCUS_MS;
    }
    // News rotation is intentionally independent of this fixed equatorial sky.
    observer.orient(group.rotation.x,group.rotation.y,ephemeris.angle);
    newsSky.multiplyQuaternions(observer.view,precessStars(Date.now(),precession));
    sky.points.quaternion.copy(newsSky);
    if(controls) controls.current={
      disk:()=>{
        if(tour.active || opening) return;
        const rect = mount.getBoundingClientRect();
        return {x:rect.left+rect.width/2, y:rect.top+rect.height/2,
          radius:rect.height*.5*projectedEarthRadius(RADIUS,camera.position.z,camera.zoom,camera.fov)};
      },
      present:()=>{
        // View transitions suspend the next paint. Draw the new pose into the
        // resized buffer in this task, before the browser captures the result.
        if (document.hidden || !ioVisible || opening) return;
        cancelAnimationFrame(st.raf);
        window.clearTimeout(wakeTimer);
        st.dirty = true;
        animate(performance.now());
      },
      read:()=>({lat:group.rotation.x*180/Math.PI,lon:THREE.MathUtils.euclideanModulo(-group.rotation.y*180/Math.PI+180,360)-180,z:camera.position.z,cluster:clusterRef.current}),
      reset:()=>{
        st.focusAnim=null; st.inertia=null; anchor=null;
        group.rotation.set(0,0,0);
        orbitChanged = true;
        camera.position.z=st.targetDist=fitDistance(camera.aspect);
        st.lastInteract=performance.now();
        invalidate.current();
      }
    };

    // 2.0 第二阶段调试口：仅开发模式暴露，供冒烟测试读 renderer.info / perf；
    // 生产构建中 import.meta.env.DEV 为 false，分支会被 Vite 消除，不进线上包。
    if (import.meta.env.DEV) {
      (window as unknown as { __POLYGLOBE_GLOBE__?: unknown }).__POLYGLOBE_GLOBE__ = st;
    }
    // 双引擎验收辅助（仅 DEV）：把经纬度投影到页面 client 坐标，供真实鼠标点击测试使用。
    if (import.meta.env.DEV) {
      const dbg = st as unknown as Record<string, unknown>;
      dbg.projectLatLon = (lat: number, lon: number) => {
        const latR = (lat * Math.PI) / 180;
        const lonR = (lon * Math.PI) / 180;
        const p = new THREE.Vector3(
          RADIUS * Math.cos(latR) * Math.sin(lonR),
          RADIUS * Math.sin(latR),
          RADIUS * Math.cos(latR) * Math.cos(lonR),
        );
        p.applyQuaternion(group.quaternion).project(camera);
        const rect = mount.getBoundingClientRect();
        const x = rect.left + ((p.x + 1) / 2) * rect.width;
        const y = rect.top + ((1 - p.y) / 2) * rect.height;
        const localFront = new THREE.Vector3(0, 0, 1).applyQuaternion(group.quaternion.clone().invert()).dot(
          new THREE.Vector3(Math.cos(latR) * Math.sin(lonR), Math.sin(latR), Math.cos(latR) * Math.cos(lonR)),
        );
        return { x, y, front: localFront > 0.15 };
      };
      dbg.lookAtLatLon = (lat: number, lon: number, dist?: number) => {
        st.focusAnim = null;
        st.inertia = null;
        group.rotation.x = THREE.MathUtils.clamp((lat * Math.PI) / 180, -MAX_PITCH, MAX_PITCH);
        group.rotation.y = (-lon * Math.PI) / 180;
        if (dist !== undefined) {
          const d = THREE.MathUtils.clamp(dist, minZoomDist(camera.aspect), MAX_DIST);
          st.targetDist = camera.position.z = d;
        }
        st.zoomTriggerArmed = true;
        st.zoomIntent = 0;
        st.dirty = true;
        invalidate.current();
        return true;
      };
      dbg.getZoomState = () => ({
        targetDist: st.targetDist,
        cameraZ: camera.position.z,
        zoomIntent: st.zoomIntent,
        armed: st.zoomTriggerArmed,
        lat: THREE.MathUtils.radToDeg(group.rotation.x),
        lon: THREE.MathUtils.euclideanModulo(-group.rotation.y * 180 / Math.PI + 180, 360) - 180,
        paused: pausedRef.current,
      });
    }


    // Performance Debug 面板：仅 ?perf=1 启用，生产默认关闭。
    // 指标口径：FPS/帧时间来自 rAF 间隔真实采样；纹理内存为已加载纹理
    // 宽×高×4×1.33(mipmap) 估算；CPU/GPU 占用浏览器无标准 API，标不可测，
    // JS heap（Chrome performance.memory）仅作替代参考。
    let recordTimer=0;
    if (st.perfDebug.enabled) {
      const pd = st.perfDebug;
      const panel = document.createElement("div");
      panel.style.cssText = "position:fixed;left:8px;bottom:8px;z-index:9999;background:rgba(2,6,23,.88);color:#e2e8f0;font:12px/1.5 monospace;padding:10px;border-radius:8px;max-width:92vw";
      panel.innerHTML = `<b>POLYGLOBE Perf Debug</b> <span data-k="stats"></span><br/>
        档位 <button data-tier="high">高</button><button data-tier="balanced">中</button><button data-tier="low">低</button><button data-tier="auto">自动</button><br/>
        场景记录10s <button data-act="drag">手动拖动</button> <button data-act="idle">空闲</button><button data-act="rotate">旋转</button><button data-act="zoom">缩放</button><button data-act="focus">聚焦</button>
        <button data-k="export">导出JSON</button><div data-k="records"></div>
        <div>CPU/GPU占用: 不可测(无浏览器API) · JS heap见导出</div>`;
      document.body.appendChild(panel);
      pd.panel = panel;
      const statsEl = panel.querySelector('[data-k="stats"]') as HTMLElement;
      const recEl = panel.querySelector('[data-k="records"]') as HTMLElement;
      const texMemMB = () => {
        let bytes=nightUniform.value.image.width * nightUniform.value.image.height * 4/3; const seen = new Set<unknown>();
        st.scene.traverse((o) => {
          const m = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
          const mats = Array.isArray(m) ? m : m ? [m] : [];
          for (const mat of mats) for (const v of Object.values(mat as unknown as Record<string, unknown>)) {
            const img = (v as THREE.Texture)?.image as { width?: number; height?: number } | undefined;
            if (img?.width && img?.height && !seen.has(v)) { seen.add(v); bytes += img.width * img.height * ((v as THREE.Texture).format === THREE.RedFormat ? 1 : 4) * 1.33; }
          }
        });
        const hmi = solar.texture.image as HTMLImageElement | null;
        if (hmi) bytes += hmi.width*hmi.height*4*4/3;
        for (const texture of moon.textures) {
          const image = texture.image as HTMLImageElement | null;
          if (image) bytes += image.width*image.height*4*4/3;
        }
        return Math.round((bytes / 1048576) * 10) / 10;
      };
      const compute = (arr: number[]) => {
        if (!arr.length) return { fps: 0, avgMs: 0, p95Ms: 0, frames: 0 };
        const sorted = [...arr].sort((a, b) => a - b);
        const avg = arr.reduce((a, b) => a + b, 0) / arr.length;
        return { fps: Math.round((1000 / avg) * 10) / 10, avgMs: Math.round(avg * 100) / 100,
          low1: 1000 / (sorted.slice(-Math.ceil(arr.length*.01)).reduce((s,n)=>s+n,0)/Math.ceil(arr.length*.01)), longFrames:arr.filter(n=>n>50).length,
          p95Ms: Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] * 100) / 100, frames: arr.length };
      };
      panel.querySelectorAll("[data-tier]").forEach((b) => b.addEventListener("click", () => {
        const t = (b as HTMLElement).dataset.tier!;
        pd.manualTier = t === "auto" ? null : (t as QualityTier);
        if (pd.manualTier) applyTier(pd.manualTier, 0, performance.now());
        invalidate.current();
      }));
      panel.querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", () => {
        const type = (b as HTMLElement).dataset.act!;
        pd.samples = []; pd.renderFrames = 0; lastRender=0;
        if (type === "focus") {
          st.focusAnim = { startX: st.group.rotation.x, startY: st.group.rotation.y,
            targetX: 0.5, targetY: st.group.rotation.y + 2.2, startTime: performance.now(), duration: 1200 };
        }
        pd.action = { type, until: performance.now() + 10000 };
        invalidate.current();
        window.clearTimeout(recordTimer);
        recordTimer=window.setTimeout(() => {
          const rec = { tier: st.quality.tier, manual: !!pd.manualTier, scenario: type,
            ...compute(pd.samples), renderFrames: pd.renderFrames, texMemMB: texMemMB(),
            textureMs,calls:renderer.info.render.calls,
            dpr: st.renderer.getPixelRatio(), size: [mount.clientWidth, mount.clientHeight],
            deviceDpr: window.devicePixelRatio, ua: navigator.userAgent,
            jsHeapMB: (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory
              ? Math.round((performance as unknown as { memory: { usedJSHeapSize: number } }).memory.usedJSHeapSize / 1048576) : null,
            cpuGpu: "不可测", at: new Date().toISOString() };
          pd.records.push(rec);
          recEl.textContent = pd.records.map((r) => `${r.tier}/${r.scenario} ${r.fps}fps avg${r.avgMs}ms p95 ${r.p95Ms}ms`).join(" | ");
        }, 10100);
      }));
      panel.querySelector('[data-k="export"]')!.addEventListener("click", () => {
        const blob = new Blob([JSON.stringify(pd.records, null, 2)], { type: "application/json" });
        const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
        a.download = "polyglobe-perf.json"; a.click();
      });
      pd.timer = window.setInterval(() => {
        const c = compute(pd.samples.slice(-300));
        statsEl.textContent = `${st.quality.tier}${pd.manualTier ? "(手动)" : ""} ${c.fps}fps avg${c.avgMs}ms p95 ${c.p95Ms}ms 纹理~${texMemMB()}MB 生成${textureMs.toFixed(1)}ms 调用${renderer.info.render.calls} DPR${st.renderer.getPixelRatio()}`;
      }, 500);
    }

    // ---- 减速模式跟随系统变化（2.0 第四阶段，I8）----
    // 旧代码只在初始化读一次 matchMedia，用户中途在系统设置里开关减速模式
    // 要刷新才生效。现监听 change 事件：开启时立即停惯性、贴合缩放目标值，
    // 聚焦动画下一帧即跳终点（animate 里 reducedMotion 时 t=1）、自转停；
    // 关闭时恢复正常动画。卸载时解绑。
    const rmMq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onReducedMotionChange = () => {
      if (rmMq.matches && opening) finish();
      st.reducedMotion = rmMq.matches;
      if (rmMq.matches) {
        if (tour.active && clock.playing) tour.time.toggle(Date.now(),performance.now());
        st.inertia = null; // 惯性立即停，不再滑
        st.camera.position.z = st.targetDist; // 缩放立即贴合，不插值
      }
      st.dirty = true;
      invalidate.current();
    };
    rmMq.addEventListener("change", onReducedMotionChange);

    // ---- 交互：拖动 / 滚轮 / 捏合 / 点击 ----
    const el = renderer.domElement;
    el.style.touchAction = "none";
    el.style.cursor = "grab";

    // ---- 桌面悬停迷你对照：节流检测 + 300ms 停留才显示，移开/拖动/聚焦即消失 ----
    let hoverTimer: number | undefined;
    let hoverCandidate: string | null = null;
    let hoverShown: string | null = null;
    let lastHoverCheck = 0;
    const clearHover = () => {
      if (skyHint.current) skyHint.current.hidden=true;
      st.hoverSlow = false;
      window.clearTimeout(hoverTimer);
      hoverCandidate = null;
      if (hoverShown !== null) {
        hoverShown = null;
        propsRef.current.onHover?.(null);
      }
    };
    // 供聚焦 effect 打断时清悬停（聚焦动画中不显示悬停卡）
    (st as unknown as { clearHover: () => void }).clearHover = clearHover;

    // Intersect the pointer ray with the sphere, then solve pitch/yaw without roll.
    let anchor: {ray:THREE.Ray; local:THREE.Vector3}|null=null;
    const sphere=new THREE.Sphere(new THREE.Vector3(),RADIUS);
    const setAnchor=(x:number,y:number)=>{
      const rect=el.getBoundingClientRect();
      const ray=new THREE.Raycaster();
      camera.updateMatrixWorld();
      ray.setFromCamera(new THREE.Vector2((x-rect.left)*2/rect.width-1,1-(y-rect.top)*2/rect.height),camera);
      const hit=ray.ray.intersectSphere(sphere,new THREE.Vector3());
      anchor=hit?{ray:ray.ray,local:hit.applyQuaternion(group.quaternion.clone().invert())}:null;
      st.focusAnim=null; st.inertia=null;
    };
    const followAnchor=()=>{
      if(!anchor) return;
      anchor.ray.origin.copy(camera.position);
      const hit=anchor.ray.intersectSphere(sphere,new THREE.Vector3());
      if(!hit) return;
      const {local}=anchor;
      const pitch=Math.asin(THREE.MathUtils.clamp(local.y/Math.hypot(hit.y,hit.z),-1,1))-Math.atan2(hit.y,hit.z);
      const z=hit.z*Math.cos(pitch)-hit.y*Math.sin(pitch);
      const yaw=Math.atan2(hit.x,z)-Math.atan2(local.x,local.z);
      group.rotation.set(THREE.MathUtils.clamp(pitch,-MAX_PITCH,MAX_PITCH),yaw,0);
      orbitChanged = true;
    };
    const pickSky = skyPicker(camera,[
      {body:"earth", object:group, radius:RADIUS},
      {body:"moon", object:moon.mesh, radius:1},
      {body:"sun", object:solar.body, radius:1},
    ]);
    let skyPress: SkyPress | undefined;
    let earthOverview: number | undefined;
    const canPickSky = () => spaceViewRef.current && !opening && !!tour.report && !tour.pending &&
      (!tour.flight || tour.flight.held);
    const visit = (body: Body, e: PointerEvent) => {
      if (body==="earth" && !tour.active) {
        // Approach the selected patch in the existing Earth controller.
        // A second tap backs out. Neither change touches the saved news pose.
        const fit=fitDistance(camera.aspect);
        const approach=st.targetDist>=fit*.9;
        if (approach) {
          setAnchor(e.clientX,e.clientY);
          earthOverview=st.targetDist;
        }
        st.targetDist=approach ? Math.max(minZoomDist(camera.aspect),fit*.68) : earthOverview ?? fit;
        invalidate.current();
      } else {
        tour.visitBody(body);
      }
    };
    let coastUntil=0;
    const onPointerDown = (e: PointerEvent) => {
      if (st.pointers.size >= 2) return;
      // The first press during a flight is always the existing pause gesture.
      // Once paused a new tap may redirect the flight.
      const body=canPickSky() && !st.pointers.size && e.isPrimary && e.button===0
        ? pickSky(e.clientX,e.clientY,el.getBoundingClientRect(),e.pointerType!=="mouse") : undefined;
      skyPress=body ? {body,id:e.pointerId,x:e.clientX,y:e.clientY,time:e.timeStamp} : undefined;
      if (tour.active) tour.interrupt();
      anchor=null;
      invalidate.current();
      clearHover();
      st.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (st.pointers.size === 1) {
        st.dragging = true;
        st.moved = 0;
        st.lastPointer = { x: e.clientX, y: e.clientY };
        st.focusAnim = null; // 拖动/点击立即打断聚焦动画，松手不续播
        st.inertia = null; // 拖动开始即取消惯性：同一时刻只有一个旋转写入方
        st.dragVel.x = 0;
        st.dragVel.y = 0;
        st.lastMoveTime = performance.now();
        el.style.cursor = "grabbing";
      } else if (st.pointers.size === 2) {
        const [a, b] = [...st.pointers.values()];
        st.pinchDist = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
        st.dragging = false;
        st.inertia = null; // 捏合开始也取消惯性
      }
      st.lastInteract = performance.now();
      el.setPointerCapture(e.pointerId);
    };
    const onPointerMove = (e: PointerEvent) => {
      if (!st.pointers.has(e.pointerId)) return;
      st.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (st.pointers.size === 2 && st.pinchDist) {
        const [a, b] = [...st.pointers.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if(d<1) return;
        invalidate.current();
        if (tour.active) {
          tour.zoomBy(d/st.pinchDist);
          st.pinchDist = d;
          return;
        }
        setAnchor((a.x+b.x)/2,(a.y+b.y)/2);
        const ratio=st.pinchDist/d;
        // 2.0 第四阶段（I2）：捏合只改缩放目标值，实际距离由 animate 插值逼近，
        // 与滚轮走同一目标值、同一钳制；下限取 max(MIN_DIST, 窄屏 fitDistance)。
        st.zoomIntent = ratio < 0.995 ? 1 : ratio > 1.005 ? -1 : 0;
        const minD = minZoomDist(st.camera.aspect);
        st.targetDist = THREE.MathUtils.clamp(st.targetDist * ratio, minD, MAX_DIST);
        st.pinchDist = d;
        st.lastInteract = performance.now();
        st.dirty = true; // 缩放目标变了，下一帧必须渲染
        return;
      }
      if (!st.dragging) return;
      if (skyPress) {
        // Do not start rotating a tiny target away from a resting finger.
        if (Math.hypot(e.clientX-skyPress.x,e.clientY-skyPress.y)<6) return;
        skyPress=undefined;
      }
      anchor = null; // A resumed single-finger drag owns rotation during zoom settling.
      const dx = e.clientX - st.lastPointer.x;
      const dy = e.clientY - st.lastPointer.y;
      st.moved += Math.abs(dx) + Math.abs(dy);
      if (tour.active) {
        tour.drag(dx,dy,Math.min(el.clientWidth,el.clientHeight));
        st.lastPointer = {x:e.clientX,y:e.clientY};
        st.lastMoveTime = performance.now();
        return;
      }
      // 地球跟随手指：右拖 → 经度右转，下拖 → 表面向下
      const yawStep = THREE.MathUtils.clamp(dx*.005,-.12,.12);
      const oldPitch = st.group.rotation.x;
      st.group.rotation.y += yawStep;
      orbitChanged = true;
      st.group.rotation.x = THREE.MathUtils.clamp(
        st.group.rotation.x + THREE.MathUtils.clamp(dy*.005,-.12,.12),
        -MAX_PITCH,
        MAX_PITCH,
      );
      // 拖动速度跟踪（2.0 第四阶段，I1）：瞬时角速度按事件时间差换算
      // （不用“每事件固定位移”，高速甩动与低速拖动的体感才一致），
      // 按实际时间平滑，释放时作为惯性初速度。
      const nowMs = performance.now();
      const dtMove = Math.max(0.001, Math.min(0.1, (nowMs - st.lastMoveTime) / 1000));
      const blend = -Math.expm1(-dtMove / .04);
      st.dragVel.x += (yawStep / dtMove - st.dragVel.x) * blend;
      st.dragVel.y += ((st.group.rotation.x - oldPitch) / dtMove - st.dragVel.y) * blend;
      st.lastMoveTime = nowMs;
      st.lastPointer = { x: e.clientX, y: e.clientY };
      st.lastInteract = performance.now();
      invalidate.current(); // Resume after a stationary hold put the loop to sleep.
    };
    // 屏幕空间点选：标记点与标签点都参与命中，取屏幕上最近的朝向相机的国家。
    // 比射线检测标记精灵更稳：球边标记不再难点的中，且标签文字本身也可点。
    const pickChannelAt = (
      clientX: number,
      clientY: number,
      maxTol?: number,
    ): { id: string; x: number; y: number; d: number } | null => {
      const rect = el.getBoundingClientRect();
      const p = propsRef.current;
      let best: { id: string; x: number; y: number; d: number } | null = null;
      // 2.0 第四阶段（I7）：命中容差按相机距离与 DPR 自适应，不再固定 36px。
      let bestD = maxTol ?? pickTolerance(st.camera.position.z, window.devicePixelRatio || 1);
      for (const ch of p.channels) {
        if(!p.layers.markers&&!p.layers.labels) return null;
        if(clusterRef.current && ch.id!==p.selectedId && isEuropeCluster(ch.lat,ch.lon)) continue;
        // 朝向：旋转后的位置 z > 0 才朝向相机，背面不可点
        // （2.0 第二阶段：写入式复用 _tmpV1，不再每国每点 new Vector3）
        const dir = latLonToVec3Into(ch.lat, ch.lon, 1, _tmpV1).applyEuler(st.group.rotation);
        if (dir.z <= 0.03) continue;
        for (const r of [RADIUS * 1.01, RADIUS * 1.12]) {
          const v = latLonToVec3Into(ch.lat, ch.lon, r, _tmpV2).applyEuler(st.group.rotation).project(st.camera);
          const sx = rect.left + ((v.x + 1) / 2) * rect.width;
          const sy = rect.top + ((1 - v.y) / 2) * rect.height;
          const d = Math.hypot(clientX - sx, clientY - sy);
          if (d < bestD) {
            bestD = d;
            best = { id: ch.id, x: sx, y: sy, d };
          }
        }
      }
      return best;
    };
    const onHoverMove = (e: PointerEvent) => {
      if (spaceViewRef.current && e.pointerType==="mouse" && !st.pointers.size) {
        const hit=canPickSky() ? pickSky(e.clientX,e.clientY,el.getBoundingClientRect(),false) : undefined;
        const local=!tour.flight && (tour.active ? (tour.close && hit==="moon") ||
          (tour.mode==="sun" && hit==="sun") : hit==="earth");
        const close=tour.active ? tour.magnified : st.targetDist<fitDistance(camera.aspect)*.9;
        el.style.cursor=hit ? (local ? (close?"zoom-out":"zoom-in") : "pointer") : "grab";
        const hint=skyHint.current;
        if (hint) {
          hint.hidden=!hit || local;
          if (hit && !local) {
            hint.textContent=hit==="earth"?"返回地球":hit==="moon"?"飞往月球":"飞往太阳";
            hint.style.left=Math.max(6,Math.min(e.clientX+15,window.innerWidth-108))+"px";
            hint.style.top=(e.clientY<64 ? e.clientY+22 : e.clientY-43)+"px";
          }
        }
        return;
      }
      // 只做桌面鼠标悬停；触摸/笔不做长按替代（手机不触发）。
      // 拖动中、聚焦动画中不显示。悬停卡 pointer-events:none，
      // 点击仍穿透到标记，走原有 onSelect → 详情卡 → 站内阅读路径。
      if (spaceViewRef.current || e.pointerType !== "mouse" || st.dragging || st.pointers.size > 0 || st.focusAnim) {
        clearHover();
        return;
      }
      const now = performance.now();
      if (now - lastHoverCheck < 50) return; // 节流：最多每 50ms 检测一次，不每帧渲染 React
      lastHoverCheck = now;
      const hit = pickChannelAt(e.clientX, e.clientY);
      if (!hit || hit.id === "global") {
        clearHover();
        el.style.cursor = "grab";
        return;
      }
      el.style.cursor = "pointer";
      st.hoverSlow = true; // 悬停减速自转（不暂停，方便点中）
      if (hit.id === hoverShown) {
        propsRef.current.onHover?.({ id: hit.id, x: hit.x, y: hit.y });
        return;
      }
      if (hit.id === hoverCandidate) return;
      window.clearTimeout(hoverTimer);
      hoverCandidate = hit.id;
      const { id, x, y } = hit;
      hoverTimer = window.setTimeout(() => {
        if (hoverCandidate !== id || st.dragging || st.focusAnim) return;
        hoverShown = id;
        propsRef.current.onHover?.({ id, x, y });
      }, 300);
    };
    const onPointerLeave = () => {
      clearHover();
      el.style.cursor = "grab";
    };
    const onPointerUp = (e: PointerEvent) => {
      if (!st.pointers.has(e.pointerId)) return;
      const press=skyPress;
      skyPress=undefined;
      invalidate.current(); st.lastLabelKey=null;
      const wasPinch = st.pinchDist !== null;
      st.pointers.delete(e.pointerId);
      if (st.pointers.size < 2) st.pinchDist = null;
      if (wasPinch && st.pointers.size === 1) {
        // 双指变单指（I10）：恢复拖动，lastPointer 记剩余手指当前位置，
        // 避免单指继续拖的第一下 dx/dy 从旧 lastPointer 算出而跳一小段。
        // 不判点击、不启动惯性（捏合本身不是拖动释放）。
        const [p] = [...st.pointers.values()];
        st.dragging = true;
        st.moved = 6;
        st.lastPointer = { x: p.x, y: p.y };
        st.dragVel.x = 0;
        st.dragVel.y = 0;
        st.lastMoveTime = performance.now();
        st.lastInteract = performance.now();
        return;
      }
      if (press && canPickSky() && st.dragging && isSkyTap(press,e)) {
        // A moon in accelerated orbit may have moved since touch-down.
        if (tour.time.clock.playing || press.body===pickSky(e.clientX,e.clientY,el.getBoundingClientRect(),e.pointerType!=="mouse")) {
          visit(press.body,e);
        }
      }
      if (tour.active || (spaceViewRef.current && st.moved<6)) {
        st.dragging = false;
        el.style.cursor = "grab";
        return;
      }
      if (e.type!=="pointercancel" && st.dragging && st.moved < 6) {
        // 欧洲聚合簇点击：拉近展开，不选国家
        if (clusterRef.current && (propsRef.current.layers.markers||propsRef.current.layers.labels)) {
          const rect = el.getBoundingClientRect();
          const cv = latLonToVec3Into(50, 12, RADIUS * 1.05, _tmpV1)
            .applyEuler(st.group.rotation).project(st.camera);
          const cxp = rect.left + ((cv.x + 1) / 2) * rect.width;
          const cyp = rect.top + ((1 - cv.y) / 2) * rect.height;
          if (latLonToVec3(50,12,1).applyEuler(group.rotation).z>0 && cv.z < 1 && Math.hypot(e.clientX - cxp, e.clientY - cyp) < 56) {
            st.targetDist = Math.max(minZoomDist(camera.aspect),5.2);
            st.focusAnim={startX:group.rotation.x,startY:group.rotation.y,targetX:50*Math.PI/180,targetY:-12*Math.PI/180,startTime:performance.now(),duration:700};
            st.dragging = false;
            st.lastInteract = performance.now();
            return;
          }
        }
        // 点击（非拖动）判定顺序：
        // ① 先射线求交球面 → 经纬度 → 国界多边形（点击任意国家都能识别该国）；
        // ② 频道标记/标签仍可点：点击落在标记/标签上（≤24px）时优先选频道；
        //    海面点击回退到旧的“最近频道容差”命中，否则 onEmptyClick。
        const rect = el.getBoundingClientRect();
        const rc = new THREE.Raycaster();
        rc.setFromCamera(
          new THREE.Vector2(
            ((e.clientX - rect.left) / rect.width) * 2 - 1,
            -((e.clientY - rect.top) / rect.height) * 2 + 1,
          ),
          camera,
        );
        const point = rc.ray.intersectSphere(new THREE.Sphere(new THREE.Vector3(), RADIUS), new THREE.Vector3());
        let country: ReturnType<typeof lookupCountryAt> = null;
        let lat = 0, lon = 0;
        if (point) {
          const local = point.clone().applyQuaternion(group.quaternion.clone().invert());
          lat = THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(local.y / RADIUS, -1, 1)));
          lon = THREE.MathUtils.radToDeg(Math.atan2(local.x, local.z));
          country = lookupCountryAt(lat, lon);
        }
        const hit = pickChannelAt(e.clientX, e.clientY);
        const aimedMarker = !!hit && hit.d <= 24;
        if (country) {
          const cid = ISO_TO_CHANNEL[country.id];
          if (aimedMarker && hit!.id !== cid && hit!.id !== "global") {
            propsRef.current.onSelect(hit!.id);
          } else if (!spaceViewRef.current && propsRef.current.onCountryActivate) {
            // 双引擎地图：点击任意国家陆地统一进入 MapLibre，由 App 同步频道/面板
            propsRef.current.onCountryActivate({ code: country.id, name: country.name, lat, lon });
          } else if (cid && propsRef.current.channels.some((c) => c.id === cid)) {
            propsRef.current.onSelect(cid);
          } else if (propsRef.current.onCountryClick) {
            propsRef.current.onCountryClick({ code: country.id, name: country.name, lat, lon });
          } else {
            propsRef.current.onEmptyClick?.();
          }
        } else if (hit) {
          propsRef.current.onSelect(hit.id);
        } else {
          propsRef.current.onEmptyClick?.();
        }
      } else if (e.type === "pointerup" && st.dragging && st.moved >= 6 && !st.reducedMotion) {
        // 拖动惯性（2.0 第四阶段，I1）：释放速度够大才启动，峰值钳制；
        // 减速模式下不启动。惯性期间 animate 每帧刷新 lastInteract，
        // 惯性结束后再进 3 秒空闲计时，然后才恢复自转。
        const speed = Math.hypot(st.dragVel.x, st.dragVel.y);
        if (speed > INERTIA_MIN_SPEED) {
          const age = performance.now() - st.lastMoveTime;
          const k = Math.min(1, INERTIA_MAX_SPEED / speed) * THREE.MathUtils.clamp((DRAG_SETTLE_MS - age) / 80, 0, 1);
          if (speed * k > INERTIA_MIN_SPEED) {
            st.inertia = { vx: st.dragVel.x * k, vy: st.dragVel.y * k };
            coastUntil = performance.now() + 790;
          }
        }
      }
      st.dragging = false;
      el.style.cursor = "grab";
      st.lastInteract = performance.now();
    };
    const onWheel = (e: WheelEvent) => {
      if (skyHint.current) skyHint.current.hidden=true;
      e.preventDefault();
      if (!e.deltaY || st.pointers.size) return;
      const unit = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? el.clientHeight : 1;
      const ticks = THREE.MathUtils.clamp(e.deltaY * unit / 100, -2, 2);
      if (tour.active) { tour.zoomBy(Math.exp(-ticks*.12)); return; }
      st.zoomIntent = ticks < 0 ? 1 : ticks > 0 ? -1 : 0;
      setAnchor(e.clientX,e.clientY); invalidate.current();
      // 2.0 第四阶段（I2）：滚轮只改缩放目标值，实际距离由 animate 插值逼近，
      // 与捏合走同一目标值、同一钳制；下限取 max(MIN_DIST, 窄屏 fitDistance)。
      const minD = minZoomDist(st.camera.aspect);
      st.targetDist = THREE.MathUtils.clamp(
        st.targetDist * Math.exp(ticks * .08),
        minD,
        MAX_DIST,
      );
      st.lastInteract = performance.now();
      st.dirty = true; // 缩放目标变了，下一帧必须渲染
    };
    const lostPress = (e:PointerEvent) => {
      if (spaceViewRef.current && st.pointers.has(e.pointerId)) onPointerUp(e);
    };
    el.addEventListener("lostpointercapture", lostPress);
    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("pointermove", onPointerMove);
    el.addEventListener("pointermove", onHoverMove);
    el.addEventListener("pointerleave", onPointerLeave);
    el.addEventListener("pointerup", onPointerUp);
    el.addEventListener("pointercancel", onPointerUp);
    el.addEventListener("wheel", onWheel, { passive: false });

    let viewportWidth=width, viewportHeight=height;
    let resizePending=false;
    const applyViewport = () => {
      if (!resizePending) return;
      renderer.setSize(viewportWidth,viewportHeight);
      resizePending=false;
    };
    const onResize = () => {
      const w = mount.clientWidth || 800;
      const h = mount.clientHeight || 600;
      if (w === viewportWidth && h === viewportHeight) return;
      skyPress=undefined;
      earthOverview=undefined;
      if(skyHint.current) skyHint.current.hidden=true;
      viewportWidth=w;
      viewportHeight=h;
      const fitted=Math.abs(st.targetDist-fitDistance(st.camera.aspect))<.01;
      tour.resize(w,h);
      tour.homeZoom=homeLens(w,h,camera.fov);
      st.camera.aspect = w / h;
      st.camera.updateProjectionMatrix();
      // A canvas resize clears the drawing buffer. Defer it to the actual
      // render so ResizeObserver cannot expose an empty frame.
      resizePending=true;
      // 窄屏时保证圆盘宽度放得下（只拉远、不替用户拉近）；
      // 目标距离同步抬到下限之上，否则插值会把相机拉回下限以下。
      const fit = fitDistance(w / h);
      if (fitted || st.camera.position.z < minZoomDist(w/h)) st.camera.position.z = fit;
      if (fitted || st.targetDist < minZoomDist(w/h)) st.targetDist = fit;
      st.dirty = true; // 尺寸变了，下一帧必须渲染
      invalidate.current();
    };
    const resizeObserver=new ResizeObserver(onResize);
    resizeObserver.observe(mount);

    // ---- 动画循环 ----
    const timer = new THREE.Timer();
    let dx = 0, dy = 0, skyX = 0, skyY = 0, previousArrivalMs = -1;
    let arrivalPausedAt: number | undefined;
    let arrivalCanvasScale = 1;
    const shotSun = { center: new THREE.Vector2(), weight: 0, radiusScale: 1, gain: 1 };
    const realSun = ephemeris.sunEarthFixed;
    const shotLightWorld = new THREE.Vector3(.24, .96, -.12).normalize();
    const shotLight = new THREE.Vector3(), lightAxis = new THREE.Quaternion();
    const lightBlend = new THREE.Quaternion(), neutralRotation = new THREE.Quaternion();
    const inverseGlobe = new THREE.Quaternion();
    const endArrival = () => {
      if (!opening) return;
      opening = false;
      pendingMarker?.material.dispose();
      pendingMarker = undefined;
      frame = settled;
      group.visible = true;
      skyShift.set(0,0);
      sky.uniforms.aperture.value=1;
      group.scale.setScalar(1);
      camera.position.z = st.targetDist;
      camera.zoom = 1; camera.clearViewOffset(); shotSun.weight = 0; shotSun.radiusScale = 1; introRim.value = 0;
      st.lastLabelKey = null;
      for (const key of ["point","x","y","nav","left","right","canvas-scale"]) root.style.removeProperty("--arrival-"+key);
      performance.mark("earth-arrived");
      st.dirty = true;
      st.perf.windowStart = st.quality.lastFrameNow = performance.now();
      st.perf.frames = st.quality.idx = st.quality.count = 0;
      if (start < 0 || document.hidden) invalidate.current();
    };
    const onOrientation = () => { if (opening) finish(); };
    if (opening) {
      window.addEventListener("arrivalend",endArrival);
      window.addEventListener("orientationchange",onOrientation);
    }
    const advance = (now:number) => {
      if (start < 0) {
        start = now;
        st.perf.windowStart = st.quality.lastFrameNow = now;
        const box = mount.getBoundingClientRect();
        dx = innerWidth/2 - box.left - box.width/2;
        dy = innerHeight/2 - box.top - box.height/2;
        skyX=-2*dx/Math.max(1,box.width);
        skyY=2*dy/Math.max(1,box.height);
        root.dataset.arrival = "running";
        performance.mark("earth-start");
      }
      const rawElapsed = now-start;
      const elapsed = preserveArrivalBeat(previousArrivalMs,rawElapsed);
      if (elapsed < rawElapsed) start = now-elapsed;
      previousArrivalMs = elapsed;
      if (elapsed >= INTRO_MS) { finish(); return; }
      const sunrise = !!propsRef.current.layers.sun;
      frame = sunrise ? arrival(elapsed) : earthArrival(elapsed);
      group.visible = frame.surface > 0;
      group.scale.setScalar(frame.scale);
      camera.position.z = st.targetDist * frame.distance;
      const shot = sunriseShot(elapsed);
      const w = viewportWidth, h = viewportHeight;
      // Enlarge the viewport itself during the close-up to avoid a visible
      // rectangular crop from the stage's normal narrow column.
      const cover = Math.max(1, innerWidth/w, innerHeight/h);
      const canvasScale = 1 + (cover * 1.045 - 1) * (sunrise ? shot.close : frame.center);
      arrivalCanvasScale = canvasScale;
      skyShift.set(skyX*frame.center/canvasScale,skyY*frame.center/canvasScale);
      camera.zoom = (sunrise ? shot.zoom : 1) / canvasScale;
      introRim.value = shot.warmth * Number(!!propsRef.current.layers.sun);
      const r = RADIUS * frame.scale;
      const disk = projectedEarthRadius(r,camera.position.z,camera.zoom,camera.fov);
      const finalDisk = projectedEarthRadius(RADIUS,st.targetDist,1,camera.fov);
      const framing = sunriseFraming(shot,disk*canvasScale,finalDisk,camera.aspect,canvasScale);
      camera.setViewOffset(w,h,0,sunrise ? framing.shiftY*h/2 : 0,w,h);
      // The sunrise horizon is a cinematic lens shift. Keep the stellar
      // reference stable through the reveal and meet the normal lens exactly.
      skyShift.y += camera.projectionMatrix.elements[9];
      sky.uniforms.aperture.value = sunrise ? (1+.085*shot.close)/shot.zoom : 1;
      shotSun.center.set(framing.x,framing.y);
      shotSun.radiusScale = shot.sunSize / canvasScale;
      shotSun.gain = shot.introDiscGain;
      shotSun.weight = shot.cinematicSun;
      st.lastLabelKey = null;
      const css = root.style;
      css.setProperty("--arrival-x",dx*frame.center+"px");
      css.setProperty("--arrival-y",dy*frame.center+"px");
      css.setProperty("--arrival-canvas-scale",String(canvasScale));
      for (const key of ["point","nav","left","right"] as const)
        css.setProperty("--arrival-"+key,String(frame[key]));
    };
    // 标签去拥挤：每帧按朝向、画布边界、屏幕碰撞三重淡出（纯逻辑见
    // labelVisibility.ts）。朝向负责只正面显示，画布边距负责不裁切名称，
    // 与已保留标签重叠的变淡（选中除外）。旧球边淡出以圆盘半径为基准，
    // 会误杀锚点在 1.12R、投影已超圆盘半径的正面标签，手机端尤甚。
    let detail=0, region=1, lastHemisphere="", lastCheck=0;
    let lastHeatKey: GlobeChannel[] | null=null;
    let particleRatio=1, slow=0, verySlow=0, healthy=0, lastTick=-1;
    const updateLabelFacing = () => {
      // 脏检查（2.0 第二阶段）：在画布局部坐标中计算边缘与碰撞，
      // 与旋转角/相机距离/选中态/标签集版本/两组可见性/画布尺寸组成输入快照；
      // 与上次全等则整段跳过——透明度与缩放是这些输入的纯函数，无插值过渡，
      // 结果与重算完全一致。弧线脉动是时间函数，在 animate 里单独跑，不受影响。
      // The opening just wrote its CSS scale. The equivalent projected
      // extent is already known, so don't synchronously lay out the page.
      const rect = opening
        ? { width: viewportWidth*arrivalCanvasScale, height: viewportHeight*arrivalCanvasScale }
        : el.getBoundingClientRect();
      const key = {
        rotX: st.group.rotation.x,
        rotY: st.group.rotation.y,
        camZ: st.camera.position.z,
        sel: propsRef.current.selectedId,
        ver: st.labelsVersion,
        labVis: st.labelGroup.visible,
        issVis: st.issGroup.visible,
        w: rect.width,
        h: rect.height,
        tier: st.quality.tier,
      };
      const last = st.lastLabelKey;
      if (
        last !== null &&
        last.rotX === key.rotX && last.rotY === key.rotY && last.camZ === key.camZ &&
        last.sel === key.sel && last.ver === key.ver &&
        last.labVis === key.labVis && last.issVis === key.issVis &&
        last.w === key.w && last.h === key.h && last.tier === key.tier
      ) return;
      st.lastLabelKey = key;
      const pxPerUnit =
        rect.height / 2 / (Math.tan(THREE.MathUtils.degToRad(21)) * st.camera.position.z);
      type Entry = {
        s: THREE.Sprite;
        channelId?: string;
        /** hasNew 保留在 userData 供签名/未来优先级用；Low 档不再裁剪标签。 */
        hasNew?: boolean;
        facing: number;
        sx: number;
        sy: number;
        baseW: number;
        baseH: number;
      };
      const entries: Entry[] = [];
      const collect = (group: THREE.Group, visible: boolean) => {
        if (!visible) return;
        for (const child of group.children) {
          const s = child as THREE.Sprite;
          const ud = s.userData as { channelId?: string; hasNew?: boolean; lat?: number; lon?: number; baseW?: number; baseH?: number };
          if (ud.lat === undefined || ud.lon === undefined || ud.baseW === undefined || ud.baseH === undefined) continue;
          // （2.0 第二阶段：写入式复用 _tmpV1/_tmpV2；两处先后用不同临时量，无冲突）
          const facing = latLonToVec3Into(ud.lat, ud.lon, 1, _tmpV1).applyEuler(st.group.rotation).z;
          const v = _tmpV2.copy(s.position)
            .applyEuler(st.group.rotation)
            .project(st.camera);
          // Perspective compensation keeps labels readable at the limb and at close zoom.
          const worldPixels=pxPerUnit*st.camera.position.z/Math.max(.1,st.camera.position.z-facing*s.position.length());
          const scale=ud.channelId?Math.min(1,(mobile?19:24)/(ud.baseH*worldPixels)):1;
          entries.push({
            s,
            channelId: ud.channelId,
            hasNew: ud.hasNew,
            facing,
            sx: ((v.x + 1) / 2) * rect.width,
            sy: ((1 - v.y) / 2) * rect.height + (s.center.y-.5)*ud.baseH*worldPixels*scale,
            baseW: ud.baseW*scale,
            baseH: ud.baseH*scale,
          });
        }
      };
      collect(st.labelGroup, st.labelGroup.visible);
      collect(st.issGroup, st.issGroup.visible);
      // Keep the selected country first, then prioritize unread news at a similar angle.
      const selectedId = propsRef.current.selectedId;
      const score = (entry: typeof entries[number]) => entry.facing + (entry.hasNew && entry.facing >= .6 ? .12 : 0);
      entries.sort((a, b) => {
        const aSel = a.channelId === selectedId ? 1 : 0;
        const bSel = b.channelId === selectedId ? 1 : 0;
        return bSel - aSel || score(b) - score(a);
      });
      const kept: { x: number; y: number; w: number; h: number }[] = [];
      const pad = collisionPadding(rect.width);
      for (const e of entries) {
        const perspective=st.camera.position.z/Math.max(.1,st.camera.position.z-e.facing*e.s.position.length());
        const w = e.baseW * pxPerUnit * perspective;
        const h = e.baseH * pxPerUnit * perspective;
        const isSel = e.channelId !== undefined && e.channelId === selectedId;
        const major=isSel || e.hasNew || e.channelId==="__europe_cluster" || !e.channelId;
        const coverage = e.channelId === "__europe_cluster" ? 1 - region : e.s.userData.grouped ? region : 1;
        const weight = coverage * (major ? 1 : .75 + .25 * detail);
        if(weight===0){e.s.visible=false;continue;}
        const collides = kept.some(
          (k) => Math.abs(e.sx - k.x) < (w + k.w) / 2 + pad.x && Math.abs(e.sy - k.y) < (h + k.h) / 2 + pad.y,
        );
        const marginPx = Math.min(
          e.sx - w / 2,
          rect.width - (e.sx + w / 2),
          e.sy - h / 2,
          rect.height - (e.sy + h / 2),
        );
        const { opacity, visible } = labelVisibility({
          facing: e.facing,
          marginPx,
          collides,
          isSelected: isSel,
        });
        if (!collides && visible && opacity * weight > .12) kept.push({ x: e.sx, y: e.sy, w, h });
        (e.s.material as THREE.SpriteMaterial).opacity = opacity*weight*frame.labels;
        e.s.visible = visible && weight>.02;
        const k = 0.82 + 0.18 * Math.min(1, opacity);
        e.s.scale.set(e.baseW * k, e.baseH * k, 1);
      }
    };
    const focusFrom = new THREE.Vector3(), focusPoint = new THREE.Vector3();
    const focusArc = new THREE.Quaternion(), focusStep = new THREE.Quaternion();
    let cachedFocus: typeof st.focusAnim = null;
    const releaseInput = () => {
      clearHover();
      skyPress=undefined;
      st.focusAnim = st.inertia = anchor = null;
      st.dragging = false;
      st.pinchDist = null;
      st.dragVel.x = st.dragVel.y = 0;
      for (const id of st.pointers.keys()) if (el.hasPointerCapture(id)) el.releasePointerCapture(id);
      st.pointers.clear();
      el.style.cursor = "grab";
      orbitChanged = false;
    };
    // The mode switch happens in a layout effect, before ResizeObserver can
    // refit the camera for the new stage. A tour's home and a news pose differ.
    let news: NewsPose | undefined;
    let presentedSpace = spaceViewRef.current;
    switchMode.current = space => {
      if (presentedSpace === space) return;
      presentedSpace = space;
      if (opening) finish();
      const now = performance.now();
      releaseInput();
      if (space) {
        earthOverview=undefined;
        news = {
          pitch:group.rotation.x, yaw:group.rotation.y, distance:camera.position.z,
          aspect:camera.aspect, clustered:clusterRef.current, hold:Math.max(0,st.holdUntil-now),
        };
        st.targetDist=camera.position.z;
        onResize();
        // Start with a complete Earth even if news was at a regional zoom.
        st.targetDist=camera.position.z=Math.max(camera.position.z,fitDistance(camera.aspect));
        void sky.deepen(()=>invalidate.current());
      } else {
        tour.pending=undefined;
        tour.setActive(false,group,camera,Date.now());
        tour.setHomeRadius(5);
        tour.updateHomeRadius(0,true);
        clock.resumeLive();
        camera.zoom=1;
        camera.clearViewOffset();
        onResize();
        if (news) {
          group.rotation.set(news.pitch,news.yaw,0);
          st.targetDist=camera.position.z=returnDistance(news,camera.aspect,minZoomDist(camera.aspect));
          clusterRef.current=news.clustered;
          region=news.clustered ? 0 : 1;
          st.holdUntil=now+news.hold;
          news=undefined;
        }
        sky.points.quaternion.copy(newsSky);
      }
      observing=false;
      st.lastInteract=now;
      st.lastLabelKey=null;
      invalidate.current();
    };
    const animate = (time?: number) => {
      st.raf=0;
      // 双引擎地图接管期间：完全停帧（不渲染、不采样、不调度 rAF），保留场景与相机状态。
      // 返回 GLOBAL 时由 paused effect 置 dirty 并调用 invalidate 恢复。
      if (pausedRef.current) {
        st.dirty = true;
        return;
      }
      if (opening && !ready) return;
      // A resize can still arrive between the warm render and the first shot.
      if (opening && start < 0) applyViewport();
      if (opening && warmFrames > 0) {
        warmFrames--;
        st.raf = requestAnimationFrame(animate);
        return;
      }
      // THREE.Timer 必须每帧调 update() 才会推进内部时间；
      // 之前只调 getDelta() 导致 dt 恒为 0，自动旋转与聚焦动画全都不动。
      timer.update(time);
      const dt = THREE.MathUtils.clamp(timer.getDelta(), 0, .05);
      const p = propsRef.current;
      const now = performance.now();
      if (opening) advance(now);
      if (!spaceViewRef.current) tour.pending=undefined;
      const explore = !opening && spaceViewRef.current && (tour.active || !!tour.pending);
      if (explore !== tour.active || tour.pending) {
        releaseInput();
        if (explore!==tour.active) {
          if (explore) {
            st.targetDist=camera.position.z;
            observer.orient(group.rotation.x,group.rotation.y,ephemeris.angle);
          }
          tour.setActive(explore,group,camera,Date.now(),observer.view);
        }
        st.dirty = true;
        orbitChanged = false;
      }
      // 2.0 第五阶段：记录每帧间隔（未钳制，毫秒），供最近 60 帧档位判定用。
      // 注意与上面 dt 的区别：dt 钳制到 0.05 是给动画计时用的（防跳变），
      // 这里要的是真实帧间隔（无头下可达数百毫秒），不能钳制。
      // 循环停止期间（隐藏/移出视口）不采样，恢复时 startLoop 会清空缓冲。
      {
        const q = st.quality;
        const fdt = now - q.lastFrameNow;
        q.lastFrameNow = now;
        if (fdt > 0 && fdt <= 1000) {
          q.times[q.idx % 60] = fdt;
          q.idx += 1;
          if (q.count < 60) q.count += 1;
        }
      }
      // FPS 监控（2.0 第二阶段地基）+ 档位状态机（2.0 第五阶段）：
      // 1 秒滑动窗口照常计帧；档位判定用最近 60 帧平均帧率 fps60。
      // fps60 与 1 秒窗口 fps 的关系：两者都是 rAF 节奏的均值，1 秒窗口是
      // 固定 1 秒内的帧数/时间，fps60 是最近 60 帧间隔的滑动均值——帧率高时
      // 60 帧约等于 1 秒，两者几乎一致；帧率低时 60 帧覆盖的时间更长
      // （3 FPS 时约 20 秒），fps60 更平滑、滞后更大。档位判定每秒评估一次，
      // 用当时已采到的样本（不足 60 帧时按已有样本算），不等待采满 60 帧。
      // 空闲时停止采样，恢复后重置窗口。粒子独立更新时不触发主场景降档。
      if (st.perfDebug.enabled) {
        const pd = st.perfDebug;

        if (pd.action && now < pd.action.until) {
          if (pd.action.type === "rotate") { st.holdUntil=pd.action.until; st.group.rotation.y += dt * 0.03; st.dirty = true; }
          if (pd.action.type === "zoom") { st.targetDist = 6 + 2.2 * Math.sin(now / 700); st.dirty = true; }
          if (pd.action.type === "idle") { st.holdUntil = pd.action.until; }
        } else if (pd.action) pd.action = null;
      }
      {
        const perf = st.perf;
        perf.frames += 1;
        const elapsed = now - perf.windowStart;
        if (!opening && elapsed >= 1000) {
          const fps = (perf.frames * 1000) / elapsed;
          perf.lastFps = fps;
          perf.frames = 0;
          perf.windowStart = now;
          const q = st.quality;
          let fps60 = fps;
          if (q.count > 0) {
            let sum = 0;
            for (let i = 0; i < q.count; i++) sum += q.times[i];
            fps60 = 1000 / (sum / q.count);
          }
          if (!st.perfDebug.manualTier) {
            if(fps60<55 && st.perf.dprIndex<2){
              applyDpr(st.perf.dprLevels[++st.perf.dprIndex]);
            }else if(fps60>=55 && st.quality.tier==="high" && st.perf.dprIndex>0){
              if(++st.quality.upStreak>=10){applyDpr(st.perf.dprLevels[--st.perf.dprIndex]);st.quality.upStreak=0;}
            }else evaluateTier(fps60, now);
          }
          if(!st.reducedMotion && (st.dragging||st.focusAnim||(!spaceViewRef.current && p.layers.autoRotate))){
            slow=fps60<45?slow+1:0;
            verySlow=fps60<30?verySlow+1:0;
            healthy=fps60>=50?healthy+1:0;
            if(verySlow>=2) particleRatio=0;
            else if(slow>=2) particleRatio=Math.min(.5,particleRatio);
            else if(healthy>=5) particleRatio=1;
          }
        }
      }
      // The article reader can open directly from the stream without a
      // country card. Keep its rounded edges over a stationary background.
      const modalOpen = p.detailOpen || p.readerOpen;
      if (st.prevDetailOpen && !modalOpen) {
        st.holdUntil = now + HOLD_AFTER_CLOSE_MS;
      }
      st.prevDetailOpen = modalOpen;
      // 缩放平滑（2.0 第四阶段，I2）：相机距离是 animate 的唯一写入方
      // （滚轮/捏合/onResize 只改 targetDist），每帧指数插值逼近目标值；
      // 减速模式下直接贴合，不插值。误差小于 ZOOM_SNAP 时贴合，避免渐近抖动。
      const zoomDz = st.targetDist - st.camera.position.z;
      const zooming = !opening && !explore && !st.focusAnim && Math.abs(zoomDz) > ZOOM_SNAP;
      if (zooming) {
        if (st.reducedMotion) {
          st.camera.position.z = st.targetDist;
        } else {
          st.camera.position.z += THREE.MathUtils.clamp(zoomDz*(1-Math.exp(-dt*ZOOM_LERP_RATE)),-.28,.28);
          if (Math.abs(st.targetDist - st.camera.position.z) <= ZOOM_SNAP) {
            st.camera.position.z = st.targetDist;
          }
        }
      }
      if(zooming && !st.focusAnim) followAnchor();
      if(!zooming || st.focusAnim) anchor=null;
      // 欧洲聚合迟滞：拉远聚合、拉近展开。阈值随窄屏 fit 距离缩放，
      // 否则手机端初始距离（约 10）恒超写死的 7.8，聚合恒开无法展开。
      if (!spaceViewRef.current) {
        // Cluster for the final news lens before labels fade in. The opening
        // dolly must not toggle a group of markers at the end of the shot.
        const z = opening ? st.targetDist : st.camera.position.z;
        const th = clusterThresholds(viewportWidth / viewportHeight);
        const want = clusterRef.current ? z > th.off : z > th.on;
        if (want !== clusterRef.current) {
          clusterRef.current = want;
          st.lastLabelKey=null;
        }
      }
      // 聚焦动画：五次 smootherstep 缓动（起止速度与加速度都为 0，收尾更柔），
      // 时长按角距离自适应（focusDurationFor，400–1200ms，存在 anim.duration 里）。
      // 可打断：新聚焦以当前插值角度为起点重开（见聚焦 effect），
      // 拖动/点击在 pointerdown 当场取消，松手不续播。
      // 减速模式下直接跳到终点（t=1），不播旋转。
      // wasFocusing / wasInertial：本帧开始时正在聚焦/惯性滑行——即使本帧内
      // 动画刚好播完（focusAnim / inertia 置 null），终点那一帧也必须渲染出来，不能跳过。
      const wasFocusing = st.focusAnim !== null;
      const wasInertial = st.inertia !== null;
      if (st.focusAnim) {
        const anim = st.focusAnim;
        const t = st.reducedMotion ? 1 : Math.min(1, (now - anim.startTime) / anim.duration);
        const e = t * t * t * (t * (t * 6 - 15) + 10);
        if (cachedFocus !== anim) {
          const deg = 180 / Math.PI;
          latLonToVec3Into(anim.startX * deg, -anim.startY * deg, 1, focusFrom);
          latLonToVec3Into(anim.targetX * deg, -anim.targetY * deg, 1, focusPoint);
          focusArc.setFromUnitVectors(focusFrom, focusPoint);
          cachedFocus = anim;
        }
        const from = focusPoint.copy(focusFrom).applyQuaternion(focusStep.identity().slerp(focusArc, e));
        group.rotation.x=THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(from.y,-1,1)),-MAX_PITCH,MAX_PITCH);
        group.rotation.y=-Math.atan2(from.x,from.z);
        // POLYGLOBE AI：聚焦时同步插值相机距离（国家面积自适应缩放）；
        // 推近类聚焦叠加一条轻微拉远弧线（sin 曲线在两端为 0），让跨洲镜头先舒展再落位。
        if (anim.startDist !== undefined && anim.targetDist !== undefined) {
          const zd = anim.startDist + (anim.targetDist - anim.startDist) * e +
            (anim.arcLift ?? 0) * Math.sin(Math.PI * e);
          st.targetDist = zd;
          st.camera.position.z = zd;
        }
        if (t >= 1) {
          st.group.rotation.x = anim.targetX;
          st.group.rotation.y = anim.targetY;
          if (anim.targetDist !== undefined) {
            st.targetDist = anim.targetDist;
            st.camera.position.z = anim.targetDist;
          }
          st.focusAnim = null;
          // 聚焦到具体国家后保持 12 秒不动（不要刚转过去就把国家转走）；
          // 回到全球综合总览不设保持，空闲即恢复旋转
          // （2.0 第四阶段，I4：旧值 20 秒）
          if (anim.hold ?? (p.selectedId !== null && p.selectedId !== "global")) {
            st.holdUntil = now + HOLD_AFTER_FOCUS_MS;
          }
        }
      } else if (st.inertia) {
        // 拖动惯性（2.0 第四阶段，I1）：按释放速度指数衰减继续转，全部用 dt 计时。
        // 单一写入方：本分支是唯一写 rotation 的地方（聚焦/自转分支互斥），
        // 且惯性期间不启动自转；每帧刷新 lastInteract，惯性结束后再进
        // 3 秒空闲计时（自转条件里的 now - lastInteract > 3000 自然接上）。
        // 俯仰仍钳制 ±66°；速度衰减到阈值以下即停，不留尾巴。
        const inv = st.inertia;
        const decay = Math.exp(-dt * INERTIA_DECAY);
        const travel = (1 - decay) / INERTIA_DECAY;
        st.group.rotation.y += inv.vx * travel;
        st.group.rotation.x = THREE.MathUtils.clamp(
          st.group.rotation.x + inv.vy * travel,
          -MAX_PITCH,
          MAX_PITCH,
        );
        inv.vx *= decay;
        inv.vy *= decay;
        st.lastInteract = now;
        if (now>=coastUntil || Math.hypot(inv.vx, inv.vy) < INERTIA_STOP) st.inertia = null;
      } else if (
        // 自动旋转：开关开、未拖动、未聚焦动画、详情卡未打开、
        // 空闲超 3 秒，且不在聚焦/关卡后的保持期内。
        // 减速模式下不自转（2026-12-11 修）：CSS 的 animation:none 管不到 rAF。
        !spaceViewRef.current && frame.spin > 0 && p.layers.autoRotate &&
        !st.reducedMotion &&
        !st.pointers.size &&
        !modalOpen &&
        now - st.lastInteract > 3000 &&
        now > st.holdUntil
      ) {
        st.group.rotation.y += dt * frame.spin * 0.03 * (p.rotationSpeed ?? 1) * (st.hoverSlow ? 0.2 : 1);
      }
      // 双引擎地图：仅在 GLOBAL 且用户手动放大到国家级阈值（距离 ≤ 4.6）时触发一次进入。
      // 拉远回全球（>5.8）后重新武装；点击进入仍走 onCountryActivate，不依赖此路径。
      if (!spaceViewRef.current && p.onZoomNear && !opening && !explore) {
        if (st.targetDist > 5.8) st.zoomTriggerArmed = true;
        if (
          st.zoomTriggerArmed &&
          st.zoomIntent > 0 &&
          !st.focusAnim &&
          !st.inertia &&
          st.targetDist <= 4.6 &&
          camera.position.z <= 5.15
        ) {
          const frontLocal = new THREE.Vector3(0, 0, 1).applyQuaternion(group.quaternion.clone().invert());
          const lat = THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(frontLocal.y, -1, 1)));
          const lon = THREE.MathUtils.radToDeg(Math.atan2(frontLocal.x, frontLocal.z));
          const country = lookupCountryAt(lat, lon);
          if (country) {
            st.zoomTriggerArmed = false;
            st.zoomIntent = 0;
            st.targetDist = camera.position.z;
            p.onZoomNear({ code: country.id, name: country.name, lat, lon });
          }
        }
      }
      // 空闲停渲（2026-12-11 修）：只有本帧在动（聚焦/拖动/惯性/缩放插值/自转）
      // 或场景变脏（数据重建/缩放/尺寸变化）时才更新标签与弧线并渲染；
      // 静态时跳过整帧 GPU 工作。时间类状态（holdUntil、聚焦插值）
      // 在上面每帧照常推进，不受此门控影响。
      const rotating =
        !st.focusAnim &&
        !st.inertia &&
        !spaceViewRef.current && frame.spin > 0 && p.layers.autoRotate &&
        !st.reducedMotion &&
        !st.pointers.size &&
        !modalOpen &&
        now - st.lastInteract > 3000 &&
        now > st.holdUntil;
      const movingDrag = st.dragging && now - st.lastMoveTime < DRAG_SETTLE_MS;
      const wall = Date.now();
      const inSpace = !opening && spaceViewRef.current;
      if (!opening && !explore && camera.zoom !== (inSpace ? tour.homeZoom : 1)) {
        camera.zoom=inSpace ? tour.homeZoom : 1;
        camera.updateProjectionMatrix();
        st.dirty=true;
      }
      const wasPlaying = clock.playing;
      const utc = explore ? tour.resolveTime(wall,now,ephemeris,st.reducedMotion) : wall;
      if (wasPlaying && !clock.playing) st.dirty = true;
      if (!explore) ephemeris.update(utc);
      if (inSpace) lunar.update(utc,ephemeris);
      sunUniform.value.copy(realSun);
      if (opening && p.layers.sun && shotSun.weight > 0) {
        shotLight.copy(shotLightWorld).applyQuaternion(inverseGlobe.copy(group.quaternion).invert());
        lightAxis.setFromUnitVectors(realSun,shotLight);
        sunUniform.value.applyQuaternion(lightBlend.copy(neutralRotation).slerp(lightAxis,shotSun.weight));
      }
      const eyeKm = camera.position.z * earthKm / RADIUS;
      let movingTour = false;
      if (explore) {
        movingTour = tour.update(now,dt,st.reducedMotion,utc,ephemeris,lunar,camera,group,RADIUS,moon.source());
        if (tour.close || (tour.mode!=="home" && tour.mode!=="sun") || p.layers.moon) moon.load(tour.close);
        if (tour.mode==="sun") solar.load();
        sky.points.quaternion.multiplyQuaternions(tour.view, precessStars(utc,precession));
        if (tour.mode==="home" && !tour.flight) {
          tour.setActive(false,group,camera,wall);
          camera.zoom=tour.homeZoom;
          camera.updateProjectionMatrix();
          group.rotation.y=observer.earthYaw(ephemeris.angle,group.rotation.y);
          st.dirty=true;
        }
      } else if (inSpace) {
        // Enter at the current viewpoint. Dragging in this mode orbits the
        // observer. Only the real sidereal rotation advances Earth underneath.
        if (!observing || orbitChanged || wasInertial || wasFocusing) {
          observer.orient(group.rotation.x, group.rotation.y, ephemeris.angle);
        } else {
          group.rotation.y = observer.earthYaw(ephemeris.angle, group.rotation.y);
        }
        observer.update(ephemeris, eyeKm);
        sky.points.quaternion.multiplyQuaternions(observer.view, precessStars(utc,precession));
        if (p.layers.moon) moon.load();
      } else {
        if (observing) clock.resumeLive();
      }
      observing = inSpace;
      orbitChanged = false;
      aurora.setEnabled(!opening && !explore && !!p.layers.aurora && clock.live);
      const instantSky = st.reducedMotion || !inSpace;
      const resizingBodies = inSpace && !explore && tour.updateHomeRadius(dt,st.reducedMotion);
      const fadingStars = sky.expose(inSpace,dt,instantSky);
      solarFrame.eyeKm=explore ? 0 : eyeKm;
      solarFrame.offset=explore ? tour.eye : undefined;
      solarFrame.view=explore ? tour.view : observer.view;
      solarFrame.earthRadius=explore ? earthKm*tour.pose.earthScale : RADIUS;
      solarFrame.scale=explore ? tour.pose.sunScale : tour.homeRadius;
      solarFrame.range=explore ? tour.sunDistance : 66;
      solarFrame.time=now;
      const solarFade=solar.update(explore ? tour.sun : observer.sun,camera,(opening || inSpace) && (!!p.layers.sun || (explore && tour.mode==="sun")),frame.sun,dt,instantSky,skyShift,opening ? shotSun : undefined,solarFrame);
      const moonFade=moon.update(lunar,explore ? tour.view : observer.view,explore ? tour.moon : observer.moon,
        camera,inSpace && (!!p.layers.moon || (explore && tour.mode!=="sun" && tour.mode!=="home")),frame.moon,dt,
        instantSky || (!explore && !p.layers.moon),explore && tour.detailed,
        explore ? tour.pose.moonScale : tour.homeRadius,explore ? tour.moonDistance : 34);
      if (inSpace && !explore) {
        // Move only the caption, never the sky. Hysteresis avoids repeated
        // flips when either limb grazes the reserved lower-left corner.
        const behindCaption = (object:THREE.Mesh) => {
          const z = camera.position.z-object.position.z;
          if (!object.visible || z<=0) return false;
          const projection=camera.projectionMatrix.elements;
          const x=projection[0]*object.position.x/z, y=projection[5]*object.position.y/z;
          const r=object.scale.x/z;
          const right=2*Math.min(viewportWidth-16,312+(captionTop?28:0))/viewportWidth-1;
          const top=2*(captionTop?170:145)/viewportHeight-1;
          return x-projection[0]*r<right && x+projection[0]*r>-1 &&
            y-projection[5]*r<top && y+projection[5]*r>-1;
        };
        captionTop=behindCaption(solar.body)||behindCaption(moon.mesh);
        tour.reportHome?.(wall,captionTop);
      }
      const auroraActive=aurora.update(wall,dt,st.reducedMotion,frame.aurora,modalOpen);
      const density=sky.uniforms.density;
      const changingSky=density.value!==densityTarget;
      density.value=st.reducedMotion?densityTarget:density.value+THREE.MathUtils.clamp(densityTarget-density.value,-dt,dt);
      const active = resizingBodies || fadingStars || movingTour || (inSpace && clock.playing) || solarFade || moonFade || auroraActive || changingSky || opening || wasFocusing || wasInertial || movingDrag || rotating || zooming;
      const targetRegion=clusterRef.current?0:1;
      const targetDetail=camera.position.z<5.5 || (p.selectedId && p.selectedId!=="global")?1:0;
      const fading=region!==targetRegion || detail!==targetDetail;
      if(fading){
        const step=st.reducedMotion?1:dt/.28;
        region+=THREE.MathUtils.clamp(targetRegion-region,-step,step);
        detail+=THREE.MathUtils.clamp(targetDetail-detail,-step,step);
        st.lastLabelKey=null;
      }
      const showHeat = p.layers.particles && !st.reducedMotion && particleRatio > 0;
      // Share the low-frequency idle wake-up. Dragging and auto-rotation
      // already drive the curtain at the globe's normal frame rate.
      const ambientMotion = (showHeat && !st.pointers.size && !modalOpen) || aurora.moving;
      const tick=Math.floor(now/40);
      if (active || fading || st.dirty || (ambientMotion && lastTick!==tick)) {
        applyViewport();
        if (frame.labels > 0) updateLabelFacing();
        else for (const label of labelGroup.children) label.visible=false;
        // 弧线微动：减速模式下固定 0.3 不脉动。
        // （2.0 第二阶段：弧线已合批为一条 LineSegments，单材质整体脉动；
        // 原先 33 条线逐条相位错开的波浪效果改为同步脉动，见弧线 effect。）
        // 2.0 第五阶段：Low 档弧线隐藏时不写 opacity（组不可见，写了也白写）。
        const arcLine = st.arcGroup.visible
          ? (st.arcGroup.children[0] as THREE.LineSegments | undefined)
          : undefined;
        if (arcLine) {
          const mat = arcLine.material as THREE.LineBasicMaterial;
          mat.opacity=detail*frame.markers*(st.reducedMotion?.3:.25+.10*Math.sin(now/700));
          arcLine.visible=detail>.01;
        }

        spaceOptics.value = +inSpace;

        sky.uniforms.gain.value=.13+.87*frame.stars;
        sky.uniforms.dpr.value=renderer.getPixelRatio();
        if (cloud.visible && !st.reducedMotion) {
          // Resume without jumping across time spent idle or in a background tab.
          if (lastCloudFrame) cloud.material.map!.offset.x += Math.min(now - lastCloudFrame, 100) * .0000006;
          lastCloudFrame = now;
        }
        cloudOffset.value = cloud.material.map?.offset.x ?? 0;
        reveal.value=frame.surface;
        air.value=frame.air;
        cloudGain.value=frame.clouds;
        nightGain.value=frame.lights;
        cloud.material.opacity=.64*frame.clouds;
        daylight.value=+p.layers.daylight*frame.sun;
        if (st.issSprites) st.issSprites.dot.material.opacity=frame.markers;
        dir.position.copy(sunUniform.value);
        dir.intensity=daylight.value*.95;
        const heatKey=p.layers.particles?p.channels:null;
        if(heatKey!==lastHeatKey){
          lastHeatKey=heatKey;
          if(heatKey) heat.rebuild(p.channels,mobile);
        }
        heat.tick(now,showHeat?particleRatio*frame.markers:0,!!(st.focusAnim||st.hoverSlow||modalOpen||targetDetail),renderer.getPixelRatio());
        lastTick=tick;
        // 近景（拉近到国家/省域尺度）时，远景用的频道光点标记会放大成色块并遮挡
        // 国界/省名，按相机距离渐隐，交给国界高亮 + 地名标签表达选中态。
        const markerNearFade = st.reducedMotion ? 1 : THREE.MathUtils.smoothstep(st.camera.position.length(), 3.05, 4.4);
        for(const child of markerGroup.children){
          const sprite=child as THREE.Sprite;
          const id=sprite.userData.channelId;
          const selected=observers.current.highlight?.includes(id) || (id==="__europe_cluster" && p.channels.some(c=>observers.current.highlight?.includes(c.id)&&isEuropeCluster(c.lat,c.lon)));
          const facing=_tmpV1.copy(sprite.position).normalize().applyEuler(group.rotation).z;
          const opacity=id==="__europe_cluster"?1-region:sprite.userData.grouped?region:1;
          sprite.userData.alpha??=sprite.material.opacity;
          sprite.material.opacity=frame.markers*opacity*sprite.userData.alpha*markerNearFade;
          sprite.visible=frame.markers>0 && facing>0 && opacity>.02 && markerNearFade>.02;
          sprite.material.color.setScalar(selected?2.2:1);
          if(sprite.userData.size) sprite.scale.setScalar(sprite.userData.size*(selected?1.65:1));
        }
        if(!inSpace && observers.current.onHemisphere && (!active||now-lastCheck>120)){
          lastCheck=now;
          const ids=p.channels.filter(c=>c.id!=="global" && latLonToVec3Into(c.lat,c.lon,1,_tmpV1).applyEuler(group.rotation).z>0).map(c=>c.id);
          if(ids.join()!==lastHemisphere){lastHemisphere=ids.join();observers.current.onHemisphere(ids);}
        }
        // 选中标记呼吸脉动
        if (st.selMarker && !st.reducedMotion) {
          const bs = 0.24 + 0.035 * Math.sin(now / 420);
          st.selMarker.scale.set(bs, bs, 1);
        }
        geoOverlay.update(st.camera, group.quaternion, now, viewportWidth, viewportHeight);
        st.renderer.render(st.scene, st.camera);
        if(st.perfDebug.enabled){
          const pd=st.perfDebug;
          if(lastRender && now>lastRender) pd.samples.push(now-lastRender);
          if(pd.samples.length>3000) pd.samples.shift();
          lastRender=now;
          pd.renderFrames++;
        }
        st.dirty=false;
      }
      if(active || fading || (st.perfDebug.action && ["rotate","zoom"].includes(st.perfDebug.action.type))){
        if (!st.raf) st.raf=requestAnimationFrame(animate);
      }else{
        if(!ambientMotion) lastRender=0;
        const resume=!spaceViewRef.current && p.layers.autoRotate && !st.reducedMotion && !modalOpen && !st.pointers.size;
        const delay=resume?Math.max(1,st.lastInteract+3001-now,st.holdUntil+1-now):Infinity;
        // A full minute of sidereal motion is visible at close zoom. Reuse
        // the idle timer, without keeping rAF or any network request alive.
        const sidereal = inSpace && clock.live && !modalOpen;
        // In reduced motion, keep the home UTC readout accurate without an
        // animation loop. The destination readouts also display seconds.
        const cadence = explore ? 750 : st.reducedMotion ? 60000-wall%60000 : 1000;
        if(ambientMotion || resume || sidereal) wakeTimer=window.setTimeout(startLoop,
          Math.min(delay, ambientMotion ? Math.max(1,40-now%40) : Infinity, sidereal ? cadence : Infinity));
      }
    };
    // 自适应像素比应用（2.0 第二阶段）：改像素比后必须 setSize 才会生效。
    const applyDpr = (level: number) => {
      const w = mount.clientWidth || 800;
      const h = mount.clientHeight || 600;
      st.renderer.setPixelRatio(level);
      st.renderer.setSize(w, h);
      st.dirty = true;
    };

    // 档位应用（2.0 第五阶段）：切换档位时一次性应用该档的全部降级项。
    // 顺序与档位内容严格按审计 §5.4 的表（见文件顶部 TIER_* 注释）：
    //   DPR：High → ladder 首档（min(DPR,2)），Balanced → ladder 第二档（1.5，
    //     ladder 只有 [1] 的设备上取末档 1），Low → 末档（1）。沿用第二阶段的
    //     setPixelRatio + setSize + dirty 机制，切换本身不引起画面跳变
    //     （宽高不变，只换 backing store 分辨率）。
    //   弧线：Low 档只改 arcGroup.visible，不销毁合批后的 LineSegments；
    //     恢复时只改回可见性，几何体/材质原样复用。
    //   星空：仅渐隐暗星，保留固定的亮星参考点。
    //   标签：Low 档不裁剪（手机端标签专项）——33 个精灵开销可忽略，
    //     裁剪只会让国家名成片消失；这里只让脏检查失效重算一次。
    //   玻璃 live：引擎只暴露布尔 live，没有“暂停”/“隔帧”参数（见第二阶段
    //     报告 §3.8 与 glass-layer.tsx：live 每帧约 12ms 读一次，非 live 至多
    //     每 120ms 读一次）。所以本阶段能做到的 ladder 只有两档：
    //     High/Balanced → live（Balanced 的“隔帧重绘”做不到，引擎不支持；
    //     高刷屏上 live 本身已是隔帧读，见引擎注释），Low → 非 live
    //     （120ms 节奏——不是完全暂停，详情卡打开时静态快照也做不到，
    //     引擎没有只快照一次的模式；如实记为“降到 120ms 节奏”）。
    //     联动走可选回调 onQualityTier，App 层决定两处 GlassCard 的 live；
    //     不传回调时 Globe 只做内部三档。
    // 档位切换本身不碰交互逻辑：惯性、缩放平滑、聚焦时长、保持期全部不动；
    // 全部动画仍用 dt 计时。
    const TIER_ORDER: QualityTier[] = ["high", "balanced", "low"];
    const applyTier = (tier: QualityTier, fps60: number, nowMs: number) => {
      const q = st.quality;
      if (q.tier === tier && !st.perfDebug.manualTier) return;
      q.tier = tier;
      q.downStreak = 0;
      q.upStreak = 0;
      q.history.push({ tier, fps60: Math.round(fps60 * 10) / 10, at: Math.round(nowMs) });
      if (q.history.length > 20) q.history.shift();
      const dprIdx =
        tier === "high"
          ? 0
          : tier === "balanced"
            ? Math.min(1, st.perf.dprLevels.length - 1)
            : st.perf.dprLevels.length - 1;
      if ((st.perfDebug.manualTier || tier==="high" || dprIdx>st.perf.dprIndex) && dprIdx !== st.perf.dprIndex) {
        st.perf.dprIndex = dprIdx;
        applyDpr(st.perf.dprLevels[dprIdx]);
      }
      st.arcGroup.visible = propsRef.current.layers.arcs && tier !== "low";
      densityTarget=tier==="low"?.43:tier==="balanced"?.75:1;
      st.lastLabelKey = null; // 档位变了，标签必须重算一次
      st.dirty = true; // 档位切换后立即渲染一帧，降级效果不拖到下一轮
      propsRef.current.onQualityTier?.(tier);
    };

    // 档位状态机（2.0 第五阶段）：按 fps60 所在的档位区间决定目标档，
    // 降档快（连续 3 秒）、升档慢（连续 10 秒），每次只升/降一档，
    // 避免反复横跳。区间：≥55 → High；30–55 → Balanced；<30 → Low。
    // High→Low 需要两次降档（约 6 秒），不是一次跳两档——这是有意的
    // hysteresis：中间 Balanced 档先降 DPR，给设备一次喘息机会。
    const evaluateTier = (fps60: number, nowMs: number) => {
      const q = st.quality;
      const desired: QualityTier =
        fps60 >= TIER_FPS_HIGH ? "high" : fps60 >= TIER_FPS_LOW ? "balanced" : "low";
      const cur = TIER_ORDER.indexOf(q.tier);
      const want = TIER_ORDER.indexOf(desired);
      if (want > cur) {
        q.downStreak += 1;
        q.upStreak = 0;
        if (q.downStreak >= TIER_DOWN_STREAK) applyTier(TIER_ORDER[cur + 1], fps60, nowMs);
      } else if (want < cur) {
        q.upStreak += 1;
        q.downStreak = 0;
        if (q.upStreak >= TIER_UP_STREAK) applyTier(TIER_ORDER[cur - 1], fps60, nowMs);
      } else {
        q.downStreak = 0;
        q.upStreak = 0;
      }
    };

    // ---- 可见性降频（2.0 第二阶段）：页面隐藏或画布移出视口时停 rAF ----
    // document.hidden → 停循环；恢复时 THREE.Timer 的 dt 已钳制 0.05，不会跳变；
    // 进行中的聚焦动画按墙钟计时，隐藏期间会自然播完（恢复时直接落到终点，不跳变）。
    // IntersectionObserver 覆盖“画布被滚出视口”的情况；抽屉/弹窗遮挡不在 IO
    // 检测范围内，但详情卡打开时自转已停、dirty 门控已跳过渲染，见 animate。
    let ioVisible=true, wakeTimer=0, lastRender=0;
    const startLoop = () => {
      if (!ioVisible || document.hidden || st.raf!==0) return;
      if (opening && arrivalPausedAt !== undefined) {
        start += performance.now() - arrivalPausedAt;
        arrivalPausedAt = undefined;
      }
      window.clearTimeout(wakeTimer);
      st.perf.frames = 0;
      st.perf.windowStart = performance.now();
      // 2.0 第五阶段：恢复时清空 60 帧采样缓冲与升降档计数——停表期间
      // 没有采样，旧样本（停表前的帧间隔）不能用来判恢复后的档位；
      // 档位本身（tier）保留，不重置（已降的档不因一次隐藏就回升）。
      st.quality.times.fill(0);
      st.quality.idx = 0;
      st.quality.count = 0;
      st.quality.lastFrameNow = performance.now();
      st.quality.downStreak = 0;
      st.quality.upStreak = 0;
      st.dirty = true; // 恢复后立即渲染一帧
      st.raf=requestAnimationFrame(animate);
    };
    const stopLoop = () => {
      if (opening && start >= 0) arrivalPausedAt ??= performance.now();
      tour.pauseClock();
      window.clearTimeout(wakeTimer);
      lastRender=0;
      cancelAnimationFrame(st.raf);
      st.raf = 0;
    };
    const onVisibilityChange = () => {
      if (document.hidden) {
        if (tour.active && clock.playing) tour.time.toggle(Date.now(),performance.now());
        stopLoop();
      }
      else if (ioVisible) startLoop();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    const io = new IntersectionObserver(
      (entries) => {
        ioVisible = entries[0]?.isIntersecting ?? true;
        if (ioVisible) {
          if (!document.hidden) startLoop();
        } else {
          stopLoop();
        }
      },
      { threshold: 0 },
    );
    io.observe(mount);
    invalidate.current=()=>{st.dirty=true;startLoop();};
    startLoop();
    const failAsset = () => { if (!disposed && opening) finish(); };
    const nightReady = (mask: THREE.DataTexture) => {
      mask.anisotropy = Math.min(4,caps.getMaxAnisotropy());
      nightUniform.value.dispose();
      nightUniform.value = mask;
      assetReady('night');
    };
    const loadCompactNight = () => loadMask(nightUrl,2048,nightReady,failAsset);
    let cancelNight = size >= 4096
      ? loadMask(nightLarge,4096,nightReady,()=>{ if (!disposed) cancelNight=loadCompactNight(); })
      : loadCompactNight();
    const cancelCloud = loadMask(mobile ? compactCloudsUrl : cloudsUrl, mobile ? 768 : 1536, mask => {
      cloud.material.map?.dispose();
      cloud.material.map = mask;
      cloudShadowTexture.value = mask;
      cloud.visible = true;
      assetReady('cloud');
    },failAsset);
    const mapLoader = globeMat.map instanceof THREE.CanvasTexture
      ? tryBlueMarble(globeMat.map, size, () => {
          // Only raise ambient light after the sRGB image replaces the fallback.
          ambient.intensity = 3.6;
          assetReady('surface');
        },failAsset)
      : undefined;

    return () => {
      disposed = true;
      moon.dispose();
      solar.dispose();
      aurora.dispose();
      pendingMarker?.material.dispose();
      window.removeEventListener("arrivalend",endArrival);
      window.removeEventListener("orientationchange",onOrientation);
      switchMode.current = null;
      sky.dispose();
      mapLoader?.dispose();
      cancelNight();
      cancelCloud?.();
      stopLoop();
      window.clearInterval(sunTimer);
      window.clearTimeout(recordTimer);
      invalidate.current=()=>{};
      if(controls) controls.current=null;
      // 2.0 第二阶段：断开可见性监听（否则卸载后回调仍会调 startLoop）
      io.disconnect();
      if (st.perfDebug.panel) { window.clearInterval(st.perfDebug.timer); st.perfDebug.panel.remove(); }
      document.removeEventListener("visibilitychange", onVisibilityChange);
      // 2.0 第四阶段：解绑减速模式 change 监听
      rmMq.removeEventListener("change", onReducedMotionChange);
      if (import.meta.env.DEV) {
        const w = window as unknown as { __POLYGLOBE_GLOBE__?: unknown };
        if (w.__POLYGLOBE_GLOBE__ === st) delete w.__POLYGLOBE_GLOBE__;
      }
      resizeObserver.disconnect();
      window.clearTimeout(hoverTimer);
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("lostpointercapture", lostPress);
      el.removeEventListener("pointermove", onPointerMove);
      el.removeEventListener("pointermove", onHoverMove);
      el.removeEventListener("pointerleave", onPointerLeave);
      el.removeEventListener("pointerup", onPointerUp);
      el.removeEventListener("pointercancel", onPointerUp);
      el.removeEventListener("wheel", onWheel);
      // R-11：卸载时释放全部 Three.js 资源——旧代码只 dispose 了
      // renderer，场景里的几何体/材质/纹理（地球贴图、星空、光晕、
      // 标记/标签/弧线）全留在 GPU 内存里；反复挂载会越积越多。
      scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.geometry) mesh.geometry.dispose();
        const mats = Array.isArray(mesh.material)
          ? mesh.material
          : mesh.material
            ? [mesh.material]
            : [];
        for (const mat of mats) {
          const m = mat as THREE.MeshBasicMaterial & {
            map?: THREE.Texture | null;
          };
          m.map?.dispose();
          mat.dispose();
        }
        const points = obj as THREE.Points;
        if (points.isPoints && points.geometry) points.geometry.dispose();
        const sprite = obj as THREE.Sprite;
        if (sprite.isSprite) {
          (sprite.material.map as THREE.Texture | null)?.dispose();
          sprite.material.dispose();
        }
      });
      timer.dispose();
      renderer.dispose();
      renderer.domElement.remove();
      // 2.0 第二阶段：缓存纹理中未挂在场景上的（理论上不应有，逐出时已 dispose）
      // 在此统一释放；Texture.dispose() 多次调用是安全的（只重复派发事件）。
      nightUniform.value.dispose();
      terrain.dispose();
      globeMat.specularMap?.dispose();
      st.labelCache.forEach((t) => t.dispose());
      st.glowCache.forEach((t) => t.dispose());
      st.issLabelTex?.dispose();
      geoOverlay.dispose();
      stateRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- 标记 / 标签随频道数据重建 ----
  // （2.0 第二阶段：纹理缓存——辉光按颜色常驻缓存；标签按 `${id}|${name}|选中态`
  // 缓存，5 分钟轮询只重建变化的，失效的逐出并 dispose。缓存拥有 map 的生命周期，
  // 重建精灵时只 dispose 材质、不碰 map，否则共享纹理会被误删致黑块。
  // “全球综合”不画标签：直接跳过建纹理，不再建完又 dispose。）
  useEffect(()=>{invalidate.current();},[channels,selectedId,layers,iss,focus,detailOpen,readerOpen,rotationSpeed,highlight,onHemisphere,spaceView]);
  useEffect(() => {
    const st = stateRef.current;
    if (!st) return;
    st.dirty = true;
    st.markerGroup.visible = layers.markers;
    st.labelGroup.visible = layers.labels;
    st.lastLabelKey = null;
    // A new array from a UI update must not dispose the prewarmed sprite program.
    const sig = JSON.stringify([selectedId, layers.rates, channels.map(c =>
      [c.id, c.name, c.lat, c.lon, c.hasNew, c.heat, c.band])]);
    if (sig === st.labelSig) return;
    st.labelSig = sig;
    st.labelsVersion++;
    const getGlow = (color: string): THREE.CanvasTexture => {
      let t = st.glowCache.get(color);
      if (!t) {
        t = makeGlowTexture(color);
        st.glowCache.set(color, t);
      }
      return t;
    };
    const dotTex = getGlow("#7dd3fc");
    const newTex = getGlow("#f0abfc");
    const selTex = getGlow("#facc15");
    // 清理旧的：只 dispose 精灵材质，map 归缓存所有，不在此释放。
    for (const child of [...st.markerGroup.children, ...st.labelGroup.children]) {
      const sprite = child as THREE.Sprite;
      sprite.material.dispose();
    }
    st.markerGroup.clear();
    st.labelGroup.clear();
    const neededLabelKeys = new Set<string>();
    const getLabelTex = (ch: GlobeChannel, isSel: boolean): THREE.CanvasTexture => {
      const key = `${ch.id}|${ch.name}|${isSel ? "sel" : "norm"}`;
      neededLabelKeys.add(key);
      let t = st.labelCache.get(key);
      if (!t) {
        t = makeLabelTexture(ch.name, isSel);
        st.labelCache.set(key, t);
      }
      return t;
    };
    st.selMarker = null;
    const europe = channels.filter((c) => isEuropeCluster(c.lat, c.lon));
    if (europe.length > 1) {
      const cpos = latLonToVec3(50, 12, RADIUS * 1.03);
      const cluster = new THREE.Sprite(
        new THREE.SpriteMaterial({ map: dotTex, transparent: true, opacity: 0.9, depthTest: true }),
      );
      cluster.position.copy(cpos);
      cluster.scale.set(0.42, 0.42, 1);
      cluster.userData = { channelId: "__europe_cluster" };
      st.markerGroup.add(cluster);
      const ctex = getLabelTex({id:"__europe_cluster",name:`欧洲 · ${europe.length}`,lat:50,lon:12,hasNew:false},false);
      const clabel = new THREE.Sprite(
        new THREE.SpriteMaterial({ map: ctex, transparent: true, depthTest: true }),
      );
      clabel.position.copy(latLonToVec3(50, 12, RADIUS * 1.14));
      const chH = 0.15;
      clabel.scale.set(chH * (ctex.image.width / 64), chH, 1);
      clabel.userData = { channelId: "__europe_cluster", hasNew: false, lat: 50, lon: 12, baseW: chH * (ctex.image.width / 64), baseH: chH };
      st.labelGroup.add(clabel);
    }
    for (const ch of channels) {
      const grouped=europe.length>1 && ch.id!==selectedId && isEuropeCluster(ch.lat,ch.lon);
      const pos = latLonToVec3(ch.lat, ch.lon, RADIUS * 1.01);
      const isSel = ch.id === selectedId;
      // 标记三级：选中（金、放大呼吸）/ 有新闻（亮）/ 无新闻（暗）；
      // 大小按热度分档封顶 0.17，避免大国标记盖住邻国。
      const heat = ch.heat ?? 10;
      const noNews = heat <= 0;
      const marker = new THREE.Sprite(
        new THREE.SpriteMaterial({
          map: layers.rates ? getGlow(bands[ch.band??3][1]) : isSel ? selTex : ch.hasNew ? newTex : dotTex,
          transparent: true,
          opacity: isSel ? 1 : noNews ? 0.35 : 0.95,
          depthTest: true,
        }),
      );
      marker.position.copy(pos);
      const s = isSel ? 0.24 : noNews ? 0.09 : Math.min(0.17, 0.11 + heat * 0.004);
      marker.scale.set(s, s, 1);
      if (isSel) st.selMarker = marker;
      marker.userData = { channelId: ch.id, size:s, grouped };
      st.markerGroup.add(marker);
      // NEW 光晕
      if (ch.hasNew && !isSel && !layers.rates) {
        const haloM = new THREE.Sprite(
          new THREE.SpriteMaterial({ map: newTex, transparent: true, opacity: 0.5, depthTest: true }),
        );
        haloM.position.copy(pos);
        haloM.scale.set(0.34, 0.34, 1);
        haloM.userData = { channelId: ch.id, grouped };
        st.markerGroup.add(haloM);
      }
      // “全球综合”不是国家，位置（22°N, 60°E）正落在欧亚标签密集区：
      // 不在球面上画它的标签，避免参与拥挤；标记保留可点，频道列表里仍可选。
      // （2.0 第二阶段：直接不建纹理，原先建完又 dispose 是每轮一次的浪费。）
      if (ch.id === "global") continue;
      const labelTex = getLabelTex(ch, isSel);
      const label = new THREE.Sprite(
        new THREE.SpriteMaterial({ map: labelTex, transparent: true, depthTest: true }),
      );
      const lp = latLonToVec3(ch.lat, ch.lon, RADIUS * 1.12);
      label.position.copy(lp);
      label.center.y=-.03;
      // 标签世界尺寸：高约 0.15（相对直径 4 的地球），宽按画布比例换算。
      // 亚洲密集区（纬度 5–55、经度 60–145：哈萨克斯坦/蒙古/伊朗/巴基斯坦/
      // 沙特/印度/泰国/越南等）标签再小一档（0.12），给碰撞淡出留出空间；
      // 选中频道不受影响。
      const inAsiaDense = ch.lat >= 5 && ch.lat <= 55 && ch.lon >= 60 && ch.lon <= 145;
      // 欧洲密集区同理小一档（2026-12-18 复核：英法德波兰等在初始距离
      // 仍互相碰撞），给碰撞隐藏留出空间，选中不受影响。
      const labelH = (inAsiaDense || isEuropeCluster(ch.lat, ch.lon)) && !isSel ? 0.12 : 0.15;
      const aspect = labelTex.image.width / 64;
      const baseW = labelH * aspect;
      const baseH = labelH;
      label.scale.set(baseW, baseH, 1);
      // 逐帧朝向淡出用的数据（2.0 第五阶段：hasNew 供签名用；不进纹理缓存 key，缓存 key 仍是 id|name|选中态）。
      label.userData = { grouped, channelId: ch.id, hasNew: ch.hasNew, lat: ch.lat, lon: ch.lon, baseW, baseH };
      st.labelGroup.add(label);
    }
    // 逐出本轮不再需要的标签纹理（频道删除/改名/选中态翻转后旧 key 失效）
    for (const [key, tex] of [...st.labelCache.entries()]) {
      if (!neededLabelKeys.has(key)) {
        tex.dispose();
        st.labelCache.delete(key);
      }
    }
  }, [channels, selectedId, layers.markers, layers.labels,layers.rates]);

  // ---- 弧线：选中国家连向其他国家 ----
  // （2.0 第二阶段：33 条独立 Line 合批为一条 LineSegments + 一个材质，
  // Draw Calls 从约 106 降到约 74。代价：原先 33 条线逐条相位错开的波浪脉动
  // 改为整体同步脉动（见 animate）；选中切换时重建一次即可。）
  useEffect(() => {
    const st = stateRef.current;
    if (!st) return;
    st.dirty = true; // 场景重建，下一帧必须渲染
    for (const child of [...st.arcGroup.children]) {
      const line = child as THREE.LineSegments;
      line.geometry.dispose();
      (line.material as THREE.Material).dispose();
    }
    st.arcGroup.clear();
    // 2.0 第五阶段：弧线可见性由图层开关与档位共同决定——Low 档隐藏弧线
    // （只改可见性，不销毁合批后的 LineSegments；档位恢复时 applyTier 改回）。
    // 弧线 effect 重建时也要按当前档位算，否则重建会把 Low 档的隐藏顶掉。
    st.arcGroup.visible = layers.arcs && st.quality.tier !== "low";
    if (!layers.arcs || !selectedId) return;
    const from = channels.find((c) => c.id === selectedId);
    if (!from) return;
    const a = latLonToVec3(from.lat, from.lon, RADIUS * 1.01);
    const positions: number[] = [];
    for (const ch of channels) {
      if (ch.id === selectedId) continue;
      const b = latLonToVec3(ch.lat, ch.lon, RADIUS * 1.01);
      const mid = a.clone().add(b).multiplyScalar(0.5).normalize().multiplyScalar(RADIUS * 1.35);
      const curve = new THREE.QuadraticBezierCurve3(a, mid, b);
      const pts = curve.getPoints(40);
      for (let i = 0; i < pts.length - 1; i++) {
        positions.push(pts[i].x, pts[i].y, pts[i].z, pts[i + 1].x, pts[i + 1].y, pts[i + 1].z);
      }
    }
    if (positions.length === 0) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    st.arcGroup.add(
      new THREE.LineSegments(
        geo,
        new THREE.LineBasicMaterial({ color: 0x67e8f9, transparent: true, opacity: 0.3 }),
      ),
    );
  }, [channels, selectedId, layers.arcs]);

  // ---- ISS 标记 ----
  // （2.0 第二阶段：辉光与“ISS”标签纹理只建一次，精灵只建一次；
  // 10 秒轮询位置不变时（重复对象）直接返回，零工作；位置变了只改 position，
  // 可见性变了只改 group.visible。精灵保留在组里，iss 短暂为 null 时不销毁，
  // 回来时直接复用。）
  useEffect(() => {
    const st = stateRef.current;
    if (!st) return;
    const sig = iss ? `${iss.lat.toFixed(4)},${iss.lon.toFixed(4)}` : "null";
    const vis = layers.iss && !!iss;
    const visChanged = vis !== st.issGroup.visible;
    if (sig === st.issSig && !visChanged && st.issSprites) return;
    const posChanged = sig !== st.issSig;
    st.issSig = sig;
    st.issGroup.visible = vis;
    if (!vis) return;
    if (posChanged || visChanged) {
      st.dirty = true; // 位置/可见性变了，下一帧必须渲染
      if (posChanged) st.labelsVersion++; // ISS 标签位置变了，updateLabelFacing 必须重算
    }
    let sprites = st.issSprites;
    if (!sprites) {
      let glow = st.glowCache.get("#fb923c");
      if (!glow) {
        glow = makeGlowTexture("#fb923c");
        st.glowCache.set("#fb923c", glow);
      }
      const dot = new THREE.Sprite(
        new THREE.SpriteMaterial({ map: glow, transparent: true, depthTest: false }),
      );
      dot.scale.set(0.3, 0.3, 1);
      if (!st.issLabelTex) st.issLabelTex = makeLabelTexture("ISS", true);
      const label = new THREE.Sprite(
        new THREE.SpriteMaterial({ map: st.issLabelTex, transparent: true, depthTest: false }),
      );
      st.issGroup.add(dot, label);
      sprites = { dot, label };
      st.issSprites = sprites;
    }
    const pos = latLonToVec3(iss!.lat, iss!.lon, RADIUS * 1.06);
    sprites.dot.position.copy(pos);
    // 朝向淡出用：ISS 在地球背面时连同标签一起藏起
    sprites.dot.userData = { lat: iss!.lat, lon: iss!.lon, baseW: 0.3, baseH: 0.3 };
    // 标签抬到 1.24，减少与日本/印尼一带国家标签的重叠
    sprites.label.position.copy(latLonToVec3(iss!.lat, iss!.lon, RADIUS * 1.24));
    const issAspect = st.issLabelTex!.image.width / 64;
    const issBaseW = 0.15 * issAspect;
    sprites.label.scale.set(issBaseW, 0.15, 1);
    sprites.label.userData = { lat: iss!.lat, lon: iss!.lon, baseW: issBaseW, baseH: 0.15 };
  }, [iss, layers.iss]);

  // ---- 聚焦请求：转到指定国家 ----
  // （2.0 第四阶段，I5：依赖去掉 channels，只跟 focus。
  // 旧依赖 [focus, channels] 会让 5 分钟轮询替换 channels 数组时重启动画：
  // 以当前角为起点重播到同一目标，正常时无感，但轮询恰好发生在拖动期间，
  // 聚焦动画每帧写 rotation、拖动也在写 rotation，两者打架 1200ms。
  // 改后轮询不再触发本 effect。focus 只由用户选台/开详情卡时设置
  // （App.tsx 的 selectChannel / openDetail），设置时 channels 已加载，
  // 本 effect 闭包里读到的 channels 就是设置时刻的快照，不存在
  // “focus 先到、channels 后到”需要靠轮询补触发的路径。
  // 另加两道守卫：拖动中不抢旋转；已在目标附近（<0.5°）且无进行中的动画时
  // 不重播——否则每次轮询都会把 holdUntil 再延 12 秒。）
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    const st = stateRef.current;
    if (!st || !focus) return;
    let lat: number;
    let lon: number;
    if (typeof focus.lat === "number" && typeof focus.lon === "number") {
      lat = focus.lat;
      lon = focus.lon;
    } else {
      const ch = channels.find((c) => c.id === focus.id);
      if (!ch) return;
      lat = ch.lat;
      lon = ch.lon;
    }
    const targetY = -THREE.MathUtils.degToRad(lon);
    const targetX = THREE.MathUtils.clamp(
      THREE.MathUtils.degToRad(lat),
      -MAX_PITCH,
      MAX_PITCH,
    );
    // 打断重聚焦：以当前角度（可能是上一段动画的插值位置）为起点，
    // 经度取最短路径，不排队、不跳变。聚焦动画中不显示悬停卡。
    (st as unknown as { clearHover?: () => void }).clearHover?.();
    const startX = st.group.rotation.x;
    const startY = st.group.rotation.y;
    let dy = targetY - startY;
    dy = ((dy + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
    const targetYWrapped = startY + dy;
    // I5 守卫：拖动中不启动聚焦动画（轮询/重复触发也不抢旋转）；
    // 已在目标附近（角度 <0.5° 且距离一致）且无进行中的动画，不重播。
    if (st.pointers.size) return;
    // 距离：distance 显式给定 > fit 回整球 > 按国家角半径自适应 > 保持当前
    const wantDist = focus.fit
      ? fitDistance(st.camera.aspect)
      : typeof focus.distance === "number"
        ? THREE.MathUtils.clamp(focus.distance, MIN_DIST, MAX_DIST)
        : typeof focus.span === "number" && typeof focus.area === "number"
          ? focusDistanceFor({ span: focus.span, area: focus.area }, st.camera.aspect, { min: MIN_DIST, max: MAX_DIST, radius: RADIUS })
          : null;
    const nearAngle = angularDistanceDeg(startX, startY, targetX, targetYWrapped) < 0.5;
    const nearDist = wantDist === null || Math.abs(wantDist - st.targetDist) < 0.03;
    if (!st.focusAnim && nearAngle && nearDist) return;
    // 聚焦接管旋转：取消惯性，同一时刻只有一个旋转写入方。
    st.inertia = null;
    const baseDuration = focusDurationFor(startX, startY, targetX, targetYWrapped);
    const zoomExtra = wantDist === null ? 0 : Math.min(420, Math.abs(wantDist - st.camera.position.z) * 110);
    const focusAngle = angularDistanceDeg(startX, startY, targetX, targetYWrapped);
    // 仅推近时叠加轻微拉远弧线；近距离同城/邻国几乎不可见，跨洲长转场更有空间感。
    const arcLift = wantDist !== null && wantDist < st.camera.position.z
      ? Math.min(1.15, (focusAngle / 180) * 1.05)
      : 0;
    st.focusAnim = {
      startX,
      startY,
      targetX,
      targetY: targetYWrapped,
      startTime: performance.now(),
      // 时长按本次角距离自适应（400–1200ms），叠加缩放幅度（≤420ms → 上限 1600ms）
      duration: Math.min(1600, baseDuration + zoomExtra),
      ...(wantDist === null ? {} : { startDist: st.camera.position.z, targetDist: wantDist, arcLift }),
      hold: focus.hold,
    };
    st.lastInteract = performance.now();
  }, [focus]);

  // ---- POLYGLOBE AI：国家高亮 / 行政区 / 高清层随 geoCode 切换 ----
  useEffect(() => {
    const st = stateRef.current;
    if (!st) return;
    const overlay = (st as unknown as { geoOverlay?: GeoOverlay }).geoOverlay;
    if (!overlay) return;
    overlay.setCountry(geoCode ?? null);
    invalidate.current();
  }, [geoCode]);

  return <>
    <div ref={mountRef} className="globe-mount" aria-label={spaceView ? "深空天体观察" : "3D 地球"} />
    {spaceView && <span className="sky-point-hint" ref={skyHint} hidden aria-hidden="true"/>}
    {spaceView && tourControl && <Suspense fallback={<p className="sky-load-status waiting" role="status">正在加载天体导航…</p>}>
      <SpaceConsole tour={tourControl} source={solarSource}
      sun={!!layers.sun} moon={!!layers.moon} aurora={layers.aurora ? auroraStatus : undefined}/></Suspense>}
  </>;
}
