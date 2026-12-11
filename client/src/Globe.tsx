import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { decodeLandMask, isLandCell, LAND_MASK_W, LAND_MASK_H } from "./landMask";

export type GlobeChannel = {
  id: string;
  name: string;
  lat: number;
  lon: number;
  hasNew: boolean;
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
};

const RADIUS = 2;
const MAX_PITCH = 1.15; // ±66°，与原项目一致
const MIN_DIST = 3.4;
const MAX_DIST = 12;

// 窄屏时拉远相机，保证球面圆盘在宽度上放得下：
// 可见宽度 = 2·tan(21°)·z·aspect ≥ 4.3（圆盘直径 4 + 余量），宽屏时保持 6 不变
function fitDistance(aspect: number): number {
  if (aspect >= 1) return 6;
  return Math.max(6, Math.min(MAX_DIST, 5.6 / aspect));
}

/**
 * 聚焦时长按起止视角的大圆角距离自适应（2026-12-11 修，替代固定 1200ms）。
 * 公式：duration = clamp(450 + 2.8 × 角距离(度), 450, 1000) 毫秒。
 * 定标依据：短途（相邻国家约 15–30°）450–530ms，落在复杂动画 400–700ms
 * 规范内；跨半球（约 160°）约 900ms；对跖点（180°）约 954ms——
 * 峰值角速度约 285°/s，与旧 1200ms 转 180° 的峰值 225°/s 同量级，
 * 不会晕；上限 1000ms 兜底（角距离最大 180°，公式值恒 ≤954ms，
 * 上限平时不触发）。0°（重复点同一国家）取下限 450ms。
 */
export function focusDurationFor(startX: number, startY: number, targetX: number, targetY: number): number {
  // 经度差用最短路径（调用方已把 targetY 折到 startY ± π 内，此处再包一层防呆）
  let dLon = targetY - startY;
  dLon = ((dLon + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  const dLat = targetX - startX;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(startX) * Math.cos(targetX) * Math.sin(dLon / 2) ** 2;
  const angleDeg = THREE.MathUtils.radToDeg(2 * Math.asin(Math.min(1, Math.sqrt(a))));
  return Math.round(Math.min(1000, Math.max(450, 450 + 2.8 * angleDeg)));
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

function makeGlobeTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 1024;
  c.height = 512;
  const ctx = c.getContext("2d")!;
  const grad = ctx.createLinearGradient(0, 0, 0, 512);
  grad.addColorStop(0, "#0b1e3a");
  grad.addColorStop(0.5, "#0a2a52");
  grad.addColorStop(1, "#0b1e3a");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 1024, 512);
  // 细微噪点
  for (let i = 0; i < 2600; i++) {
    ctx.fillStyle = `rgba(147,197,253,${Math.random() * 0.08})`;
    ctx.fillRect(Math.random() * 1024, Math.random() * 512, 1.5, 1.5);
  }
  // 陆地：内嵌掩码（等距圆柱）。
  // 注意 three.js 球面 UV 与经度有 +90° 偏移：标记在经度 L 处采样到的画布 x
  // 是 ((L + 90) / 360) * 1024，陆地必须按同一偏移画，否则大陆与标记错位。
  const mask = decodeLandMask();
  const cw = 1024 / LAND_MASK_W;
  const chh = 512 / LAND_MASK_H;
  const landX = (lon: number) => (((lon + 90) % 360) + 360) % 360 / 360 * 1024;
  for (let y = 0; y < LAND_MASK_H; y++) {
    for (let x = 0; x < LAND_MASK_W; x++) {
      if (!isLandCell(mask, x, y)) continue;
      const cx = landX(-179.5 + x);
      const cy = (y / LAND_MASK_H) * 512;
      ctx.fillStyle = "rgba(64, 134, 190, 0.55)";
      ctx.fillRect(cx - 1, cy - 1, cw + 2, chh + 2);
    }
  }
  // 海岸线提亮：与水域相邻的陆地格
  for (let y = 0; y < LAND_MASK_H; y++) {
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
      const cx = landX(-179.5 + x);
      const cy = (y / LAND_MASK_H) * 512;
      ctx.fillStyle = "rgba(147, 197, 253, 0.65)";
      ctx.fillRect(cx, cy, cw, chh);
    }
  }
  // 经纬网格
  ctx.strokeStyle = "rgba(125,211,252,0.28)";
  ctx.lineWidth = 1;
  for (let lon = -180; lon <= 180; lon += 15) {
    const x = ((lon + 180) / 360) * 1024;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, 512);
    ctx.stroke();
  }
  for (let lat = -75; lat <= 75; lat += 15) {
    const y = ((90 - lat) / 180) * 512;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(1024, y);
    ctx.stroke();
  }
  // 赤道加粗
  ctx.strokeStyle = "rgba(125,211,252,0.45)";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(0, 256);
  ctx.lineTo(1024, 256);
  ctx.stroke();
  return new THREE.CanvasTexture(c);
}

