import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { decodeLandMask, isLandCell, LAND_MASK_W, LAND_MASK_H } from "./landMask";

export type GlobeChannel = {
  id: string;
  name: string;
  lat: number;
  lon: number;
  hasNew: boolean;
  /** 热度（条目数）：标记大小分档用，封顶见 marker effect；缺省按有新闻处理 */
  heat?: number;
};

export type GlobeLayers = {
  markers: boolean;
  labels: boolean;
  arcs: boolean;
  iss: boolean;
  autoRotate: boolean;
};

export type GlobeProps = {
  channels: GlobeChannel[];
  selectedId: string | null;
  /** 变化时地球转到该国家（{id, nonce}，nonce 用于重复定位同一国家） */
  focus: { id: string; nonce: number } | null;
  layers: GlobeLayers;
  iss: { lat: number; lon: number } | null;
  /** 自动旋转速度倍率，默认 1 */
  rotationSpeed?: number;
  /** 详情卡是否打开：打开时暂停自动旋转 */
  detailOpen?: boolean;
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
const MIN_DIST = 3.4;
const MAX_DIST = 12;

// ---- 2.0 第四阶段：交互与动画调参（全部集中此处，便于真机手感微调）----
// 保持期：聚焦到具体国家后 12s、详情卡关闭后 8s（旧值均为 20s，见 I4）。
const HOLD_AFTER_FOCUS_MS = 12000;
const HOLD_AFTER_CLOSE_MS = 8000;
// 拖动惯性（I1）：释放速度按指数衰减继续转，衰减常数 2.8/s（时间常数约 0.36s）；
// 速度 < 0.02 rad/s 停下；低于 0.05 rad/s 不启动（轻点/慢拖不滑）；峰值钳制 3.5 rad/s。
const INERTIA_DECAY = 2.8;
const INERTIA_STOP = 0.02;
const INERTIA_MIN_SPEED = 0.05;
const INERTIA_MAX_SPEED = 3.5;
// 缩放平滑（I2）：目标距离 + 指数插值，插值速率 10/s（时间常数 0.1s），
// 误差 < 0.002 直接贴合，避免无限渐近抖动。
const ZOOM_LERP_RATE = 10;
const ZOOM_SNAP = 0.002;
// 点击容差（I7）：基准 z=6、DPR=1 时 36px；拉远/高 DPR 时收紧（标记间距变小），
// 拉近时放宽；钳制 16–44px。悬停检测共用同一容差（pickChannelAt）。

// ---- 2.0 第五阶段：自适应渲染三档（High / Balanced / Low，审计 §5.4）----
// 档位内容（审计建议值，见 applyTier）：
//   High：DPR ladder 首档（min(DPR,2)）、弧线、星空 900 点、全部标签、玻璃 live 每帧；
//   Balanced：DPR 1.5、弧线保留、星空 900 点、标签全量（碰撞淡出保持）、玻璃 live
//     （引擎无“隔帧重绘”参数，Balanced 的玻璃与 High 同为 live，见 §3.8 注）；
//   Low：DPR 1、弧线隐藏、星空降为 300 点、标签只显示选中与 NEW、玻璃 live 降为
//     非 live（120ms 节奏——引擎只有布尔 live，没有“暂停”参数，见 applyTier 注）。
// 判定：最近 60 帧平均帧率 fps60（见 perf 块注释）；阈值是初值，未经真机验证，
// 待真机基线再定。帧率目标（60Hz→60、90Hz→90、120Hz→120、144Hz→144）是任务书
// 目标值；档位阈值是绝对 FPS，未按屏幕刷新率缩放——120Hz 屏上 55 FPS 仍算 High
// 档，不代表达成 120 FPS 目标；刷新率自适应缩放留待真机基线后评估。
// 降级顺序说明：档位内容严格按审计 §5.4 的表（Balanced 先降 DPR、弧线/星空/标签
// 保留；Low 再降弧线/星空/标签 + DPR 到 1）。“先降非核心视觉、再降 DPR、最后动
// 标签”的原则体现在：标记与点选逻辑永不降级；标签是最后才动的视觉项（只在 Low
// 档做渲染层过滤）；DPR 在 Balanced 档先降是因为它是单项收益最大、可逆成本
// 最低的杠杆，且审计表明确写在 Balanced 行。
export type QualityTier = "high" | "balanced" | "low";
const TIER_FPS_HIGH = 55; // ≥55 FPS → High 档位区间
const TIER_FPS_LOW = 30; // <30 FPS → Low 档位区间；30–55 → Balanced 档位区间
const TIER_DOWN_STREAK = 3; // 降档：连续 3 秒处在更低档位区间（降档快）
const TIER_UP_STREAK = 10; // 升档：连续 10 秒处在更高档位区间（升档比降档慢，防反复横跳）
const LOW_STAR_COUNT = 300; // Low 档星空点数（暗星层 setDrawRange 截到 300，亮星层隐藏）

// 窄屏时拉远相机，保证球面圆盘在宽度上放得下：
// 可见宽度 = 2·tan(21°)·z·aspect ≥ 4.3（圆盘直径 4 + 余量），宽屏时保持 6 不变
function fitDistance(aspect: number): number {
  if (aspect >= 1) return 6;
  return Math.max(6, Math.min(MAX_DIST, 5.6 / aspect));
}

// 缩放下限（2.0 第四阶段，I2）：窄屏时是 fitDistance（保证圆盘宽度放得下），
// 宽屏时初始距离 6 不是下限，允许拉近到 MIN_DIST 3.4（旧行为，
// 第三阶段近景 z=3.5 即走这条路）。注意不要写成 max(MIN_DIST, fitDistance)——
// fitDistance 在宽屏恒为 6，那样会把宽屏拉近锁死在 6。
function minZoomDist(aspect: number): number {
  return aspect < 1 ? Math.max(MIN_DIST, fitDistance(aspect)) : MIN_DIST;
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
  return new THREE.CanvasTexture(c);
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
  // 描边保证在亮/暗背景上都可读
  ctx.lineWidth = 6;
  ctx.strokeStyle = "rgba(2,6,23,0.85)";
  ctx.strokeText(text, 14, 34);
  ctx.fillStyle = highlight ? "#f0abfc" : "#e2e8f0";
  ctx.fillText(text, 14, 34);
  const tex = new THREE.CanvasTexture(c);
  tex.anisotropy = 4;
  return tex;
}

// 陆地按纬度分带设色（2.0 第三阶段）：热带略偏青绿、温带沿用旧蓝、
// 高纬去饱和偏冷、极地（|lat|≥72°）直接画冰色；冰盖渐变另见 makeGlobeTexture 末尾。
// 只是色板微调，不画生物群系（地形/植被/沙漠区分要真实纹理才撑得住，程序色块会显假）。
function landFillForLat(lat: number): string {
  const a = Math.abs(lat);
  if (a >= 72) return "rgba(214, 232, 244, 0.9)";
  if (a >= 60) return "rgba(96, 138, 175, 0.55)";
  if (a < 23.5) return "rgba(52, 142, 165, 0.55)";
  return "rgba(64, 134, 190, 0.55)";
}


// ---- 地球优化：真实太阳位置 / 夜面灯光 / 云层 / 海洋高光（程序化，无外部纹理）----
/** 直射点（太阳直射的经纬度）：赤纬按年积日近似，时角按 UTC 近似，
 *  不含均时差修正（误差 <±4°经度，晨昏线视觉足够）。 */
export function subsolarPoint(date: Date): { lat: number; lon: number } {
  const start = Date.UTC(date.getUTCFullYear(), 0, 0);
  const day = (Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) - start) / 86400000;
  const decl = -23.44 * Math.cos(((day + 10) / 365) * 2 * Math.PI);
  const utcHours = date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
  let lon = 180 - utcHours * 15;
  lon = ((lon + 540) % 360) - 180;
  return { lat: decl, lon };
}

