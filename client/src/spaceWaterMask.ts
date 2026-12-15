// Sea/land repair for two date-line-local island polygons in Natural Earth land-110m.
// Reproduce: bun scripts/rasterize-land.ts --width 2048 --height 1024 --space-seam-delta
// [start inclusive, end exclusive, land bit] in the original raster address space.
const corrections: readonly (readonly [number, number, number])[] = [
  [215223, 215339, 0],
  [217087, 217088, 1],
  [217798, 217809, 0],
  [217967, 217969, 0],
  [217987, 218245, 0],
  [219132, 219136, 1],
  [220372, 220464, 0],
  [220482, 220540, 0],
  [220572, 220579, 0],
  [220900, 220909, 0],
  [221025, 221151, 0],
  [221177, 221184, 1],
  [222952, 222956, 0],
  [223077, 223089, 0],
  [223108, 223225, 0],
  [223225, 223232, 1],
  [1234944, 1234945, 1],
  [1234945, 1235056, 0],
  [1236992, 1236993, 1],
  [1236993, 1237597, 0],
  [1237794, 1238083, 0],
  [1238243, 1238258, 0],
  [1239038, 1239041, 1],
  [1239041, 1239647, 0],
  [1239842, 1240130, 0],
  [1240290, 1240317, 0],
  [1240348, 1240767, 0],
  [1240848, 1240868, 0],
  [1240892, 1241016, 0],
  [1241019, 1241083, 0],
  [1241083, 1241088, 1],
  [1241549, 1241697, 0],
  [1241890, 1242178, 0],
  [1242337, 1242364, 0],
  [1242395, 1242811, 0],
  [1242812, 1242815, 0],
  [1242897, 1242915, 0],
  [1242940, 1243128, 0],
  [1243128, 1243135, 1],
  [1245061, 1245176, 0],
  [1245176, 1245181, 1],
];

export function correctedSpaceWaterMask(original: Uint8Array): Uint8Array {
  const corrected = original.slice();
  for (const [start, end, land] of corrections) {
    for (let i = start; i < end; i++) {
      const bit = 1 << (i & 7);
      corrected[i >> 3] = land ? corrected[i >> 3] | bit : corrected[i >> 3] & ~bit;
    }
  }
  return corrected;
}
