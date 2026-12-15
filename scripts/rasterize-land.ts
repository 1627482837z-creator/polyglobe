#!/usr/bin/env bun
/**
 * rasterize-land.ts — 把 world-atlas land-110m（Natural Earth，公共领域）
 * 的 TopoJSON 光栅化成 client/src/landMask.ts 用的 1 比特陆地掩码。
 *
 * 背景：旧掩码（360×180）是一次性脚本在 /tmp 生成的，脚本已丢失，
 * 仓库里只剩固化后的 base64。第三阶段要把掩码升到 720×360，
 * 必须先重写这个脚本并把它存进仓库，以后不再丢。
 *
 * 数据源：world-atlas@2.0.2 land-110m.json（已 vendor 到
 * scripts/vendor/land-110m.json，55 KB，Natural Earth 公共领域数据，
 * 与旧掩码同一来源）。脚本不依赖任何第三方库：TopoJSON 的弧线解码
 * （delta + transform）与多边形拼合都是手写的最小实现。
 *
 * 网格约定（与 landMask.ts 头注释一致）：
 *   单元中心经度 lon = -180 + (x + 0.5) * 360 / W
 *   单元中心纬度 lat =  90 - (y + 0.5) * 180 / H
 * W=360 时即 lon = -179.5 + x、lat = 89.5 - y，与旧掩码完全一致。
 *
 * 位打包：与 landMask.ts 的 decodeLandMask / isLandCell 对齐——
 * 第 (y * W + x) 位为 1 表示陆地，一个字节内低位在先。
 *
 * 用法（在仓库根目录）：
 *   bun scripts/rasterize-land.ts [--width 720] [--height 360]
 *       [--input scripts/vendor/land-110m.json] [--write] [--compare-old]
 *   --write        把新掩码写回 client/src/landMask.ts（改 W/H 常量、
 *                  base64 与头注释），不加则只打印 base64 与统计。
 *   --compare-old  把新掩码 2×2 下采样后与旧 360×180 掩码逐格对比，
 *                  打印一致率与差异分布（用于发现日界线/坐标系问题）。
 * 不引入运行时依赖；本脚本只在开发时跑一次，不进构建、不进 bundle。
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");

type Args = { width: number; height: number; input: string; write: boolean; compareOld: boolean; seamDelta: boolean };
function parseArgs(argv: string[]): Args {
  const a: Args = {
    width: 720,
    height: 360,
    input: join(SCRIPT_DIR, "vendor", "land-110m.json"),
    write: false,
    compareOld: false,
    seamDelta: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "--width") a.width = Number(argv[++i]);
    else if (v === "--height") a.height = Number(argv[++i]);
    else if (v === "--input") a.input = resolve(argv[++i]);
    else if (v === "--write") a.write = true;
    else if (v === "--compare-old") a.compareOld = true;
    else if (v === "--space-seam-delta") a.seamDelta = true;
    else throw new Error(`未知参数：${v}`);
  }
  if (!Number.isInteger(a.width) || a.width <= 0 || !Number.isInteger(a.height) || a.height <= 0) {
    throw new Error(`宽高须为正整数：${a.width}x${a.height}`);
  }
  return a;
}

// ---- 最小 TopoJSON 解码（无依赖）----
type Ring = Array<[number, number]>;
type Polygon = Ring[]; // [外环, 洞, 洞, ...]

function decodeTopojson(topo: any): Polygon[] {
  const { scale, translate } = topo.transform as { scale: [number, number]; translate: [number, number] };
  // 弧线：delta 编码的量化坐标 → 经纬度
  const arcs: Array<Array<[number, number]>> = topo.arcs.map((arc: Array<[number, number]>) => {
    let x = 0;
    let y = 0;
    return arc.map(([dx, dy]) => {
      x += dx;
      y += dy;
      return [x * scale[0] + translate[0], y * scale[1] + translate[1]] as [number, number];
    });
  });
  const ringFromArcs = (arcIdxs: number[]): Ring => {
    const pts: Array<[number, number]> = [];
    for (const idx of arcIdxs) {
      const arc = idx >= 0 ? arcs[idx] : [...arcs[~idx]].reverse();
      // 拼环时去掉每段弧的首点（与上一段尾点重合），只保留最后一段的尾点
      for (let i = 0; i < arc.length; i++) {
        if (pts.length > 0 && i === 0) continue;
        pts.push(arc[i]);
      }
    }
    return pts;
  };
  const polys: Polygon[] = [];
  for (const g of topo.objects.land.geometries) {
    if (g.type === "MultiPolygon") {
      for (const polyArcs of g.arcs as number[][][]) polys.push(polyArcs.map(ringFromArcs));
    } else if (g.type === "Polygon") {
      polys.push((g.arcs as number[][]).map(ringFromArcs));
    }
  }
  return polys;
}

// 射线法（even-odd）：点是否在环内。环是闭合的（首尾同点），直接用全部边判断。
function pointInRing(lon: number, lat: number, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function isLand(lon: number, lat: number, polys: Polygon[]): boolean {
  for (const poly of polys) {
    if (!pointInRing(lon, lat, poly[0])) continue;
    // 落在洞里（极少：land-110m 只有 1 个洞环）则不是陆地
    let inHole = false;
    for (let r = 1; r < poly.length; r++) {
      if (pointInRing(lon, lat, poly[r])) { inHole = true; break; }
    }
    if (!inHole) return true;
  }
  return false;
}

function rasterize(polys: Polygon[], W: number, H: number, rows?: Set<number>): Uint8Array {
  const bits = new Uint8Array(Math.ceil((W * H) / 8));
  let landCells = 0;
  // 每多边形只扫它的包围盒对应的格子范围，避免 26 万格 × 125 多边形全量判断
  for (const poly of polys) {
    let minLon = 180, maxLon = -180, minLat = 90, maxLat = -90;
    for (const [lon, lat] of poly[0]) {
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
    }
    const x0 = Math.max(0, Math.floor(((minLon + 180) / 360) * W));
    const x1 = Math.min(W - 1, Math.ceil(((maxLon + 180) / 360) * W));
    const y0 = Math.max(0, Math.floor(((90 - maxLat) / 180) * H));
    const y1 = Math.min(H - 1, Math.ceil(((90 - minLat) / 180) * H));
    for (let y = y0; y <= y1; y++) {
      if (rows && !rows.has(y)) continue;
      const lat = 90 - (y + 0.5) * (180 / H);
      for (let x = x0; x <= x1; x++) {
        const i = y * W + x;
        if (bits[i >> 3] & (1 << (i & 7))) continue; // 已是陆地
        const lon = -180 + (x + 0.5) * (360 / W);
        if (isLand(lon, lat, [poly])) {
          bits[i >> 3] |= 1 << (i & 7);
          landCells++;
        }
      }
    }
  }
  return bits;
}

// Small seam-local islands must be rasterized as copies on opposite edges,
// not as a polygon stretching across the Pacific. Leave continental rings
// (including polar geometry) alone in this narrowly scoped repair.
function fixLocalSeam(polygons: Polygon[], rows: Set<number>, height: number): Polygon[] {
  return polygons.flatMap(poly => {
    const nearDateLine = poly.every(r => r.every(([lon]) => Math.abs(lon) > 165));
    const crosses = poly[0].some(([lon], i, r) => Math.abs(lon - r[(i + 1) % r.length][0]) > 180);
    if (!(nearDateLine && crosses)) return [poly];
    const lat = poly.flat().map(([,value]) => value);
    const first = Math.max(0, Math.floor((90 - Math.max(...lat)) / 180 * height));
    const last = Math.min(height-1, Math.ceil((90 - Math.min(...lat)) / 180 * height));
    for (let y = first; y <= last; y++) rows.add(y);
    const west = poly.map(r => r.map(([lon, lat]): [number,number] => [lon >= 0 ? lon - 360 : lon, lat]));
    return [west, west.map(r => r.map(([lon,lat]): [number,number] => [lon + 360, lat]))];
  });
}

function seamDelta(old: Uint8Array, revised: Uint8Array, total: number) {
  const prev = (i: number) => (old[i >> 3] >> (i & 7)) & 1;
  const next = (i: number) => (revised[i >> 3] >> (i & 7)) & 1;
  const runs: [number,number,number][] = [];
  for (let i = 0; i < total; ) {
    if (prev(i) === next(i)) { i++; continue; }
    const start = i;
    const value = next(i++);
    while (i < total && prev(i) !== next(i) && next(i) === value) i++;
    runs.push([start, i, value]);
  }
  return runs;
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

// 旧掩码解码（与 landMask.ts 同款位序），用于 --compare-old
function decodeOldMask(): { w: number; h: number; bits: Uint8Array } {
  const src = readFileSync(join(REPO_ROOT, "client", "src", "landMask.ts"), "utf8");
  const w = Number(src.match(/LAND_MASK_W = (\d+)/)?.[1]);
  const h = Number(src.match(/LAND_MASK_H = (\d+)/)?.[1]);
  const b64 = src.match(/LAND_MASK_B64 = "([^"]*)"/)?.[1];
  if (!w || !h || !b64) throw new Error("读旧掩码失败：landMask.ts 格式与预期不符");
  return { w, h, bits: new Uint8Array(Buffer.from(b64, "base64")) };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const topo = JSON.parse(readFileSync(args.input, "utf8"));
  const polys = decodeTopojson(topo);
  if (args.seamDelta) {
    if (args.write || args.compareOld) throw new Error("--space-seam-delta is output-only");
    const saved = decodeOldMask();
    if (args.width !== saved.w || args.height !== saved.h) throw new Error("use the exact bundled land-mask dimensions");
    if (saved.w % 8) throw new Error("seam delta requires byte-aligned rows");
    const rows = new Set<number>();
    const repaired = rasterize(fixLocalSeam(polys, rows, saved.h), saved.w, saved.h, rows);
    const joined = saved.bits.slice();
    const rowSize = saved.w / 8;
    for (const y of rows) joined.set(repaired.subarray(y * rowSize,(y+1)*rowSize),y*rowSize);
    console.log(JSON.stringify(seamDelta(saved.bits,joined,saved.w*saved.h)));
    return;
  }
  const bits = rasterize(polys, args.width, args.height);
  const landCells = (() => {
    let n = 0;
    for (let i = 0; i < args.width * args.height; i++) if (bits[i >> 3] & (1 << (i & 7))) n++;
    return n;
  })();
  const b64 = toBase64(bits);
  console.log(`多边形：${polys.length} 个，环：${polys.reduce((n, p) => n + p.length, 0)} 个`);
  console.log(`网格：${args.width}x${args.height}，陆地格：${landCells}（${((landCells / (args.width * args.height)) * 100).toFixed(1)}%）`);
  console.log(`base64 长度：${b64.length} 字符（约 ${(b64.length / 1024).toFixed(1)} KB）`);

  if (args.compareOld) {
    const old = decodeOldMask();
    const sx = args.width / old.w;
    const sy = args.height / old.h;
    if (!Number.isInteger(sx) || !Number.isInteger(sy)) {
      console.log(`--compare-old 跳过：新网格 ${args.width}x${args.height} 不是旧网格 ${old.w}x${old.h} 的整数倍`);
    } else {
      let same = 0, diff = 0;
      const diffBins = new Map<string, number>();
      for (let oy = 0; oy < old.h; oy++) {
        for (let ox = 0; ox < old.w; ox++) {
          const oi = oy * old.w + ox;
          const oldLand = (old.bits[oi >> 3] & (1 << (oi & 7))) !== 0;
          // 下采样：新掩码对应 sx×sy 小块内任一格是陆地即算陆地
          let newLand = false;
          for (let dy = 0; dy < sy && !newLand; dy++) {
            for (let dx = 0; dx < sx; dx++) {
              const ni = (oy * sy + dy) * args.width + ox * sx + dx;
              if (bits[ni >> 3] & (1 << (ni & 7))) { newLand = true; break; }
            }
          }
          if (oldLand === newLand) same++;
          else {
            diff++;
            const lon = -179.5 + ox;
            const lat = 89.5 - oy;
            const key = `${oldLand ? "旧陆→新海" : "旧海→新陆"} lon${Math.floor(lon / 60) * 60}..${Math.floor(lon / 60) * 60 + 60} lat${Math.floor(lat / 30) * 30}..${Math.floor(lat / 30) * 30 + 30}`;
            diffBins.set(key, (diffBins.get(key) ?? 0) + 1);
          }
        }
      }
      console.log(`与旧掩码对比（${old.w}x${old.h}，下采样 OR）：一致 ${same}/${old.w * old.h}（${((same / (old.w * old.h)) * 100).toFixed(2)}%），差异 ${diff} 格`);
      for (const [k, v] of [...diffBins.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
        console.log(`  ${k}：${v} 格`);
      }
    }
  }

  if (args.write) {
    const p = join(REPO_ROOT, "client", "src", "landMask.ts");
    let src = readFileSync(p, "utf8");
    src = src.replace(
      /\/\*\*\n \* 内嵌陆地掩码：[\s\S]*?\*\//,
      `/**\n * 内嵌陆地掩码：由 world-atlas land-110m（Natural Earth 数据，公共领域）\n * 光栅化得到的 ${args.width}x${args.height} 一比特掩码（${(360 / args.width).toFixed(2).replace(/\.?0+$/, "")}° 一格），base64 编码后约 ${(b64.length / 1024).toFixed(1)}KB。\n * 自包含，不依赖任何外部图源；运行时解码后绘制到地球纹理上。\n * 生成脚本见仓库内 scripts/rasterize-land.ts（数据源 scripts/vendor/land-110m.json，\n * world-atlas@2.0.2，复现命令：bun scripts/rasterize-land.ts --write）。\n *\n * 网格约定：单元中心经度 lon = -180 + (x + 0.5) * 360 / W，纬度 lat = 90 - (y + 0.5) * 180 / H\n *（W=720 时即 lon = -179.75 + 0.5x、lat = 89.75 - 0.5y）；\n * 与 makeGlobeTexture 的等距圆柱画布坐标一致：canvasX = (lon + 180) / 360 * W。\n */`,
    );
    src = src.replace(/LAND_MASK_W = \d+/, `LAND_MASK_W = ${args.width}`);
    src = src.replace(/LAND_MASK_H = \d+/, `LAND_MASK_H = ${args.height}`);
    src = src.replace(/LAND_MASK_B64 = "[^"]*"/, `LAND_MASK_B64 = "${b64}"`);
    writeFileSync(p, src);
    console.log(`已写回 client/src/landMask.ts（${args.width}x${args.height}）`);
  } else {
    console.log("未加 --write，未改任何文件。base64：");
    console.log(b64);
  }
}

main();