export default function Globe({ channels, selectedId, focus, layers, iss, rotationSpeed = 1, detailOpen = false, onSelect, onEmptyClick, onHover }: GlobeProps) {
  const mountRef = useRef<HTMLDivElement>(null);
  // R-11：WebGL 初始化失败（无 WebGL2/驱动异常）时，effect 里抛错不会被
  // 错误边界捕获——改成记 state、在渲染阶段 throw，边界才能兜底显示。
  const [webglError, setWebglError] = useState<Error | null>(null);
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
        2026-12-11 修：时长按角距离自适应（见 focusDurationFor），不再固定 1200ms——
        固定值一刀切：相邻国家小角度也要等 1.2 秒，拖沓；跨半球 700ms 内转完又会晕。
        下限 450ms、上限 1000ms，短途快、长途慢。） */
    focusAnim: {
      startX: number; startY: number; targetX: number; targetY: number; startTime: number;
      /** 本次聚焦的时长（毫秒），聚焦请求时按起止角距离算好，动画循环只读它 */
      duration: number;
    } | null;
    dragging: boolean;
    lastPointer: { x: number; y: number };
    moved: number;
    pointers: Map<number, { x: number; y: number }>;
    pinchDist: number | null;
    lastInteract: number;
    /** 在此时间戳之前不自动旋转：聚焦完成 / 详情卡关闭后保持 20 秒不动 */
    holdUntil: number;
    prevDetailOpen: boolean;
    /** prefers-reduced-motion：CSS 的 animation:none 管不到 rAF 动画，
        自转与弧线脉动必须在这里显式停掉（2026-12-11 修）。 */
    reducedMotion: boolean;
    /** 脏标记（2026-12-11 修，空闲停渲）：场景静态时跳过 renderer.render，
        只在旋转/聚焦/拖动/数据变化/缩放时才渲染，省 GPU 与电量。
        标记/弧线/ISS 重建、缩放、拖动都会把它置 true。 */
    dirty: boolean;
    raf: number;
  } | null>(null);
  const propsRef = useRef({ channels, selectedId, focus, layers, iss, rotationSpeed, detailOpen, onSelect, onEmptyClick, onHover });
  propsRef.current = { channels, selectedId, focus, layers, iss, rotationSpeed, detailOpen, onSelect, onEmptyClick, onHover };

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

    scene.add(new THREE.AmbientLight(0xffffff, 0.75));
    const dir = new THREE.DirectionalLight(0xffffff, 1.4);
    dir.position.set(5, 3, 5);
    scene.add(dir);

    // 地球本体
    const globe = new THREE.Mesh(
      new THREE.SphereGeometry(RADIUS, 72, 48),
      new THREE.MeshPhongMaterial({
        map: makeGlobeTexture(),
        shininess: 18,
        specular: new THREE.Color(0x1e3a5f),
      }),
    );
    group.add(globe);

    // 大气光晕
    const halo = new THREE.Mesh(
      new THREE.SphereGeometry(RADIUS * 1.14, 48, 32),
      new THREE.MeshBasicMaterial({
        color: 0x38bdf8,
        transparent: true,
        opacity: 0.08,
        side: THREE.BackSide,
      }),
    );
    group.add(halo);

    // 星空背景
    const starGeo = new THREE.BufferGeometry();
    const starPos: number[] = [];
    for (let i = 0; i < 900; i++) {
      const v = new THREE.Vector3(
        Math.random() * 2 - 1,
        Math.random() * 2 - 1,
        Math.random() * 2 - 1,
      )
        .normalize()
        .multiplyScalar(18 + Math.random() * 22);
      starPos.push(v.x, v.y, v.z);
    }
    starGeo.setAttribute("position", new THREE.Float32BufferAttribute(starPos, 3));
    scene.add(
      new THREE.Points(
        starGeo,
        new THREE.PointsMaterial({ color: 0xcbd5e1, size: 0.06, transparent: true, opacity: 0.8 }),
      ),
    );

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
      dragging: false,
      lastPointer: { x: 0, y: 0 },
      moved: 0,
      pointers: new Map<number, { x: number; y: number }>(),
      pinchDist: null as number | null,
      lastInteract: 0,
      // 打开时若已选中具体国家（localStorage 恢复），先保持 20 秒不动
      holdUntil:
        propsRef.current.selectedId !== null && propsRef.current.selectedId !== "global"
          ? performance.now() + 20000
          : 0,
      prevDetailOpen: false,
      reducedMotion:
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
      dirty: true, // 首帧必须渲染
      raf: 0,
    };
    stateRef.current = st;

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
        el.style.cursor = "grabbing";
      } else if (st.pointers.size === 2) {
        const [a, b] = [...st.pointers.values()];
        st.pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
        st.dragging = false;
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
        st.camera.position.z = THREE.MathUtils.clamp(
          st.camera.position.z * ratio,
          MIN_DIST,
          MAX_DIST,
        );
        st.pinchDist = d;
        st.lastInteract = performance.now();
        st.dirty = true; // 缩放改了相机，下一帧必须渲染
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
      let bestD = 36; // px 命中容差
      for (const ch of p.channels) {
        // 朝向：旋转后的位置 z > 0 才朝向相机，背面不可点
        const dir = latLonToVec3(ch.lat, ch.lon, 1).applyEuler(st.group.rotation);
        if (dir.z <= 0.03) continue;
        for (const r of [RADIUS * 1.01, RADIUS * 1.12]) {
          const v = latLonToVec3(ch.lat, ch.lon, r).applyEuler(st.group.rotation).project(st.camera);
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
      if (hit.id === hoverShown) {
        // 已显示：只更新位置（标记随自转微移），并刷新空闲计时避免地球转走
        st.lastInteract = now;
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
        st.lastInteract = performance.now();
        propsRef.current.onHover?.({ id, x, y });
      }, 300);
    };
    const onPointerLeave = () => {
      clearHover();
      el.style.cursor = "grab";
    };
    const onPointerUp = (e: PointerEvent) => {
      st.pointers.delete(e.pointerId);
      if (st.pointers.size < 2) st.pinchDist = null;
      if (st.dragging && st.moved < 6) {
        // 点击（非拖动）：点中则打开国家，点中空白球面则回到全球综合
        const hit = pickChannelAt(e.clientX, e.clientY);
        if (hit) {
          propsRef.current.onSelect(hit.id);
        } else {
          propsRef.current.onEmptyClick?.();
        }
      }
      st.dragging = false;
      el.style.cursor = "grab";
      st.lastInteract = performance.now();
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      st.camera.position.z = THREE.MathUtils.clamp(
        st.camera.position.z * (1 + Math.sign(e.deltaY) * 0.08),
        MIN_DIST,
        MAX_DIST,
      );
      st.lastInteract = performance.now();
      st.dirty = true; // 缩放改了相机，下一帧必须渲染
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
      // 窄屏时保证圆盘宽度放得下（只拉远、不替用户拉近）
      const fit = fitDistance(w / h);
      if (st.camera.position.z < fit) st.camera.position.z = fit;
      st.dirty = true; // 尺寸变了，下一帧必须渲染
    };
    window.addEventListener("resize", onResize);

    // ---- 动画循环 ----
    const timer = new THREE.Timer();
    // 标签去拥挤：每帧按朝向、球边距离、屏幕碰撞三重淡出。
    // 朝向越正越清晰；锚点越靠近圆盘边缘越淡；与已保留标签重叠的变淡（选中除外）。
    const updateLabelFacing = () => {
      const rect = el.getBoundingClientRect();
      const pxPerUnit =
        rect.height / 2 / (Math.tan(THREE.MathUtils.degToRad(21)) * st.camera.position.z);
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const discR = RADIUS * pxPerUnit;
      type Entry = {
        s: THREE.Sprite;
        channelId?: string;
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
          const ud = s.userData as { channelId?: string; lat?: number; lon?: number; baseW?: number; baseH?: number };
          if (ud.lat === undefined || ud.lon === undefined || ud.baseW === undefined || ud.baseH === undefined) continue;
          const facing = latLonToVec3(ud.lat, ud.lon, 1).applyEuler(st.group.rotation).z;
          const v = latLonToVec3(ud.lat, ud.lon, RADIUS * 1.12)
            .applyEuler(st.group.rotation)
            .project(st.camera);
          entries.push({
            s,
            channelId: ud.channelId,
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
      // 详情卡刚关闭：保持 20 秒不动再恢复
      if (st.prevDetailOpen && !p.detailOpen) {
        st.holdUntil = now + 20000;
      }
      st.prevDetailOpen = p.detailOpen;
      // 聚焦动画：easeInOutCubic 定时缓动，时长按角距离自适应
      // （focusDurationFor，450–1000ms，存在 anim.duration 里）。
      // 可打断：新聚焦以当前插值角度为起点重开（见聚焦 effect），
      // 拖动/点击在 pointerdown 当场取消，松手不续播。
      // 减速模式下直接跳到终点（t=1），不播旋转。
      // wasFocusing：本帧开始时正在聚焦——即使本帧内动画刚好播完
      // （focusAnim 置 null），终点那一帧也必须渲染出来，不能跳过。
      const wasFocusing = st.focusAnim !== null;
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
          // 聚焦到具体国家后保持 20 秒不动（不要刚转过去就把国家转走）；
          // 回到全球综合总览不设保持，空闲即恢复旋转
          if (p.selectedId !== null && p.selectedId !== "global") {
            st.holdUntil = now + 20000;
          }
        }
      } else if (
        // 自动旋转：开关开、未拖动、未聚焦动画、详情卡未打开、
        // 空闲超 3 秒，且不在聚焦/关卡后的 20 秒保持期内。
        // 减速模式下不自转（2026-12-11 修）：CSS 的 animation:none 管不到 rAF。
        p.layers.autoRotate &&
        !st.reducedMotion &&
        !st.dragging &&
        !p.detailOpen &&
        now - st.lastInteract > 3000 &&
        now > st.holdUntil
      ) {
        st.group.rotation.y += dt * 0.03 * (p.rotationSpeed ?? 1);
      }
      // 空闲停渲（2026-12-11 修）：只有本帧在动（聚焦/拖动/自转）
      // 或场景变脏（数据重建/缩放/尺寸变化）时才更新标签与弧线并渲染；
      // 静态时跳过整帧 GPU 工作。时间类状态（holdUntil、聚焦插值）
      // 在上面每帧照常推进，不受此门控影响。
      const rotating =
        !st.focusAnim &&
        p.layers.autoRotate &&
        !st.reducedMotion &&
        !st.dragging &&
        !p.detailOpen &&
        now - st.lastInteract > 3000 &&
        now > st.holdUntil;
      if (wasFocusing || st.dragging || rotating || st.dirty) {
        updateLabelFacing();
        // 弧线微动：减速模式下固定 0.3 不脉动
        st.arcGroup.children.forEach((child, i) => {
          const mat = (child as THREE.Line).material as THREE.LineBasicMaterial;
          mat.opacity = st.reducedMotion ? 0.3 : 0.25 + 0.15 * Math.sin(performance.now() / 700 + i);
        });
        st.renderer.render(st.scene, st.camera);
        st.dirty = false;
      }
    };
    animate();

    return () => {
      cancelAnimationFrame(st.raf);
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
      stateRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- 标记 / 标签随频道数据重建 ----
  useEffect(() => {
    const st = stateRef.current;
    if (!st) return;
    st.dirty = true; // 场景重建，下一帧必须渲染
    const dotTex = makeGlowTexture("#7dd3fc");
    const newTex = makeGlowTexture("#f0abfc");
    const selTex = makeGlowTexture("#facc15");
    // 清理旧的：共享纹理（dot/new/sel 三张）只 dispose 一次，
    // 之前每个精灵都 dispose 同一张纹理，属于重复释放。
    const mapsToDispose = new Set<THREE.Texture>();
    for (const child of [...st.markerGroup.children, ...st.labelGroup.children]) {
      const sprite = child as THREE.Sprite;
      if (sprite.material.map) mapsToDispose.add(sprite.material.map);
      sprite.material.dispose();
    }
    mapsToDispose.forEach((t) => t.dispose());
    st.markerGroup.clear();
    st.labelGroup.clear();
    for (const ch of channels) {
      const pos = latLonToVec3(ch.lat, ch.lon, RADIUS * 1.01);
      const isSel = ch.id === selectedId;
      const marker = new THREE.Sprite(
        new THREE.SpriteMaterial({
          map: isSel ? selTex : ch.hasNew ? newTex : dotTex,
          transparent: true,
          depthTest: true,
        }),
      );
      marker.position.copy(pos);
      const s = isSel ? 0.22 : 0.15;
      marker.scale.set(s, s, 1);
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
      const labelTex = makeLabelTexture(ch.name, isSel);
      // “全球综合”不是国家，位置（22°N, 60°E）正落在欧亚标签密集区：
      // 不在球面上画它的标签，避免参与拥挤；标记保留可点，频道列表里仍可选。
      if (ch.id !== "global") {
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
        // 逐帧朝向淡出用的数据
        label.userData = { channelId: ch.id, lat: ch.lat, lon: ch.lon, baseW, baseH };
        st.labelGroup.add(label);
      } else {
        labelTex.dispose();
      }
    }
    st.markerGroup.visible = layers.markers;
    st.labelGroup.visible = layers.labels;
  }, [channels, selectedId, layers.markers, layers.labels]);

  // ---- 弧线：选中国家连向其他国家 ----
  useEffect(() => {
    const st = stateRef.current;
    if (!st) return;
    st.dirty = true; // 场景重建，下一帧必须渲染
    for (const child of [...st.arcGroup.children]) {
      const line = child as THREE.Line;
      line.geometry.dispose();
      (line.material as THREE.Material).dispose();
    }
    st.arcGroup.clear();
    st.arcGroup.visible = layers.arcs;
    if (!layers.arcs || !selectedId) return;
    const from = channels.find((c) => c.id === selectedId);
    if (!from) return;
    const a = latLonToVec3(from.lat, from.lon, RADIUS * 1.01);
    for (const ch of channels) {
      if (ch.id === selectedId) continue;
      const b = latLonToVec3(ch.lat, ch.lon, RADIUS * 1.01);
      const mid = a.clone().add(b).multiplyScalar(0.5).normalize().multiplyScalar(RADIUS * 1.35);
      const curve = new THREE.QuadraticBezierCurve3(a, mid, b);
      const geo = new THREE.BufferGeometry().setFromPoints(curve.getPoints(40));
      const line = new THREE.Line(
        geo,
        new THREE.LineBasicMaterial({ color: 0x67e8f9, transparent: true, opacity: 0.3 }),
      );
      st.arcGroup.add(line);
    }
  }, [channels, selectedId, layers.arcs]);

  // ---- ISS 标记 ----
  useEffect(() => {
    const st = stateRef.current;
    if (!st) return;
    st.dirty = true; // 场景重建，下一帧必须渲染
    for (const child of [...st.issGroup.children]) {
      const sprite = child as THREE.Sprite;
      sprite.material.map?.dispose();
      sprite.material.dispose();
    }
    st.issGroup.clear();
    st.issGroup.visible = layers.iss;
    if (!layers.iss || !iss) return;
    const pos = latLonToVec3(iss.lat, iss.lon, RADIUS * 1.06);
    const dot = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: makeGlowTexture("#fb923c"), transparent: true, depthTest: false }),
    );
    dot.position.copy(pos);
    dot.scale.set(0.3, 0.3, 1);
    // 朝向淡出用：ISS 在地球背面时连同标签一起藏起
    dot.userData = { lat: iss.lat, lon: iss.lon, baseW: 0.3, baseH: 0.3 };
    st.issGroup.add(dot);
    const labelTex = makeLabelTexture("ISS", true);
    const label = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: labelTex, transparent: true, depthTest: false }),
    );
    // 标签抬到 1.24，减少与日本/印尼一带国家标签的重叠
    label.position.copy(latLonToVec3(iss.lat, iss.lon, RADIUS * 1.24));
    const issAspect = labelTex.image.width / 64;
    const issBaseW = 0.15 * issAspect;
    const issBaseH = 0.15;
    label.scale.set(issBaseW, issBaseH, 1);
    label.userData = { lat: iss.lat, lon: iss.lon, baseW: issBaseW, baseH: issBaseH };
    st.issGroup.add(label);
  }, [iss, layers.iss]);

  // ---- 聚焦请求：转到指定国家 ----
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
    st.focusAnim = {
      startX,
      startY,
      targetX,
      targetY: startY + dy,
      startTime: performance.now(),
      // 时长按本次角距离自适应：短途 450–600ms、跨半球约 900ms，
      // 上限 1000ms（见 focusDurationFor）
      duration: focusDurationFor(startX, startY, targetX, startY + dy),
    };
    st.lastInteract = performance.now();
  }, [focus, channels]);

  return <div ref={mountRef} className="globe-mount" aria-label="3D 地球" />;
}