/** 确定性伪随机（种子固定，灯光/云层每次刷新不跳变） */
function seededRand(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 夜面城市灯光纹理：只在陆地格上撒暖色光点，中纬密度高、极地无。
 *  UV 与 makeGlobeTexture 同偏移（画布 x = ((lon+90)/360)*W）。 */
function makeNightLightsTexture(): THREE.CanvasTexture {
  const W = 1024, H = 512;
  const c = document.createElement("canvas"); c.width = W; c.height = H;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, H);
  const mask = decodeLandMask();
  const rand = seededRand(20261212);
  for (let i = 0; i < 26000; i++) {
    const gx = Math.floor(rand() * LAND_MASK_W);
    const gy = Math.floor(rand() * LAND_MASK_H);
    if (!isLandCell(mask, gx, gy)) continue;
    const lat = 90 - (gy + 0.5) * (180 / LAND_MASK_H);
    if (Math.abs(lat) > 66) continue;
    // 中纬（20–55°）人口密集带权重高，赤道/高纬低
    const w = Math.exp(-Math.pow((Math.abs(lat) - 38) / 22, 2));
    if (rand() > 0.15 + 0.85 * w) continue;
    const lon = -180 + (gx + rand()) * (360 / LAND_MASK_W);
    const x = (((lon + 90) / 360) * W + W) % W;
    const y = ((90 - (lat + (rand() - 0.5))) / 180) * H;
    const a = 0.25 + rand() * 0.75;
    ctx.fillStyle = `rgba(255, ${190 + Math.floor(rand() * 40)}, 120, ${a})`;
    ctx.fillRect(x, y, rand() < 0.12 ? 2 : 1, 1);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 云层纹理：柔和白团，alpha 低；左右接缝靠双画同一团（x 与 x±W）。 */
function makeCloudTexture(): THREE.CanvasTexture {
  const W = 1024, H = 512;
  const c = document.createElement("canvas"); c.width = W; c.height = H;
  const ctx = c.getContext("2d")!;
  const rand = seededRand(987654);
  for (let i = 0; i < 420; i++) {
    const x = rand() * W;
    const y = H * (0.08 + rand() * 0.84);
    const r = 14 + rand() * 52;
    const a = 0.05 + rand() * 0.13;
    for (const ox of [x - W, x, x + W]) {
      const g = ctx.createRadialGradient(ox, y, 0, ox, y, r);
      g.addColorStop(0, `rgba(255,255,255,${a})`);
      g.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.ellipse(ox, y, r * 1.7, r * 0.55, 0, 0, Math.PI * 2); ctx.fill();
    }
  }
  return new THREE.CanvasTexture(c);
}

/** 海洋高光图：海洋亮、陆地黑，Phong specularMap 用（海洋镜面、陆地哑光）。 */
function makeSpecularTexture(): THREE.CanvasTexture {
  const W = 1024, H = 512;
  const c = document.createElement("canvas"); c.width = W; c.height = H;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#8a8a8a"; ctx.fillRect(0, 0, W, H);
  const mask = decodeLandMask();
  const mc = document.createElement("canvas");
  mc.width = LAND_MASK_W; mc.height = LAND_MASK_H;
  const mctx = mc.getContext("2d")!;
  mctx.fillStyle = "#000";
  for (let y = 0; y < LAND_MASK_H; y++)
    for (let x = 0; x < LAND_MASK_W; x++)
      if (isLandCell(mask, x, y)) mctx.fillRect(x, y, 1, 1);
  ctx.imageSmoothingEnabled = true;
  const shiftX = -((90 / 360) * W);
  ctx.drawImage(mc, shiftX, 0, W, H);
  ctx.drawImage(mc, shiftX + W, 0, W, H);
  return new THREE.CanvasTexture(c);
}

/** 欧洲密集区判定（聚合用）：英法德意西波兰等，俄罗斯/土耳其不入簇 */
export function isEuropeCluster(lat: number, lon: number): boolean {
  return lat >= 35 && lat <= 62 && lon >= -12 && lon <= 32;
}

function makeGlobeTexture(anisotropy: number): THREE.CanvasTexture {
  // 2.0 第三阶段：贴图 1024×512 → 2048×1024，掩码 360×180 → 720×360（见 landMask.ts）。
  // 贴图内存约 2MB → 约 8MB（含 mipmap），初始化 Canvas 绘制约 4 倍格子数，
  // 一次性成本，首屏 Suspense 文案已覆盖。
  const W = 2048;
  const H = 1024;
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
  // 细微噪点（面积 4 倍，2600 → 9000，密度大致不变）
  for (let i = 0; i < 9000; i++) {
    ctx.fillStyle = `rgba(147,197,253,${Math.random() * 0.08})`;
    ctx.fillRect(Math.random() * W, Math.random() * H, 1.5, 1.5);
  }
  // 陆地：先画到 720×360 的掩码画布（每格恰好 1px，整数坐标，无缝），
  // 再整体放大贴到主画布——这样做有两个好处：
  // ① 直接在主画布上逐格 fillRect 会因格宽 2.84px 非整数、边缘抗锯齿
  //    覆盖不足而留下细网格（旧 1024 版已有，2048 版更显眼）；离屏画布
  //    1px/格不存在这个问题，放大时一次平滑重采样，网格消失；
  // ② 放大带平滑，海岸线由硬阶梯变成柔和过渡（0.5° 精度的台阶仍在，
  //    只是不再是锯齿硬边；再细要矢量海岸线，不在本阶段做）。
  // 注意 three.js 球面 UV 与经度有 +90° 偏移：标记在经度 L 处采样到的画布 x
  // 是 ((L + 90) / 360) * 2048，陆地必须按同一偏移画，否则大陆与标记错位。
  // 换算到掩码画布坐标：画布 x = 掩码 x * (2048/720) - 510.6（mod 2048，
  // 即向左平移 90°），画两次盖住左右接缝。
  const mask = decodeLandMask();
  const maskCanvas = document.createElement("canvas");
  maskCanvas.width = LAND_MASK_W;
  maskCanvas.height = LAND_MASK_H;
  const mctx = maskCanvas.getContext("2d")!;
  for (let y = 0; y < LAND_MASK_H; y++) {
    // 单元中心纬度（与 landMask.ts 网格约定一致：lat = 90 - (y + 0.5) * 180 / H）
    const lat = 90 - (y + 0.5) * (180 / LAND_MASK_H);
    const fill = landFillForLat(lat);
    for (let x = 0; x < LAND_MASK_W; x++) {
      if (!isLandCell(mask, x, y)) continue;
      mctx.fillStyle = fill;
      mctx.fillRect(x, y, 1, 1);
    }
  }
  // 海岸线提亮：与水域相邻的陆地格（极地冰色格不提亮，冰盖渐变会盖住）
  for (let y = 0; y < LAND_MASK_H; y++) {
    const lat = 90 - (y + 0.5) * (180 / LAND_MASK_H);
    if (Math.abs(lat) >= 72) continue;
    for (let x = 0; x < LAND_MASK_W; x++) {
      if (!isLandCell(mask, x, y)) continue;
      const isCoast = [
        [1, 0], [-1, 0], [0, 1], [0, -1],
      ].some(([dx, dy]) => {
        const nx = (x + dx + LAND_MASK_W) % LAND_MASK_W;
        const ny = y + dy;
        return ny < 0 || ny >= LAND_MASK_H || !isLandCell(mask, nx, ny);
      });
      if (!isCoast) continue;
      mctx.fillStyle = "rgba(147, 197, 253, 0.7)";
      mctx.fillRect(x, y, 1, 1);
    }
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  const shiftX = -((90 / 360) * W);
  ctx.drawImage(maskCanvas, shiftX, 0, W, H);
  ctx.drawImage(maskCanvas, shiftX + W, 0, W, H);
  // 极地冰盖：南北两极罩一层向中纬渐隐的冰色（极点最实，约 64° 处隐没）。
  // 盖在海洋与陆地上：北冰洋海冰、格陵兰与南极洲本就是冰原；64° 以北的
  // 加拿大/俄罗斯北岸在 110m 精度下以冰原/冻土过渡色呈现，不单独描边。
  const iceY = (lat: number) => ((90 - lat) / 180) * H;
  const northIce = ctx.createLinearGradient(0, 0, 0, iceY(64));
  northIce.addColorStop(0, "rgba(222, 238, 248, 0.95)");
  northIce.addColorStop(0.7, "rgba(222, 238, 248, 0.55)");
  northIce.addColorStop(1, "rgba(222, 238, 248, 0)");
  ctx.fillStyle = northIce;
  ctx.fillRect(0, 0, W, iceY(64));
  const southIce = ctx.createLinearGradient(0, iceY(-64), 0, H);
  southIce.addColorStop(0, "rgba(222, 238, 248, 0)");
  southIce.addColorStop(0.3, "rgba(222, 238, 248, 0.55)");
  southIce.addColorStop(1, "rgba(222, 238, 248, 0.95)");
  ctx.fillStyle = southIce;
  ctx.fillRect(0, iceY(-64), W, H - iceY(-64));
  // 经纬网格（贴图细节上来了，网格略降透明度，别抢陆地）
  ctx.strokeStyle = "rgba(125,211,252,0.22)";
  ctx.lineWidth = 1;
  for (let lon = -180; lon <= 180; lon += 15) {
    const x = ((lon + 180) / 360) * W;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, H);
    ctx.stroke();
  }
  for (let lat = -75; lat <= 75; lat += 15) {
    const y = ((90 - lat) / 180) * H;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(W, y);
    ctx.stroke();
  }
  // 赤道加粗
  ctx.strokeStyle = "rgba(125,211,252,0.4)";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(0, H / 2);
  ctx.lineTo(W, H / 2);
  ctx.stroke();
  const tex = new THREE.CanvasTexture(c);
  // 2.0 第三阶段：各向异性过滤，斜视角度下海岸线/网格不再糊
  // （min(硬件最大值, 8)；调用方传 renderer.capabilities.getMaxAnisotropy()）
  tex.anisotropy = Math.max(1, Math.min(8, anisotropy));
  return tex;
}

export default function Globe({ channels, selectedId, focus, layers, iss, rotationSpeed = 1, detailOpen = false, onSelect, onEmptyClick, onHover, onQualityTier }: GlobeProps) {
  const mountRef = useRef<HTMLDivElement>(null);
  // R-11：WebGL 初始化失败（无 WebGL2/驱动异常）时，effect 里抛错不会被
  // 错误边界捕获——改成记 state、在渲染阶段 throw，边界才能兜底显示。
  const [webglError, setWebglError] = useState<Error | null>(null);
  // 欧洲聚合：相机拉远（z>7.8）时欧洲标记聚合为一簇，拉近（z<7.2）展开（迟滞防抖）
  const [clusterMode, setClusterMode] = useState(false);
  const clusterRef = useRef(false);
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
    /** 聚焦动画（easeInOutCubic，可被新聚焦/拖动立即打断；
        时长按角距离自适应（见 focusDurationFor），400–1200ms
        （2.0 第四阶段：旧 450–1000ms 已对齐审计 §5.3 的 400→1200ms 规范）。 */
    focusAnim: {
      startX: number; startY: number; targetX: number; targetY: number; startTime: number;
      /** 本次聚焦的时长（毫秒），聚焦请求时按起止角距离算好，动画循环只读它 */
      duration: number;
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
      /** 2.0 第五阶段：档位进快照——Low 档的标签裁剪是渲染层过滤，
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
    /** 星空两层（2.0 第三阶段建，第五阶段持有引用以便 Low 档降点）：
        暗星 860 点（setDrawRange 截到 300）、亮星 40 点（Low 档隐藏）。 */
    cloud: THREE.Mesh;
    /** 悬停标记时自转减速（不暂停）：hover 候选/显示期间为 true */
    hoverSlow: boolean;
    /** 选中标记精灵（呼吸脉动用），标记重建时更新 */
    selMarker: THREE.Sprite | null;
    dimStars: THREE.Points;
    brightStars: THREE.Points;
    /** 亮星层材质（2.0 第三阶段）：animate 渲染分支里做轻微透明度脉动；
        减速模式下固定 0.8 不闪烁。 */
    brightStarMat: THREE.PointsMaterial | null;
    raf: number;
  } | null>(null);
  const propsRef = useRef({ channels, selectedId, focus, layers, iss, rotationSpeed, detailOpen, onSelect, onEmptyClick, onHover, onQualityTier });
  propsRef.current = { channels, selectedId, focus, layers, iss, rotationSpeed, detailOpen, onSelect, onEmptyClick, onHover, onQualityTier };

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
      setWebglError(
        err instanceof Error
          ? err
          : new Error("WebGL 初始化失败：浏览器不支持 WebGL，无法渲染 3D 地球"),
      );
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height);
    mount.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(42, width / height, 0.1, 100);
    camera.position.set(0, 0, fitDistance(width / height));

    const group = new THREE.Group();
    scene.add(group);

    scene.add(new THREE.AmbientLight(0xdfeaff, 0.85)); // 阶段1调亮：Ethan 反馈太暗，环境光 0.55→0.85 抬海洋/夜面可读性
    const dir = new THREE.DirectionalLight(0xfff1dd, 1.9); // 阶段1调亮：暖白太阳光 1.65→1.9，适度上调不过曝
    dir.position.set(5, 3, 5);
    scene.add(dir);

    // 地球本体
    const globeMat = new THREE.MeshPhongMaterial({
      map: makeGlobeTexture(renderer.capabilities.getMaxAnisotropy()),
      // 海洋镜面、陆地哑光：specularMap 海洋亮陆地黑
      specularMap: makeSpecularTexture(),
      shininess: 22,
      specular: new THREE.Color(0x2a4a73),
      // 地球阶段2地形：法线强度 1.0（Ethan 验收后加强一档，原 0.7），不做顶点位移
      normalScale: new THREE.Vector2(1.0, 1.0),
    });
    // 昼夜晨昏线（真实 UTC 太阳位置）+ 夜面城市灯光：
    // 太阳方向取直射点在球体局部坐标的方向，uniform 每分钟更新；
    // 片元按 dot(局部法线, sunDir) 平滑压暗夜面并叠加灯光纹理。
    // 用局部法线而非世界法线：拖动旋转是视角变化，晨昏线应钉在地表上。
    const sunLocal = () => {
      const sp = subsolarPoint(new Date());
      return latLonToVec3(sp.lat, sp.lon, 1).normalize();
    };
    const sunUniform = { value: sunLocal() };
    const nightUniform = { value: makeNightLightsTexture() };
    const sunTimer = window.setInterval(() => {
      sunUniform.value.copy(sunLocal());
      if (stateRef.current) stateRef.current.dirty = true;
    }, 60000);
    (renderer.domElement as unknown as { __sunTimer?: number }).__sunTimer = sunTimer;
    globeMat.userData = { uvUniform: { value: new THREE.Vector4(0, 0, 1, 1) } };
    globeMat.customProgramCacheKey = () => "polyglobe-globe";
    globeMat.onBeforeCompile = function (shader) {
      shader.uniforms.uSunDir = sunUniform;
      shader.uniforms.uNight = nightUniform;
      shader.uniforms.uUvTransform = (this as THREE.MeshPhongMaterial).userData.uvUniform;
      shader.vertexShader = shader.vertexShader
        .replace("#include <common>", "#include <common>\nvarying vec3 vLocalNormal;\nvarying vec2 vGlobeUv;\nuniform vec4 uUvTransform;")
        .replace(
          "#include <begin_vertex>",
          "#include <begin_vertex>\nvLocalNormal = normal;\nvGlobeUv = uv * uUvTransform.zw + uUvTransform.xy;",
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          "#include <common>",
          "#include <common>\nvarying vec3 vLocalNormal;\nvarying vec2 vGlobeUv;\nuniform vec3 uSunDir;\nuniform sampler2D uNight;",
        )
        .replace(
          "#include <opaque_fragment>",
          `
          float sunAmt = dot(normalize(vLocalNormal), uSunDir);
          float dayF = smoothstep(-0.12, 0.18, sunAmt);
          outgoingLight *= mix(vec3(0.42, 0.50, 0.66), vec3(1.0), dayF); // 阶段1调亮：夜面地板抬高，昼夜过渡保留不洗白
          outgoingLight += texture2D(uNight, vGlobeUv).rgb * (1.0 - dayF) * 0.85;
          #include <opaque_fragment>`,
        );
    };
    const globe = new THREE.Mesh(new THREE.SphereGeometry(RADIUS, 72, 48), globeMat);
    group.add(globe);
    // 地球视觉升级阶段1：NASA Blue Marble Next Generation（2004年7月，
    // 纯自然色彩版 world.200407，无烘焙地形阴影，地形留阶段2）。
    // 素材：NASA Earth Observatory, Blue Marble: Next Generation by
    // Reto Stöckli。美国政府作品可再分发，需署名、不暗示背书。
    // 海洋专项调亮（Ethan 反馈海洋过暗）：纹理层仅 remap 海洋色域，
    // 深海 (3,5,20)→(13,42,84)，陆地/冰川像素不变，不整体提亮。
    // 程序化纹理先占位保证首屏，真实纹理异步加载成功后平滑替换，
    // 失败保留占位不白屏。桌面 4096×2048，窄屏 2048×1024 控制显存。
    // 经度对齐：球面 UV 在经度 L 处 u=(L+90)/360，等距圆柱图 x=(L+180)/360，
    // 故 offset.x=0.25，与程序化纹理的画布偏移等价，标记落点不变。
    // 首开修复：渐进加载。先上 2048 版（127KB，index.html 已预加载）尽快
    // 呈现 NASA 地球，桌面再异步换 4096 版；任一失败重试一次，仍失败才
    // 保留上一层（占位或 2048），不长期停留原程序化模型。
    const applyEarthTex = (tex: THREE.Texture) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.wrapS = THREE.RepeatWrapping;
      tex.offset.x = 0.25;
      tex.anisotropy = Math.max(1, Math.min(8, renderer.capabilities.getMaxAnisotropy()));
      const old = globeMat.map;
      globeMat.map = tex;
      globeMat.needsUpdate = true;
      old?.dispose();
      if (stateRef.current) stateRef.current.dirty = true;
    };
    const loadEarthTex = (url: string, onOk?: () => void, retried = false) => {
      new THREE.TextureLoader().load(
        url,
        (tex) => { applyEarthTex(tex); onOk?.(); },
        undefined,
        () => { if (!retried) loadEarthTex(url, onOk, true); },
      );
    };
    loadEarthTex("/earth-2048.webp?v=20261213", () => {
      if (width >= 640) loadEarthTex("/earth-4096.webp?v=20261213");
    });
    // 地球视觉升级阶段2：适度地形法线贴图。数据源 NOAA ETOPO1
    // 1 弧分全球地形模型（CC0 公共领域，标注来源见页脚），等距圆柱
    // 同投影。自生成法线：仅陆地高程参与，海平面以下钳制为平面，
    // 海洋不凸起；高程 sqrt 压缩避免夸张。桌面 4096×2048、
    // 窄屏 2048×1024，异步加载失败则无地形效果、不影响阅读。
    // 经度偏移与彩色纹理一致 offset.x=0.25，标记落点不变。
    new THREE.TextureLoader().load(
      width < 640 ? "/earth-normal-2048.webp?v=20261213" : "/earth-normal-4096.webp?v=20261213",
      (tex) => {
        tex.wrapS = THREE.RepeatWrapping;
        tex.offset.x = 0.25;
        tex.anisotropy = Math.max(1, Math.min(8, renderer.capabilities.getMaxAnisotropy()));
        const old = globeMat.normalMap;
        globeMat.normalMap = tex;
        globeMat.needsUpdate = true;
        old?.dispose();
        if (stateRef.current) stateRef.current.dirty = true;
      },
      undefined,
      () => { /* 加载失败保留无地形效果 */ },
    );

// 地球视觉升级阶段3：局部纹理 LOD（低成本瓦片，先验证视觉与性能）。
    // 素材：NASA Blue Marble Next Generation 21600×10800 源图（同阶段1授权，
    // 署名见页脚）离线切瓦片，海洋色域与 L0 同步调亮。L0 全球 4096 常驻；
    // L1 4×2 瓦片 1536px（洲际，约1.5倍细节）、L2 8×4 瓦片 1024px（国家区域，
    // 2倍）、L3 16×8 瓦片 1024px（有限城市级，4倍封顶，不再提高）。
    // 瓦片以球面 patch 贴在 L0 之上（半径×1.0015），随 group 旋转，地理位置
    // 与标记同一坐标系；加载失败不贴 patch，L0 照常显示，无白块黑块。
    // 资源管理：请求去重、并发2、LRU 缓存带 GPU 内存上限、卸载统一释放；
    // 相机运动/拖动/聚焦期间不发起新加载，静止 250ms 后按中心优先补瓦片。
    const lodGroup = new THREE.Group();
    group.add(lodGroup);
    type LodEntry = { mesh: THREE.Mesh; tex: THREE.Texture; bytes: number; last: number };
    const lodCache = new Map<string, LodEntry>();
    const lodPending = new Set<string>();
    const lodFailed = new Map<string, number>();
    const lodActive = new Set<string>();
    let lodLevel = 0;
    let lodLastCheck = 0;
    let lodStillSince = 0;
    let lodLastRotX = 0, lodLastRotY = 0, lodLastDist = 0;
    const LOD_SPEC = [
      null,
      { cols: 4, rows: 2, px: 1536, maxActive: 4 },
      { cols: 8, rows: 4, px: 1024, maxActive: 6 },
      { cols: 16, rows: 8, px: 1024, maxActive: 8 },
    ] as const;
    const lodBudgetBytes = () =>
      (stateRef.current?.quality.tier === "low" ? 32 : stateRef.current?.quality.tier === "balanced" ? 64 : 96) * 1048576;
    const lodEvict = () => {
      let total = 0;
      lodCache.forEach((e) => { total += e.bytes; });
      if (total <= lodBudgetBytes()) return;
      const sorted = [...lodCache.entries()].sort((a, b) => a[1].last - b[1].last);
      for (const [key, e] of sorted) {
        if (total <= lodBudgetBytes()) break;
        if (lodActive.has(key)) continue;
        lodGroup.remove(e.mesh);
        e.mesh.geometry.dispose();
        (e.mesh.material as THREE.Material).dispose();
        e.tex.dispose();
        lodCache.delete(key);
        total -= e.bytes;
      }
    };
    const lodDesiredLevel = (dist: number) => {
      const tier = stateRef.current?.quality.tier ?? "high";
      const cap = tier === "low" ? 1 : tier === "balanced" || mount.clientWidth < 640 ? 2 : 3;
      // 相机距离→屏幕空间误差近似：距离越近，L0 纹素在屏幕上越大，
      // 阈值带 0.15 迟滞防边界反复横跳。L3 为上限，不无限提高。
      const raw = dist > 5.4 ? 0 : dist > 4.6 ? 1 : dist > 3.9 ? 2 : 3;
      const hyst = raw > lodLevel && dist > [0, 5.25, 4.45, 3.75][raw] ? raw - 1 : raw;
      return Math.min(cap, hyst);
    };
    const lodUpdate = (now: number) => {
      // 淡入推进（平滑替换，不硬切）
      let fading = false;
      lodActive.forEach((key) => {
        const e = lodCache.get(key);
        if (!e) return;
        const m = e.mesh.material as THREE.MeshPhongMaterial;
        if (m.opacity < 1) { m.opacity = Math.min(1, m.opacity + 0.08); fading = true; }
      });
      if (fading && stateRef.current) stateRef.current.dirty = true;
      if (now - lodLastCheck < 200) return;
      lodLastCheck = now;
      const st0 = stateRef.current;
      if (!st0) return;
      const dist = st0.camera.position.z;
      const level = lodDesiredLevel(dist);
      const moved = Math.abs(st0.group.rotation.x - lodLastRotX) + Math.abs(st0.group.rotation.y - lodLastRotY) > 0.002
        || Math.abs(dist - lodLastDist) > 0.01;
      lodLastRotX = st0.group.rotation.x; lodLastRotY = st0.group.rotation.y; lodLastDist = dist;
      if (moved || st0.dragging || st0.focusAnim || st0.inertia) { lodStillSince = now; return; }
      if (now - lodStillSince < 250 && level === lodLevel) return;
      lodLevel = level;
      if (level === 0) {
        lodActive.forEach((key) => { const e = lodCache.get(key); if (e) lodGroup.remove(e.mesh); });
        lodActive.clear();
        st0.dirty = true;
        return;
      }
      const spec = LOD_SPEC[level]!;
      // 朝向相机的地表中心（group 局部坐标）：逆旋转 (0,0,1)
      const center = new THREE.Vector3(0, 0, 1).applyEuler(
        new THREE.Euler(-st0.group.rotation.x, -st0.group.rotation.y, 0, "YXZ"),
      );
      const cLat = THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(center.y, -1, 1)));
      const cLon = THREE.MathUtils.radToDeg(Math.atan2(center.x, center.z));
      const horizon = THREE.MathUtils.radToDeg(Math.acos(Math.min(1, RADIUS / dist)));
      const tileW = 360 / spec.cols, tileH = 180 / spec.rows;
      const halfDiag = Math.hypot(tileW, tileH) / 2;
      const wanted: { key: string; x: number; y: number; d: number }[] = [];
      for (let y = 0; y < spec.rows; y++) for (let x = 0; x < spec.cols; x++) {
        const tLat = 90 - (y + 0.5) * tileH;
        const tLon = -180 + (x + 0.5) * tileW;
        const d = angularDistanceDeg(cLat, cLon, tLat, tLon);
        if (d < horizon + halfDiag) wanted.push({ key: `${level}/${x}-${y}`, x, y, d });
      }
      wanted.sort((a, b) => a.d - b.d);
      const keep = wanted.slice(0, spec.maxActive);
      const keepKeys = new Set(keep.map((w) => w.key));
      // 移除不再需要的 patch（纹理留 LRU 缓存，转回来可复用）
      [...lodActive].forEach((key) => {
        if (!keepKeys.has(key)) {
          const e = lodCache.get(key);
          if (e) lodGroup.remove(e.mesh);
          lodActive.delete(key);
          st0.dirty = true;
        }
      });
      for (const w of keep) {
        const hit = lodCache.get(w.key);
        if (hit) {
          hit.last = now;
          if (!lodActive.has(w.key)) { lodGroup.add(hit.mesh); lodActive.add(w.key); st0.dirty = true; }
          continue;
        }
        if (lodPending.has(w.key) || lodPending.size >= 2) continue;
        if (now - (lodFailed.get(w.key) ?? -1e9) < 60000) continue; // 失败保留 L0，60s 后才重试
        lodPending.add(w.key);
        const lonMin = -180 + w.x * tileW, latMax = 90 - w.y * tileH;
        const eps = 0.15; // 边缘微重叠防接缝，拉伸可忽略
        new THREE.TextureLoader().load(
          `/tiles/l${level}/${w.x}-${w.y}.webp`,
          (tex) => {
            lodPending.delete(w.key);
            tex.colorSpace = THREE.SRGBColorSpace;
            tex.anisotropy = Math.max(1, Math.min(8, renderer.capabilities.getMaxAnisotropy()));
            const mat = globeMat.clone();
            mat.map = tex;
            mat.normalMap = null; // patch UV 与全球法线图不对齐， relief 由 L0 承担，见阶段报告
            mat.specularMap = null;
            mat.transparent = true;
            mat.opacity = 0;
            mat.onBeforeCompile = globeMat.onBeforeCompile;
            mat.customProgramCacheKey = () => "polyglobe-globe";
            (mat as unknown as { userData: Record<string, unknown> }).userData = {
              uvUniform: { value: new THREE.Vector4(w.x / spec.cols, 1 - (w.y + 1) / spec.rows, 1 / spec.cols, 1 / spec.rows) },
            };
            const geo = new THREE.SphereGeometry(
              RADIUS * 1.0015, 24, 16,
              THREE.MathUtils.degToRad(90 + lonMin - eps), THREE.MathUtils.degToRad(tileW + eps * 2),
              THREE.MathUtils.degToRad(90 - latMax - eps), THREE.MathUtils.degToRad(tileH + eps * 2),
            );
            const mesh = new THREE.Mesh(geo, mat);
            mesh.renderOrder = 0;
            const entry: LodEntry = { mesh, tex, bytes: spec.px * spec.px * 4 * 1.33, last: performance.now() };
            lodCache.set(w.key, entry);
            if (lodLevel === level) { lodGroup.add(mesh); lodActive.add(w.key); }
            lodEvict();
            if (stateRef.current) stateRef.current.dirty = true;
          },
          undefined,
          () => { lodPending.delete(w.key); lodFailed.set(w.key, performance.now()); },
        );
      }
    };
    (renderer.domElement as unknown as { __lodDispose?: () => void }).__lodDispose = () => {
      lodCache.forEach((e) => { e.mesh.geometry.dispose(); (e.mesh.material as THREE.Material).dispose(); e.tex.dispose(); });
      lodCache.clear(); lodActive.clear();
    };

    // 大气光晕（2.0 第三阶段）：菲涅尔 Shader 替代单层纯色球。
    // BackSide 球体 + 经典大气公式 intensity = pow(0.75 - dot(N, 视线 z), 2.0)：
    // 球边（法线与视线垂直）最亮，向外渐隐；球心方向的背面碎片被地球
    // 本体深度遮挡，不会糊住球面。Additive 混合只加光不压暗；
    // depthWrite false + renderOrder -1，让它在透明标签/标记之前画，
    // 光晕不会盖到标签上。max(…, 0.0) 防 pow 负数出 NaN。
    const halo = new THREE.Mesh(
      new THREE.SphereGeometry(RADIUS * 1.15, 48, 32),
      new THREE.ShaderMaterial({
        uniforms: { uColor: { value: new THREE.Color(0.35, 0.65, 1.0) } },
        vertexShader: /* glsl */ `
          varying vec3 vNormal;
          void main() {
            vNormal = normalize(normalMatrix * normal);
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: /* glsl */ `
          uniform vec3 uColor;
          varying vec3 vNormal;
          void main() {
            float intensity = pow(max(0.75 - dot(vNormal, vec3(0.0, 0.0, 1.0)), 0.0), 2.0);
            gl_FragColor = vec4(uColor, 1.0) * intensity * 0.85; // 阶段1：大气辉光收敛，不过强
          }
        `,
        transparent: true,
        blending: THREE.AdditiveBlending,
        side: THREE.BackSide,
        depthWrite: false,
      }),
    );
    halo.renderOrder = -1;
    group.add(halo);

    // 云层：独立球面低透明缓慢漂移，只做氛围不挡标记（depthWrite 关）；
    // 窄屏/低档隐藏保帧率（applyTier 与初始化宽度共同决定）。
    const cloud = new THREE.Mesh(
      new THREE.SphereGeometry(RADIUS * 1.012, 48, 32),
      new THREE.MeshLambertMaterial({
        map: makeCloudTexture(),
        transparent: true,
        opacity: 0.55,
        depthWrite: false,
      }),
    );
    cloud.renderOrder = 1;
    if (width < 640) cloud.visible = false;
    group.add(cloud);

    // 星空背景（2.0 第三阶段）：点数不变（仍 900 点），分两层——
    // 860 颗暗星：逐点亮度分级（vertexColors，0.45–0.85 的蓝白），尺寸 0.055；
    // 40 颗亮星：尺寸 0.13、近白，透明度轻微脉动（0.65–0.9，周期约 5.6 秒），
    // 只在渲染帧里更新（animate 的渲染分支）：自转/聚焦时闪烁，静止时定格，
    // 不为闪烁单独破静态停渲。Draw Calls +1（星空 1 → 2）。
    const starPos: number[] = [];
    const starCol: number[] = [];
    const brightPos: number[] = [];
    // 恰好 40 颗亮星：先抽 40 个不重复下标，再分层
    const brightIdx = new Set<number>();
    while (brightIdx.size < 40) brightIdx.add(Math.floor(Math.random() * 900));
    for (let i = 0; i < 900; i++) {
      const v = new THREE.Vector3(
        Math.random() * 2 - 1,
        Math.random() * 2 - 1,
        Math.random() * 2 - 1,
      )
        .normalize()
        .multiplyScalar(18 + Math.random() * 22);
      if (brightIdx.has(i)) {
        brightPos.push(v.x, v.y, v.z);
      } else {
        starPos.push(v.x, v.y, v.z);
        const b = 0.45 + Math.random() * 0.4;
        starCol.push(b * 0.82, b * 0.88, b);
      }
    }
    const dimGeo = new THREE.BufferGeometry();
    dimGeo.setAttribute("position", new THREE.Float32BufferAttribute(starPos, 3));
    dimGeo.setAttribute("color", new THREE.Float32BufferAttribute(starCol, 3));
    // 2.0 第五阶段：持有两层星空的引用，Low 档降点时用 setDrawRange / visible，
    // 不重建几何体。
    const dimStars = new THREE.Points(
      dimGeo,
      new THREE.PointsMaterial({
        vertexColors: true,
        size: 0.055,
        transparent: true,
        opacity: 0.75,
      }),
    );
    scene.add(dimStars);
    const brightGeo = new THREE.BufferGeometry();
    brightGeo.setAttribute("position", new THREE.Float32BufferAttribute(brightPos, 3));
    const brightStarMat = new THREE.PointsMaterial({
      color: 0xeaf2ff,
      size: 0.13,
      transparent: true,
      opacity: 0.8,
    });
    const brightStars = new THREE.Points(brightGeo, brightStarMat);
    scene.add(brightStars);

    const markerGroup = new THREE.Group();
    const labelGroup = new THREE.Group();
    const arcGroup = new THREE.Group();
    const issGroup = new THREE.Group();
    group.add(markerGroup, labelGroup, arcGroup);
    scene.add(issGroup); // ISS 标记不随地球自转（按真实经纬度定位在惯性空间近似）

    const st = {
      renderer,
      scene,
      camera,
      group,
      markerGroup,
      labelGroup,
      arcGroup,
      issGroup,
      focusAnim: null as { startX: number; startY: number; targetX: number; targetY: number; startTime: number; duration: number } | null,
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
        // 去重降序：DPR 2 的设备是 [2, 1.5, 1]，DPR 1 的设备只有 [1]（无头环境即如此，无法验证降档）
        dprLevels: [...new Set([Math.min(window.devicePixelRatio || 1, 2), 1.5, 1])].sort((a, b) => b - a),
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
      dimStars,
      brightStars,
      brightStarMat,
      raf: 0,
    };
    stateRef.current = st;

    // 2.0 第二阶段调试口：仅开发模式暴露，供冒烟测试读 renderer.info / perf；
    // 生产构建中 import.meta.env.DEV 为 false，分支会被 Vite 消除，不进线上包。
    if (import.meta.env.DEV) {
      (window as unknown as { __POLYGLOBE_GLOBE__?: unknown }).__POLYGLOBE_GLOBE__ = st;
    }


    // Performance Debug 面板：仅 ?perf=1 启用，生产默认关闭。
    // 指标口径：FPS/帧时间来自 rAF 间隔真实采样；纹理内存为已加载纹理
    // 宽×高×4×1.33(mipmap) 估算；CPU/GPU 占用浏览器无标准 API，标不可测，
    // JS heap（Chrome performance.memory）仅作替代参考。
    if (st.perfDebug.enabled) {
      const pd = st.perfDebug;
      const panel = document.createElement("div");
      panel.style.cssText = "position:fixed;left:8px;bottom:8px;z-index:9999;background:rgba(2,6,23,.88);color:#e2e8f0;font:12px/1.5 monospace;padding:10px;border-radius:8px;max-width:92vw";
      panel.innerHTML = `<b>POLYGLOBE Perf Debug</b> <span data-k="stats"></span><br/>
        档位 <button data-tier="high">高</button><button data-tier="balanced">中</button><button data-tier="low">低</button><button data-tier="auto">自动</button><br/>
        场景记录5s <button data-act="idle">空闲</button><button data-act="rotate">旋转</button><button data-act="zoom">缩放</button><button data-act="focus">聚焦</button>
        <button data-k="export">导出JSON</button><div data-k="records"></div>
        <div>CPU/GPU占用: 不可测(无浏览器API) · JS heap见导出</div>`;
      document.body.appendChild(panel);
      pd.panel = panel;
      const statsEl = panel.querySelector('[data-k="stats"]') as HTMLElement;
      const recEl = panel.querySelector('[data-k="records"]') as HTMLElement;
      const texMemMB = () => {
        let bytes = 0; const seen = new Set<unknown>();
        st.scene.traverse((o) => {
          const m = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
          const mats = Array.isArray(m) ? m : m ? [m] : [];
          for (const mat of mats) for (const v of Object.values(mat as unknown as Record<string, unknown>)) {
            const img = (v as THREE.Texture)?.image as { width?: number; height?: number } | undefined;
            if (img?.width && img?.height && !seen.has(v)) { seen.add(v); bytes += img.width * img.height * 4 * 1.33; }
          }
        });
        return Math.round((bytes / 1048576) * 10) / 10;
      };
      const compute = (arr: number[]) => {
        if (!arr.length) return { fps: 0, avgMs: 0, p95Ms: 0, frames: 0 };
        const sorted = [...arr].sort((a, b) => a - b);
        const avg = arr.reduce((a, b) => a + b, 0) / arr.length;
        return { fps: Math.round((1000 / avg) * 10) / 10, avgMs: Math.round(avg * 100) / 100,
          p95Ms: Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] * 100) / 100, frames: arr.length };
      };
      panel.querySelectorAll("[data-tier]").forEach((b) => b.addEventListener("click", () => {
        const t = (b as HTMLElement).dataset.tier!;
        pd.manualTier = t === "auto" ? null : (t as QualityTier);
        if (pd.manualTier) applyTier(pd.manualTier, 0, performance.now());
      }));
      panel.querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", () => {
        const type = (b as HTMLElement).dataset.act!;
        pd.samples = []; pd.renderFrames = 0;
        if (type === "focus") {
          st.focusAnim = { startX: st.group.rotation.x, startY: st.group.rotation.y,
            targetX: 0.5, targetY: st.group.rotation.y + 2.2, startTime: performance.now(), duration: 1200 };
        }
        pd.action = { type, until: performance.now() + 5000 };
        window.setTimeout(() => {
          const rec = { tier: st.quality.tier, manual: !!pd.manualTier, scenario: type,
            ...compute(pd.samples), renderFrames: pd.renderFrames, texMemMB: texMemMB(),
            dpr: st.renderer.getPixelRatio(), size: [mount.clientWidth, mount.clientHeight],
            deviceDpr: window.devicePixelRatio, ua: navigator.userAgent,
            jsHeapMB: (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory
              ? Math.round((performance as unknown as { memory: { usedJSHeapSize: number } }).memory.usedJSHeapSize / 1048576) : null,
            cpuGpu: "不可测", at: new Date().toISOString() };
          pd.records.push(rec);
          recEl.textContent = pd.records.map((r) => `${r.tier}/${r.scenario} ${r.fps}fps avg${r.avgMs}ms p95 ${r.p95Ms}ms`).join(" | ");
        }, 5100);
      }));
      panel.querySelector('[data-k="export"]')!.addEventListener("click", () => {
        const blob = new Blob([JSON.stringify(pd.records, null, 2)], { type: "application/json" });
        const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
        a.download = "polyglobe-perf.json"; a.click();
      });
      pd.timer = window.setInterval(() => {
        const c = compute(pd.samples.slice(-300));
        statsEl.textContent = `${st.quality.tier}${pd.manualTier ? "(手动)" : ""} ${c.fps}fps avg${c.avgMs}ms p95 ${c.p95Ms}ms 纹理~${texMemMB()}MB DPR${st.renderer.getPixelRatio()}`;
      }, 500);
    }

    // ---- 减速模式跟随系统变化（2.0 第四阶段，I8）----
    // 旧代码只在初始化读一次 matchMedia，用户中途在系统设置里开关减速模式
    // 要刷新才生效。现监听 change 事件：开启时立即停惯性、贴合缩放目标值，
    // 聚焦动画下一帧即跳终点（animate 里 reducedMotion 时 t=1）、自转停；
    // 关闭时恢复正常动画。卸载时解绑。
    const rmMq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onReducedMotionChange = () => {
      st.reducedMotion = rmMq.matches;
      if (rmMq.matches) {
        st.inertia = null; // 惯性立即停，不再滑
        st.camera.position.z = st.targetDist; // 缩放立即贴合，不插值
      }
      st.dirty = true;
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

    const onPointerDown = (e: PointerEvent) => {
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
        st.pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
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
        const ratio = st.pinchDist / d;
        // 2.0 第四阶段（I2）：捏合只改缩放目标值，实际距离由 animate 插值逼近，
        // 与滚轮走同一目标值、同一钳制；下限取 max(MIN_DIST, 窄屏 fitDistance)。
        const minD = minZoomDist(st.camera.aspect);
        st.targetDist = THREE.MathUtils.clamp(st.targetDist * ratio, minD, MAX_DIST);
        st.pinchDist = d;
        st.lastInteract = performance.now();
        st.dirty = true; // 缩放目标变了，下一帧必须渲染
        return;
      }
      if (!st.dragging) return;
      const dx = e.clientX - st.lastPointer.x;
      const dy = e.clientY - st.lastPointer.y;
      st.moved += Math.abs(dx) + Math.abs(dy);
      // 地球跟随手指：右拖 → 经度右转，下拖 → 表面向下
      st.group.rotation.y += dx * 0.005;
      st.group.rotation.x = THREE.MathUtils.clamp(
        st.group.rotation.x + dy * 0.005,
        -MAX_PITCH,
        MAX_PITCH,
      );
      // 拖动速度跟踪（2.0 第四阶段，I1）：瞬时角速度按事件时间差换算
      // （不用“每事件固定位移”，高速甩动与低速拖动的体感才一致），
      // 再做 0.35 平滑，释放时作为惯性初速度。
      const nowMs = performance.now();
      const dtMove = Math.max(0.001, Math.min(0.1, (nowMs - st.lastMoveTime) / 1000));
      st.dragVel.x = st.dragVel.x * 0.65 + ((dx * 0.005) / dtMove) * 0.35;
      st.dragVel.y = st.dragVel.y * 0.65 + ((dy * 0.005) / dtMove) * 0.35;
      st.lastMoveTime = nowMs;
      st.lastPointer = { x: e.clientX, y: e.clientY };
      st.lastInteract = performance.now();
      st.dirty = true; // 拖动改了旋转，下一帧必须渲染
    };
    // 屏幕空间点选：标记点与标签点都参与命中，取屏幕上最近的朝向相机的国家。
    // 比射线检测标记精灵更稳：球边标记不再难点的中，且标签文字本身也可点。
    const pickChannelAt = (
      clientX: number,
      clientY: number,
    ): { id: string; x: number; y: number } | null => {
      const rect = el.getBoundingClientRect();
      const p = propsRef.current;
      let best: { id: string; x: number; y: number } | null = null;
      // 2.0 第四阶段（I7）：命中容差按相机距离与 DPR 自适应，不再固定 36px。
      let bestD = pickTolerance(st.camera.position.z, window.devicePixelRatio || 1);
      for (const ch of p.channels) {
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
            best = { id: ch.id, x: sx, y: sy };
          }
        }
      }
      return best;
    };
    const onHoverMove = (e: PointerEvent) => {
      // 只做桌面鼠标悬停；触摸/笔不做长按替代（手机不触发）。
      // 拖动中、聚焦动画中不显示。悬停卡 pointer-events:none，
      // 点击仍穿透到标记，走原有 onSelect → 详情卡 → 站内阅读路径。
      if (e.pointerType !== "mouse" || st.dragging || st.pointers.size > 0 || st.focusAnim) {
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
      const wasPinch = st.pinchDist !== null;
      st.pointers.delete(e.pointerId);
      if (st.pointers.size < 2) st.pinchDist = null;
      if (wasPinch && st.pointers.size === 1) {
        // 双指变单指（I10）：恢复拖动，lastPointer 记剩余手指当前位置，
        // 避免单指继续拖的第一下 dx/dy 从旧 lastPointer 算出而跳一小段。
        // 不判点击、不启动惯性（捏合本身不是拖动释放）。
        const [p] = [...st.pointers.values()];
        st.dragging = true;
        st.moved = 0;
        st.lastPointer = { x: p.x, y: p.y };
        st.dragVel.x = 0;
        st.dragVel.y = 0;
        st.lastMoveTime = performance.now();
        st.lastInteract = performance.now();
        return;
      }
      if (st.dragging && st.moved < 6) {
        // 欧洲聚合簇点击：拉近展开，不选国家
        if (clusterRef.current) {
          const rect = el.getBoundingClientRect();
          const cv = latLonToVec3Into(50, 12, RADIUS * 1.05, _tmpV1)
            .applyEuler(st.group.rotation).project(st.camera);
          const cxp = rect.left + ((cv.x + 1) / 2) * rect.width;
          const cyp = rect.top + ((1 - cv.y) / 2) * rect.height;
          if (cv.z < 1 && Math.hypot(e.clientX - cxp, e.clientY - cyp) < 56) {
            st.targetDist = 5.2;
            st.dragging = false;
            st.lastInteract = performance.now();
            return;
          }
        }
        // 点击（非拖动）：点中则打开国家，点中空白球面则回到全球综合
        const hit = pickChannelAt(e.clientX, e.clientY);
        if (hit) {
          propsRef.current.onSelect(hit.id);
        } else {
          propsRef.current.onEmptyClick?.();
        }
      } else if (st.dragging && st.moved >= 6 && !st.reducedMotion) {
        // 拖动惯性（2.0 第四阶段，I1）：释放速度够大才启动，峰值钳制；
        // 减速模式下不启动。惯性期间 animate 每帧刷新 lastInteract，
        // 惯性结束后再进 3 秒空闲计时，然后才恢复自转。
        const speed = Math.hypot(st.dragVel.x, st.dragVel.y);
        if (speed > INERTIA_MIN_SPEED) {
          const k = Math.min(1, INERTIA_MAX_SPEED / speed);
          st.inertia = { vx: st.dragVel.x * k, vy: st.dragVel.y * k };
        }
      }
      st.dragging = false;
      el.style.cursor = "grab";
      st.lastInteract = performance.now();
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      // 2.0 第四阶段（I2）：滚轮只改缩放目标值，实际距离由 animate 插值逼近，
      // 与捏合走同一目标值、同一钳制；下限取 max(MIN_DIST, 窄屏 fitDistance)。
      const minD = minZoomDist(st.camera.aspect);
      st.targetDist = THREE.MathUtils.clamp(
        st.targetDist * (1 + Math.sign(e.deltaY) * 0.08),
        minD,
        MAX_DIST,
      );
      st.lastInteract = performance.now();
      st.dirty = true; // 缩放目标变了，下一帧必须渲染
    };
    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("pointermove", onPointerMove);
    el.addEventListener("pointermove", onHoverMove);
    el.addEventListener("pointerleave", onPointerLeave);
    el.addEventListener("pointerup", onPointerUp);
    el.addEventListener("pointercancel", onPointerUp);
    el.addEventListener("wheel", onWheel, { passive: false });

    const onResize = () => {
      const w = mount.clientWidth || 800;
      const h = mount.clientHeight || 600;
      st.camera.aspect = w / h;
      st.camera.updateProjectionMatrix();
      st.renderer.setSize(w, h);
      // 窄屏时保证圆盘宽度放得下（只拉远、不替用户拉近）；
      // 目标距离同步抬到下限之上，否则插值会把相机拉回下限以下。
      const fit = fitDistance(w / h);
      if (st.camera.position.z < fit) st.camera.position.z = fit;
      if (st.targetDist < fit) st.targetDist = fit;
      st.dirty = true; // 尺寸变了，下一帧必须渲染
    };
    window.addEventListener("resize", onResize);

    // ---- 动画循环 ----
    const timer = new THREE.Timer();
    // 标签去拥挤：每帧按朝向、球边距离、屏幕碰撞三重淡出。
    // 朝向越正越清晰；锚点越靠近圆盘边缘越淡；与已保留标签重叠的变淡（选中除外）。
    const updateLabelFacing = () => {
      // 脏检查（2.0 第二阶段）：先读一次 rect（浏览器有缓存、无 DOM 写时不强制同步布局），
      // 与旋转角/相机距离/选中态/标签集版本/两组可见性/画布尺寸组成输入快照；
      // 与上次全等则整段跳过——透明度与缩放是这些输入的纯函数，无插值过渡，
      // 结果与重算完全一致。弧线脉动是时间函数，在 animate 里单独跑，不受影响。
      const rect = el.getBoundingClientRect();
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
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const discR = RADIUS * pxPerUnit;
      type Entry = {
        s: THREE.Sprite;
        channelId?: string;
        /** 2.0 第五阶段：Low 档标签裁剪用（只显示选中与 NEW）；
            ISS 条目没有 channelId/hasNew，不参与裁剪。 */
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
          const v = latLonToVec3Into(ud.lat, ud.lon, RADIUS * 1.12, _tmpV2)
            .applyEuler(st.group.rotation)
            .project(st.camera);
          entries.push({
            s,
            channelId: ud.channelId,
            hasNew: ud.hasNew,
            facing,
            sx: rect.left + ((v.x + 1) / 2) * rect.width,
            sy: rect.top + ((1 - v.y) / 2) * rect.height,
            baseW: ud.baseW,
            baseH: ud.baseH,
          });
        }
      };
      collect(st.labelGroup, st.labelGroup.visible);
      collect(st.issGroup, st.issGroup.visible);
      // 优先级：选中的先，其余按朝向降序
      const selectedId = propsRef.current.selectedId;
      entries.sort((a, b) => {
        const aSel = a.channelId === selectedId ? 1 : 0;
        const bSel = b.channelId === selectedId ? 1 : 0;
        return bSel - aSel || b.facing - a.facing;
      });
      const kept: { x: number; y: number; w: number; h: number }[] = [];
      for (const e of entries) {
        // 朝向：0.1 以下不可见，0.7 以上全清晰
        const t = THREE.MathUtils.clamp((e.facing - 0.1) / 0.6, 0, 1);
        const smooth = t * t * (3 - 2 * t);
        // 球边：锚点距圆盘边缘 70px 内渐淡，到边缘完全消失（避免标签半截在球边外）
        const distC = Math.hypot(e.sx - cx, e.sy - cy);
        const edge = THREE.MathUtils.clamp((discR - distC) / 70, 0, 1);
        const edgeE = edge * edge * (3 - 2 * edge);
        let opacity = smooth * edgeE;
        // 碰撞：与已保留标签的屏幕矩形重叠则大幅变淡（选中除外）
        const w = e.baseW * pxPerUnit;
        const h = e.baseH * pxPerUnit;
        const isSel = e.channelId !== undefined && e.channelId === selectedId;
        // 2.0 第五阶段：Low 档标签裁剪——只显示选中与 NEW，其余国家标签隐藏。
        // 这是渲染层过滤：不改标签缓存 key（key 不含档位）、不改点选逻辑
        // （pickChannelAt 不看标签可见性，藏起来的国家标记仍可点）；
        // ISS 条目没有 channelId，不参与裁剪；隐藏的标签不占碰撞保留位。
        // 档位恢复时脏检查（key 含 tier）会重算一次，标签重新出现。
        if (st.quality.tier === "low" && e.channelId !== undefined && !isSel && !e.hasNew) {
          (e.s.material as THREE.SpriteMaterial).opacity = 0;
          e.s.visible = false;
          continue;
        }
        const collides = kept.some(
          (k) => Math.abs(e.sx - k.x) < (w + k.w) / 2 + 12 && Math.abs(e.sy - k.y) < (h + k.h) / 2 + 8,
        );
        if (collides && !isSel) opacity *= 0.08;
        else kept.push({ x: e.sx, y: e.sy, w, h });
        (e.s.material as THREE.SpriteMaterial).opacity = opacity;
        e.s.visible = opacity > 0.02;
        const k = 0.72 + 0.28 * Math.min(1, opacity);
        e.s.scale.set(e.baseW * k, e.baseH * k, 1);
      }
    };
    const animate = (time?: number) => {
      st.raf = requestAnimationFrame(animate);
      // THREE.Timer 必须每帧调 update() 才会推进内部时间；
      // 之前只调 getDelta() 导致 dt 恒为 0，自动旋转与聚焦动画全都不动。
      timer.update(time);
      const dt = Math.min(timer.getDelta(), 0.05);
      const p = propsRef.current;
      const now = performance.now();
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
      // 采样的是 rAF 节奏（静态时循环空转也计入，不只渲染帧），故静态高帧率
      // 不会误降档；循环停止时不采样，恢复时窗口与缓冲都重置（见 startLoop）。
      if (st.perfDebug.enabled) {
        const pd = st.perfDebug;
        const fdt2 = now - (pd as unknown as { lastNow?: number }).lastNow!;
        if ((pd as unknown as { lastNow?: number }).lastNow && fdt2 > 0 && fdt2 <= 1000) {
          pd.samples.push(fdt2);
          if (pd.samples.length > 1200) pd.samples.shift();
        }
        (pd as unknown as { lastNow?: number }).lastNow = now;
        if (pd.action && now < pd.action.until) {
          if (pd.action.type === "rotate") { st.group.rotation.y += dt * 0.5; st.dirty = true; }
          if (pd.action.type === "zoom") { st.targetDist = 6 + 2.2 * Math.sin(now / 700); st.dirty = true; }
          if (pd.action.type === "idle") { st.holdUntil = now + 1000; }
        } else if (pd.action) pd.action = null;
      }
      {
        const perf = st.perf;
        perf.frames += 1;
        const elapsed = now - perf.windowStart;
        if (elapsed >= 1000) {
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
          if (!st.perfDebug.manualTier) evaluateTier(fps60, now);
        }
      }
      // 详情卡刚关闭：保持 8 秒不动再恢复（2.0 第四阶段，I4：旧值 20 秒）
      if (st.prevDetailOpen && !p.detailOpen) {
        st.holdUntil = now + HOLD_AFTER_CLOSE_MS;
      }
      st.prevDetailOpen = p.detailOpen;
      // 缩放平滑（2.0 第四阶段，I2）：相机距离是 animate 的唯一写入方
      // （滚轮/捏合/onResize 只改 targetDist），每帧指数插值逼近目标值；
      // 减速模式下直接贴合，不插值。误差小于 ZOOM_SNAP 时贴合，避免渐近抖动。
      const zoomDz = st.targetDist - st.camera.position.z;
      const zooming = Math.abs(zoomDz) > ZOOM_SNAP;
      if (zooming) {
        if (st.reducedMotion) {
          st.camera.position.z = st.targetDist;
        } else {
          st.camera.position.z += zoomDz * (1 - Math.exp(-dt * ZOOM_LERP_RATE));
          if (Math.abs(st.targetDist - st.camera.position.z) <= ZOOM_SNAP) {
            st.camera.position.z = st.targetDist;
          }
        }
      }
      lodUpdate(now); // 阶段3 LOD：节流检查，运动中不加载
      // 欧洲聚合迟滞：拉远聚合、拉近展开
      {
        const z = st.camera.position.z;
        const want = clusterRef.current ? z > 7.2 : z > 7.8;
        if (want !== clusterRef.current) {
          clusterRef.current = want;
          setClusterMode(want);
        }
      }
      // 聚焦动画：easeInOutCubic 定时缓动，时长按角距离自适应
      // （focusDurationFor，400–1200ms，存在 anim.duration 里）。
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
        const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
        st.group.rotation.x = anim.startX + (anim.targetX - anim.startX) * e;
        st.group.rotation.y = anim.startY + (anim.targetY - anim.startY) * e;
        if (t >= 1) {
          st.group.rotation.x = anim.targetX;
          st.group.rotation.y = anim.targetY;
          st.focusAnim = null;
          // 聚焦到具体国家后保持 12 秒不动（不要刚转过去就把国家转走）；
          // 回到全球综合总览不设保持，空闲即恢复旋转
          // （2.0 第四阶段，I4：旧值 20 秒）
          if (p.selectedId !== null && p.selectedId !== "global") {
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
        st.group.rotation.y += inv.vx * dt;
        st.group.rotation.x = THREE.MathUtils.clamp(
          st.group.rotation.x + inv.vy * dt,
          -MAX_PITCH,
          MAX_PITCH,
        );
        const decay = Math.exp(-dt * INERTIA_DECAY);
        inv.vx *= decay;
        inv.vy *= decay;
        st.lastInteract = now;
        if (Math.hypot(inv.vx, inv.vy) < INERTIA_STOP) st.inertia = null;
      } else if (
        // 自动旋转：开关开、未拖动、未聚焦动画、详情卡未打开、
        // 空闲超 3 秒，且不在聚焦/关卡后的保持期内。
        // 减速模式下不自转（2026-12-11 修）：CSS 的 animation:none 管不到 rAF。
        p.layers.autoRotate &&
        !st.reducedMotion &&
        !st.dragging &&
        !p.detailOpen &&
        now - st.lastInteract > 3000 &&
        now > st.holdUntil
      ) {
        st.group.rotation.y += dt * 0.03 * (p.rotationSpeed ?? 1) * (st.hoverSlow ? 0.2 : 1);
      }
      // 空闲停渲（2026-12-11 修）：只有本帧在动（聚焦/拖动/惯性/缩放插值/自转）
      // 或场景变脏（数据重建/缩放/尺寸变化）时才更新标签与弧线并渲染；
      // 静态时跳过整帧 GPU 工作。时间类状态（holdUntil、聚焦插值）
      // 在上面每帧照常推进，不受此门控影响。
      const rotating =
        !st.focusAnim &&
        !st.inertia &&
        p.layers.autoRotate &&
        !st.reducedMotion &&
        !st.dragging &&
        !p.detailOpen &&
        now - st.lastInteract > 3000 &&
        now > st.holdUntil;
      if (wasFocusing || wasInertial || st.dragging || rotating || zooming || st.dirty) {
        updateLabelFacing();
        // 弧线微动：减速模式下固定 0.3 不脉动。
        // （2.0 第二阶段：弧线已合批为一条 LineSegments，单材质整体脉动；
        // 原先 33 条线逐条相位错开的波浪效果改为同步脉动，见弧线 effect。）
        // 2.0 第五阶段：Low 档弧线隐藏时不写 opacity（组不可见，写了也白写）。
        const arcLine = st.arcGroup.visible
          ? (st.arcGroup.children[0] as THREE.LineSegments | undefined)
          : undefined;
        if (arcLine) {
          const mat = arcLine.material as THREE.LineBasicMaterial;
          mat.opacity = st.reducedMotion ? 0.3 : 0.25 + 0.15 * Math.sin(now / 700);
        }
        // 亮星轻微闪烁（2.0 第三阶段）：只在渲染帧里更新，静止时定格；
        // 减速模式下固定 0.8 不闪。
        if (st.brightStarMat) {
          st.brightStarMat.opacity = st.reducedMotion ? 0.8 : 0.65 + 0.25 * Math.sin(now / 900);
        }
        // 云层缓慢漂移（只在渲染帧推进，静态定格，不破空闲停渲）
        if (st.cloud.visible && !st.reducedMotion) st.cloud.rotation.y += dt * 0.004;
        // 选中标记呼吸脉动
        if (st.selMarker && !st.reducedMotion) {
          const bs = 0.24 + 0.035 * Math.sin(now / 420);
          st.selMarker.scale.set(bs, bs, 1);
        }
        st.renderer.render(st.scene, st.camera);
        if (st.perfDebug.enabled) st.perfDebug.renderFrames += 1;
        st.dirty = false;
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
    //   星空：Low 档暗星层 setDrawRange(0, 300)（无重建）、亮星层隐藏；
    //     恢复时 drawRange 回满格（860）、亮星层重新显示。
    //   标签：Low 档只显示选中与 NEW——渲染层过滤在 updateLabelFacing 里，
    //     这里只让脏检查失效（lastLabelKey 置 null，key 本身也含 tier），
    //     不改标签缓存 key、不改点选逻辑。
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
      if (q.tier === tier) return;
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
      if (dprIdx !== st.perf.dprIndex) {
        st.perf.dprIndex = dprIdx;
        applyDpr(st.perf.dprLevels[dprIdx]);
      }
      st.arcGroup.visible = propsRef.current.layers.arcs && tier !== "low";
      const dimGeo = st.dimStars.geometry as THREE.BufferGeometry;
      const totalStars = (dimGeo.getAttribute("position") as THREE.BufferAttribute).count;
      dimGeo.setDrawRange(0, tier === "low" ? Math.min(LOW_STAR_COUNT, totalStars) : totalStars);
      st.brightStars.visible = tier !== "low";
      st.cloud.visible = tier !== "low" && mount.clientWidth >= 640;
      st.lastLabelKey = null; // 档位变了，标签必须重算一次（Low 裁剪 / 恢复）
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
    let ioVisible = true;
    const startLoop = () => {
      if (st.raf !== 0) return; // 已在跑，不重复启动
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
      animate();
    };
    const stopLoop = () => {
      if (st.raf === 0) return;
      cancelAnimationFrame(st.raf);
      const sunT = (el as unknown as { __sunTimer?: number }).__sunTimer;
      if (sunT) window.clearInterval(sunT);
      st.raf = 0;
    };
    const onVisibilityChange = () => {
      if (document.hidden) stopLoop();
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
    if (!document.hidden) animate();

    return () => {
      cancelAnimationFrame(st.raf);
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
      window.removeEventListener("resize", onResize);
      window.clearTimeout(hoverTimer);
      el.removeEventListener("pointerdown", onPointerDown);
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
      renderer.dispose();
      mount.removeChild(renderer.domElement);
      // 2.0 第二阶段：缓存纹理中未挂在场景上的（理论上不应有，逐出时已 dispose）
      // 在此统一释放；Texture.dispose() 多次调用是安全的（只重复派发事件）。
      (el as unknown as { __lodDispose?: () => void }).__lodDispose?.();
      st.labelCache.forEach((t) => t.dispose());
      st.glowCache.forEach((t) => t.dispose());
      st.issLabelTex?.dispose();
      stateRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- 标记 / 标签随频道数据重建 ----
  // （2.0 第二阶段：纹理缓存——辉光按颜色常驻缓存；标签按 `${id}|${name}|选中态`
  // 缓存，5 分钟轮询只重建变化的，失效的逐出并 dispose。缓存拥有 map 的生命周期，
  // 重建精灵时只 dispose 材质、不碰 map，否则共享纹理会被误删致黑块。
  // “全球综合”不画标签：直接跳过建纹理，不再建完又 dispose。）
  useEffect(() => {
    const st = stateRef.current;
    if (!st) return;
    st.dirty = true; // 场景重建，下一帧必须渲染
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
    if (clusterMode && europe.length > 1) {
      const cpos = latLonToVec3(50, 12, RADIUS * 1.03);
      const cluster = new THREE.Sprite(
        new THREE.SpriteMaterial({ map: dotTex, transparent: true, opacity: 0.9, depthTest: true }),
      );
      cluster.position.copy(cpos);
      cluster.scale.set(0.42, 0.42, 1);
      cluster.userData = { channelId: "__europe_cluster" };
      st.markerGroup.add(cluster);
      const ctex = makeLabelTexture(`欧洲 · ${europe.length}`, false);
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
      if (clusterMode && ch.id !== selectedId && isEuropeCluster(ch.lat, ch.lon)) continue;
      const pos = latLonToVec3(ch.lat, ch.lon, RADIUS * 1.01);
      const isSel = ch.id === selectedId;
      // 标记三级：选中（金、放大呼吸）/ 有新闻（亮）/ 无新闻（暗）；
      // 大小按热度分档封顶 0.17，避免大国标记盖住邻国。
      const heat = ch.heat ?? 10;
      const noNews = heat <= 0;
      const marker = new THREE.Sprite(
        new THREE.SpriteMaterial({
          map: isSel ? selTex : ch.hasNew ? newTex : dotTex,
          transparent: true,
          opacity: isSel ? 1 : noNews ? 0.35 : 0.95,
          depthTest: true,
        }),
      );
      marker.position.copy(pos);
      const s = isSel ? 0.24 : noNews ? 0.09 : Math.min(0.17, 0.11 + heat * 0.004);
      marker.scale.set(s, s, 1);
      if (isSel) st.selMarker = marker;
      marker.userData = { channelId: ch.id };
      st.markerGroup.add(marker);
      // NEW 光晕
      if (ch.hasNew && !isSel) {
        const haloM = new THREE.Sprite(
          new THREE.SpriteMaterial({ map: newTex, transparent: true, opacity: 0.5, depthTest: true }),
        );
        haloM.position.copy(pos);
        haloM.scale.set(0.34, 0.34, 1);
        haloM.userData = { channelId: ch.id };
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
      // 标签世界尺寸：高约 0.15（相对直径 4 的地球），宽按画布比例换算。
      // 亚洲密集区（纬度 5–55、经度 60–145：哈萨克斯坦/蒙古/伊朗/巴基斯坦/
      // 沙特/印度/泰国/越南等）标签再小一档（0.12），给碰撞淡出留出空间；
      // 选中频道不受影响。
      const inAsiaDense = ch.lat >= 5 && ch.lat <= 55 && ch.lon >= 60 && ch.lon <= 145;
      const labelH = inAsiaDense && !isSel ? 0.12 : 0.15;
      const aspect = labelTex.image.width / 64;
      const baseW = labelH * aspect;
      const baseH = labelH;
      label.scale.set(baseW, baseH, 1);
      // 逐帧朝向淡出用的数据（2.0 第五阶段：hasNew 供 Low 档标签裁剪用，
      // 只显示选中与 NEW；不进纹理缓存 key，缓存 key 仍是 id|name|选中态）。
      label.userData = { channelId: ch.id, hasNew: ch.hasNew, lat: ch.lat, lon: ch.lon, baseW, baseH };
      st.labelGroup.add(label);
    }
    // 逐出本轮不再需要的标签纹理（频道删除/改名/选中态翻转后旧 key 失效）
    for (const [key, tex] of [...st.labelCache.entries()]) {
      if (!neededLabelKeys.has(key)) {
        tex.dispose();
        st.labelCache.delete(key);
      }
    }
    // 标签集签名变化 → labelsVersion +1，updateLabelFacing 下次必须重算一次
    const sig = channels.map((c) => `${c.id}|${c.hasNew ? 1 : 0}`).join(";") + `#${selectedId}`;
    if (sig !== st.labelSig) {
      st.labelSig = sig;
      st.labelsVersion++;
    }
    st.markerGroup.visible = layers.markers;
    st.labelGroup.visible = layers.labels;
  }, [channels, selectedId, layers.markers, layers.labels, clusterMode]);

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
    const ch = channels.find((c) => c.id === focus.id);
    if (!ch) return;
    const targetY = -THREE.MathUtils.degToRad(ch.lon);
    const targetX = THREE.MathUtils.clamp(
      THREE.MathUtils.degToRad(ch.lat),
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
    // 已在目标附近且无进行中的动画，不重播（避免轮询反复续 holdUntil）。
    if (st.dragging) return;
    if (!st.focusAnim && angularDistanceDeg(startX, startY, targetX, targetYWrapped) < 0.5) return;
    // 聚焦接管旋转：取消惯性，同一时刻只有一个旋转写入方。
    st.inertia = null;
    st.focusAnim = {
      startX,
      startY,
      targetX,
      targetY: targetYWrapped,
      startTime: performance.now(),
      // 时长按本次角距离自适应：短途 400–600ms、跨半球约 1100ms，
      // 上限 1200ms（见 focusDurationFor）
      duration: focusDurationFor(startX, startY, targetX, targetYWrapped),
    };
    st.lastInteract = performance.now();
  }, [focus]);

  return <div ref={mountRef} className="globe-mount" aria-label="3D 地球" />;
}
