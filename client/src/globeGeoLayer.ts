/**
 * POLYGLOBE AI — 地球地理叠加层（国界高亮 / 一级行政区 / 城市 / 局部高清影像）
 * 独立于 Globe.tsx 主渲染逻辑，只往传入的 THREE.Group 里加自己的子节点。
 */
import * as THREE from "three";
import {
  citiesOfCountry, loadAdmin1, getCountry,
  type Admin1Payload, type CityFeature, type CountryFeature, type ProvinceFeature,
} from "./geo";

const RAD = Math.PI / 180;

export type GeoOverlayOptions = {
  radius: number;
  invalidate: () => void;
  /** 由 Globe 注入：用与地球相同的着色器（昼夜/云影/夜灯）生成局部高清层材质 */
  makeDetailMaterial?: (tex: THREE.Texture) => THREE.Material | null;
};

export type GeoOverlay = {
  group: THREE.Group;
  setCountry(code: string | null): void;
  current(): { code: string | null; admin1: Admin1Payload | null };
  update(camera: THREE.PerspectiveCamera, quat: THREE.Quaternion, now: number, viewportW: number, viewportH: number): void;
  dispose(): void;
};

function latLonToVec3(lat: number, lon: number, r: number, out: THREE.Vector3): THREE.Vector3 {
  const phi = lat * RAD, lam = lon * RAD;
  const c = Math.cos(phi);
  return out.set(r * c * Math.sin(lam), r * Math.sin(phi), r * c * Math.cos(lam));
}

function pushRingSegments(ring: number[], r: number, out: number[]): void {
  const n = ring.length / 2;
  if (n < 2) return;
  const a = new THREE.Vector3(), b = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    latLonToVec3(ring[i * 2 + 1], ring[i * 2], r, a);
    latLonToVec3(ring[j * 2 + 1], ring[j * 2], r, b);
    out.push(a.x, a.y, a.z, b.x, b.y, b.z);
  }
}

function makeLineSegments(positions: number[], color: number, opacity: number, rOrder = 2): THREE.LineSegments {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  const mat = new THREE.LineBasicMaterial({
    color, transparent: true, opacity, depthWrite: false, depthTest: true,
  });
  const line = new THREE.LineSegments(geo, mat);
  line.renderOrder = rOrder;
  line.frustumCulled = false;
  return line;
}

function makeTextSprite(text: string, opts: { color?: string; bg?: string; fontSize?: number; weight?: number } = {}) {
  const fontSize = opts.fontSize ?? 40;
  const pad = 10;
  const font = `${opts.weight ?? 600} ${fontSize}px "Microsoft YaHei", "PingFang SC", system-ui, sans-serif`;
  const measureCanvas = document.createElement("canvas");
  const mctx = measureCanvas.getContext("2d")!;
  mctx.font = font;
  const w = Math.max(16, Math.ceil(mctx.measureText(text).width));
  const cw = w + pad * 2;
  const ch = fontSize + pad * 2;
  const canvas = document.createElement("canvas");
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext("2d")!;
  ctx.font = font;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  if (opts.bg) {
    ctx.fillStyle = opts.bg;
    roundRect(ctx, 1, 1, cw - 2, ch - 2, 8);
    ctx.fill();
  }
  ctx.lineWidth = 5;
  ctx.strokeStyle = "rgba(2,8,23,.9)";
  ctx.strokeText(text, cw / 2, ch / 2 + 1);
  ctx.fillStyle = opts.color ?? "#e0f2fe";
  ctx.fillText(text, cw / 2, ch / 2 + 1);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false, depthWrite: false, opacity: 1 });
  const sprite = new THREE.Sprite(mat);
  sprite.userData.textW = cw / ch; // 宽高比
  return sprite;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

type LabelEntry = {
  sprite: THREE.Sprite;
  pos: THREE.Vector3; // 局部单位方向（未乘半径）
  minZ: number;
  maxZ: number;
  /** 屏幕像素高度（恒定屏幕大小） */
  px: number;
  minFacing: number;
};

export function createGeoOverlay(opts: GeoOverlayOptions): GeoOverlay {
  const R = opts.radius;
  const group = new THREE.Group();
  group.name = "geo-overlay";
  const outlineGroup = new THREE.Group();
  const adminGroup = new THREE.Group();
  const labelGroup = new THREE.Group();
  const cityGroup = new THREE.Group();
  const detailGroup = new THREE.Group();
  group.add(outlineGroup, adminGroup, labelGroup, cityGroup, detailGroup);
  labelGroup.renderOrder = 5;

  let code: string | null = null;
  let admin1: Admin1Payload | null = null;
  let labels: LabelEntry[] = [];
  let cityLabels: LabelEntry[] = [];
  // 城市发光点：默认无 map 的 Sprite 会渲染成实心方块（拉近后变成大色块），
  // 因此使用径向渐变圆点纹理，并按相机距离维持恒定屏幕像素大小。
  let dots: { sprite: THREE.Sprite; px: number }[] = [];
  let dotTexture: THREE.Texture | null = null;
  function getDotTexture(): THREE.Texture {
    if (dotTexture) return dotTexture;
    const c = document.createElement("canvas");
    c.width = c.height = 48;
    const ctx = c.getContext("2d")!;
    const g = ctx.createRadialGradient(24, 24, 0, 24, 24, 24);
    g.addColorStop(0, "rgba(255,255,255,1)");
    g.addColorStop(0.32, "rgba(255,255,255,.95)");
    g.addColorStop(0.55, "rgba(255,255,255,.35)");
    g.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 48, 48);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    dotTexture = tex;
    return tex;
  }
  let loadToken = 0;
  let detailToken = 0;
  let detailTexture: THREE.Texture | null = null;
  let detailMesh: THREE.Mesh | null = null;
  let detailMaterial: THREE.Material | null = null;
  let disposed = false;

  // 复用的临时向量
  const _v = new THREE.Vector3();

  function clearGroup(g: THREE.Group) {
    for (const child of [...g.children]) {
      g.remove(child);
      const mesh = child as unknown as THREE.Mesh;
      if (mesh.geometry) mesh.geometry.dispose();
      const mat = (mesh as unknown as THREE.Sprite).material as THREE.Material | THREE.Material[] | undefined;
      const mats = Array.isArray(mat) ? mat : mat ? [mat] : [];
      for (const m of mats) {
        const map = (m as THREE.SpriteMaterial).map;
        if (map && map !== dotTexture) map.dispose();
        m.dispose();
      }
    }
  }

  function buildOutline(country: CountryFeature) {
    clearGroup(outlineGroup);
    const positions: number[] = [];
    for (const poly of country.polys) {
      for (const ring of poly) pushRingSegments(ring, R * 1.0035, positions);
    }
    if (!positions.length) return;
    const line = makeLineSegments(positions, 0x7dd3fc, 0.92, 3);
    (line.material as THREE.LineBasicMaterial).toneMapped = false;
    outlineGroup.add(line);
    // 柔光第二层：稍粗的暖白细线（仅视觉层次，仍为同一几何体）
    const glow = new THREE.LineSegments(line.geometry, new THREE.LineBasicMaterial({
      color: 0xf0f9ff, transparent: true, opacity: 0.32, depthWrite: false,
    }));
    glow.scale.setScalar(1.0009);
    glow.renderOrder = 3;
    glow.frustumCulled = false;
    outlineGroup.add(glow);
  }

  function buildAdminAndCities(payload: Admin1Payload | null, iso: string, token: number) {
    clearGroup(adminGroup);
    clearGroup(labelGroup);
    clearGroup(cityGroup);
    labels = [];
    cityLabels = [];
    if (!payload || token !== loadToken || iso !== code) return;

    // 行政区边界
    const positions: number[] = [];
    for (const prov of payload.provinces) {
      for (const poly of prov.polys) {
        for (const ring of poly) pushRingSegments(ring, R * 1.0019, positions);
      }
    }
    if (positions.length) {
      adminGroup.add(makeLineSegments(positions, 0x93c5fd, 0.5, 2));
    }

    // 行政区名称精灵（最多 80 个，避免小国/碎省过多）
    const provs = [...payload.provinces]
      .filter((p) => p.c[0] >= -180 && p.c[0] <= 180 && p.c[1] >= -85 && p.c[1] <= 85)
      .sort((a, b) => (b.polys[0]?.[0]?.length ?? 0) - (a.polys[0]?.[0]?.length ?? 0))
      .slice(0, 80);
    for (const prov of provs) {
      const sprite = makeTextSprite(prov.name, { fontSize: 34, color: "#dbeafe" });
      const pos = latLonToVec3(prov.c[1], prov.c[0], 1, new THREE.Vector3());
      sprite.position.copy(pos).multiplyScalar(R * 1.028);
      sprite.material.opacity = 0;
      sprite.visible = false;
      sprite.renderOrder = 5;
      labelGroup.add(sprite);
      labels.push({
        sprite, pos,
        minZ: 2.04, maxZ: 4.75,
        px: 15, minFacing: 0.32,
      });
    }

    // 主要城市：发光点 + 标签
    clearDots();
    const cities: CityFeature[] = citiesOfCountry(iso, 16);
    for (const city of cities) {
      const pos = latLonToVec3(city.c[1], city.c[0], 1, new THREE.Vector3());
      const dot = new THREE.Sprite(new THREE.SpriteMaterial({
        map: getDotTexture(),
        color: city.cap ? 0xfde68a : 0x7dd3fc,
        transparent: true, opacity: 0.95, depthWrite: false, depthTest: false,
      }));
      dot.position.copy(pos).multiplyScalar(R * 1.012);
      dot.renderOrder = 4;
      cityGroup.add(dot);
      dots.push({ sprite: dot, px: city.cap ? 9 : 6 });
      const sprite = makeTextSprite(city.n, { fontSize: 32, color: city.cap ? "#fef3c7" : "#e2e8f0" });
      sprite.position.copy(pos).multiplyScalar(R * 1.034);
      sprite.material.opacity = 0;
      sprite.visible = false;
      sprite.renderOrder = 6;
      cityGroup.add(sprite);
      cityLabels.push({
        sprite, pos,
        minZ: 2.04, maxZ: 5.2,
        px: 13, minFacing: 0.25,
      });
    }
    opts.invalidate();
  }

  function clearDots() {
    dots = [];
  }

  // ── 局部高清层（NASA GIBS Blue Marble，按国家包围盒拼 512px 瓦片） ──
  // GIBS EPSG:4326 "500m" 瓦片矩阵（来自 WMTSCapabilities.xml，非 2^n 规则）
  const GIBS_MATRIX: ReadonlyArray<readonly [number, number]> = [
    [2, 1], [3, 2], [5, 3], [10, 5], [20, 10], [40, 20], [80, 40], [160, 80],
  ];
  function tilePlan(country: CountryFeature): {
    level: number; col0: number; col1: number; row0: number; row1: number; colSpan: number; rowSpan: number;
  } | null {
    const [minLon, minLat, maxLon, maxLat] = country.bbox;
    const padLon = Math.max(0.6, (maxLon - minLon) * 0.12);
    const padLat = Math.max(0.6, (maxLat - minLat) * 0.12);
    const a = Math.max(-179.9, minLon - padLon), b = Math.min(179.9, maxLon + padLon);
    const c = Math.max(-85, minLat - padLat), d = Math.min(85, maxLat + padLat);
    const maxTiles = typeof window !== "undefined" && window.innerWidth < 800 ? 24 : 48;
    for (let level = 7; level >= 1; level--) {
      const [colsTotal, rowsTotal] = GIBS_MATRIX[level];
      const colSpan = 360 / colsTotal;
      const rowSpan = 180 / rowsTotal;
      const col0 = Math.floor((a + 180) / colSpan);
      const col1 = Math.min(colsTotal - 1, Math.floor((b + 180) / colSpan));
      const row0 = Math.floor((90 - d) / rowSpan);
      const row1 = Math.min(rowsTotal - 1, Math.floor((90 - c) / rowSpan));
      const cols = col1 - col0 + 1, rows = row1 - row0 + 1;
      if (cols * rows <= maxTiles && cols >= 1 && rows >= 1) {
        return { level, col0, col1, row0, row1, colSpan, rowSpan };
      }
    }
    return null;
  }

  function clearDetail() {
    detailToken++;
    if (detailMesh) {
      detailGroup.remove(detailMesh);
      detailMesh.geometry.dispose();
      detailMesh = null;
    }
    detailMaterial?.dispose();
    detailMaterial = null;
    detailTexture?.dispose();
    detailTexture = null;
  }

  async function loadDetail(country: CountryFeature, token: number) {
    clearDetail();
    if (!opts.makeDetailMaterial) return;
    const plan = tilePlan(country);
    if (!plan) return;
    const { level, col0, col1, row0, row1, colSpan, rowSpan } = plan;
    const cols = col1 - col0 + 1, rows = row1 - row0 + 1;
    const W = cols * 512, H = rows * 512;
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const myToken = ++detailToken;
    try {
      const jobs: Promise<ImageBitmap>[] = [];
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          jobs.push(
            fetch(`/api/geo/detail/${level}/${row0 + r}/${col0 + c}`).then(async (res) => {
              if (!res.ok) throw new Error(`tile ${res.status}`);
              return await createImageBitmap(await res.blob());
            }),
          );
        }
      }
      const bitmaps = await Promise.all(jobs);
      if (disposed || token !== loadToken || myToken !== detailToken) {
        for (const b of bitmaps) b.close();
        return;
      }
      // 色调对齐 8k 底图：GIBS Blue Marble 比底图略偏灰偏冷，先提饱和/对比并轻微暖调
      ctx.filter = "saturate(1.18) contrast(1.03) brightness(0.98)";
      bitmaps.forEach((bmp, i) => {
        const r = Math.floor(i / cols), c = i % cols;
        ctx.drawImage(bmp, c * 512, r * 512, 512, 512);
        bmp.close();
      });
      ctx.filter = "none";
      // 再对四周做羽化，避免出现矩形拼缝
      ctx.globalCompositeOperation = "multiply";
      ctx.fillStyle = "rgb(242, 232, 220)";
      ctx.fillRect(0, 0, W, H);
      ctx.globalCompositeOperation = "destination-out";
      const feather = Math.max(20, Math.round(Math.min(W, H) * 0.10));
      let g = ctx.createLinearGradient(0, 0, feather, 0);
      g.addColorStop(0, "rgba(0,0,0,1)"); g.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = g; ctx.fillRect(0, 0, feather, H);
      g = ctx.createLinearGradient(W, 0, W - feather, 0);
      g.addColorStop(0, "rgba(0,0,0,1)"); g.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = g; ctx.fillRect(W - feather, 0, feather, H);
      g = ctx.createLinearGradient(0, 0, 0, feather);
      g.addColorStop(0, "rgba(0,0,0,1)"); g.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, feather);
      g = ctx.createLinearGradient(0, H, 0, H - feather);
      g.addColorStop(0, "rgba(0,0,0,1)"); g.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = g; ctx.fillRect(0, H - feather, W, feather);
      ctx.globalCompositeOperation = "source-over";
    } catch {
      return; // 瓦片不可达：静默回退 8k 底图，不报错不阻塞交互
    }
    if (disposed || token !== loadToken || myToken !== detailToken) return;
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = true;
    tex.anisotropy = 8;
    const material = opts.makeDetailMaterial(tex);
    if (!material) { tex.dispose(); return; }

    const lonMin = col0 * colSpan - 180;
    const lonMax = (col1 + 1) * colSpan - 180;
    const latMax = 90 - row0 * rowSpan;
    const latMin = 90 - (row1 + 1) * rowSpan;
    const segX = cols * 10, segY = rows * 10;
    const pos: number[] = [], nor: number[] = [], uvs: number[] = [], idx: number[] = [];
    const v = new THREE.Vector3();
    for (let j = 0; j <= segY; j++) {
      const lat = latMax + ((latMin - latMax) * j) / segY;
      for (let i = 0; i <= segX; i++) {
        const lon = lonMin + ((lonMax - lonMin) * i) / segX;
        latLonToVec3(lat, lon, R * 1.0006, v);
        pos.push(v.x, v.y, v.z);
        v.normalize();
        nor.push(v.x, v.y, v.z);
        uvs.push((lon + 90) / 360, (lat + 90) / 180);
      }
    }
    for (let j = 0; j < segY; j++) {
      for (let i = 0; i < segX; i++) {
        const a = j * (segX + 1) + i;
        const b = a + 1;
        const c = a + segX + 1;
        const d = c + 1;
        idx.push(a, c, b, b, c, d);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute("normal", new THREE.Float32BufferAttribute(nor, 3));
    geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
    geo.setIndex(idx);
    const mesh = new THREE.Mesh(geo, material);
    mesh.renderOrder = 1;
    mesh.frustumCulled = false;
    detailTexture = tex;
    detailMaterial = material;
    detailMesh = mesh;
    detailGroup.add(mesh);
    opts.invalidate();
  }

  function setCountry(next: string | null) {
    if (next === code) return;
    code = next;
    loadToken++;
    const token = loadToken;
    admin1 = null;
    clearGroup(outlineGroup);
    clearGroup(adminGroup);
    clearGroup(labelGroup);
    clearGroup(cityGroup);
    labels = [];
    cityLabels = [];
    clearDetail();
    if (!next) { opts.invalidate(); return; }
    const country = getCountry(next);
    if (!country) { opts.invalidate(); return; }
    buildOutline(country);
    void loadAdmin1(next).then((payload) => {
      if (token !== loadToken || disposed) return;
      admin1 = payload;
      buildAdminAndCities(payload, next, token);
      opts.invalidate();
    });
    void loadDetail(country, token);
    opts.invalidate();
  }

  function update(camera: THREE.PerspectiveCamera, quat: THREE.Quaternion, now: number, viewportW: number, viewportH: number) {
    const cameraZ = camera.position.z;
    // 标签：按朝向淡出 + 按缩放级别显隐 + 屏幕空间避让（省名优先，城市名避让已占位标签）
    const placed: { x: number; y: number; hw: number }[] = [];
    updateLabels(labels, cameraZ, quat, camera, viewportW, viewportH, placed);
    updateLabels(cityLabels, cameraZ, quat, camera, viewportW, viewportH, placed);
    // 城市圆点：恒定屏幕像素大小（随相机距离缩放）
    {
      const halfH = Math.max(0.01, (cameraZ - R) * Math.tan((42 * Math.PI) / 360));
      for (const d of dots) {
        const k = (2 * halfH * d.px) / viewportH;
        d.sprite.scale.set(k, k, 1);
        d.sprite.visible = cameraZ < 5.6;
      }
    }
    // 行政区边界：贴近地表才显示，避免全球视角杂乱
    adminGroup.visible = cameraZ < 5.2;
  }

  function updateLabels(
    list: LabelEntry[], cameraZ: number, quat: THREE.Quaternion,
    camera: THREE.PerspectiveCamera, viewportW: number, viewportH: number,
    placed: { x: number; y: number; hw: number }[],
  ) {
    // 透视：相机前方地表处视口半高的世界尺寸 = (cameraZ - R) * tan(fov/2)
    const halfH = Math.max(0.01, (cameraZ - R) * Math.tan((42 * Math.PI) / 360));
    const list1: { e: LabelEntry; spr: THREE.Sprite; x: number; y: number; k: number; w: number }[] = [];
    for (const e of list) {
      const spr = e.sprite;
      spr.visible = false;
      if (cameraZ > e.maxZ || cameraZ < e.minZ) continue;
      _v.copy(e.pos);
      const facing = _v.applyQuaternion(quat).z;
      if (facing < e.minFacing) continue;
      const edgeFade = Math.min(1, (facing - e.minFacing) / 0.22);
      const zoomFade = Math.min(1, (e.maxZ - cameraZ) / 0.35 + 0.15, (cameraZ - e.minZ) / 0.1);
      const opacity = Math.max(0, Math.min(1, Math.min(edgeFade, zoomFade)));
      if (opacity <= 0.02) continue;
      // 恒定屏幕像素高度：世界高度 = 2*halfH * (px / viewportHeight)
      const k = (2 * halfH * e.px) / viewportH;
      const w = k * (spr.userData.textW as number);
      // 投影到屏幕做避让
      _v.copy(spr.position).applyQuaternion(quat);
      if (_v.z <= 0) continue;
      _v.project(camera);
      if (_v.z < -1 || _v.z > 1) continue;
      const x = ((_v.x + 1) / 2) * viewportW;
      const y = ((1 - _v.y) / 2) * viewportH;
      if (x < -60 || x > viewportW + 60 || y < -30 || y > viewportH + 30) continue;
      list1.push({ e, spr, x, y, k, w });
    }
    // 保持列表原有优先级（省名按面积降序），贪心占位
    for (const item of list1) {
      const { e, spr, x, y, k } = item;
      const pxW = e.px * (spr.userData.textW as number);
      const hw = pxW / 2;
      let clash = false;
      for (const q of placed) {
        if (Math.abs(y - q.y) < e.px + 2 && Math.abs(x - q.x) < hw + q.hw + 5) { clash = true; break; }
      }
      if (clash) continue;
      placed.push({ x, y, hw });
      spr.visible = true;
      spr.material.opacity = 1;
      spr.scale.set(item.w, k, 1);
    }
  }

  function dispose() {
    disposed = true;
    clearGroup(outlineGroup);
    clearGroup(adminGroup);
    clearGroup(labelGroup);
    clearGroup(cityGroup);
    clearDetail();
    clearDots();
    dotTexture?.dispose();
    dotTexture = null;
  }

  return {
    group,
    setCountry,
    current: () => ({ code, admin1 }),
    update,
    dispose,
  };
}