import { describe, expect, test } from "bun:test";
import { particleCounts, rateBand, readLayers, readView, viewLink } from "../../client/src/globeV3";

describe("POLYGLOBE V3", () => {
  test("分享保留国家、聚合、视角、图层与时间窗口，去掉调试开关", () => {
    const layers = { markers: true, labels: true, daylight: false, arcs: true,
      particles: true, iss: false, autoRotate: false, rates: false };
    const view = { lat: 49.2, lon: -179.5, z: 8.2, cluster: true };
    const link = viewLink(new URL("https://example.org/?perf=1"), view, layers, "fr", "6h");
    const p = new URL(link).searchParams;
    expect(readView(p)).toEqual(view);
    expect(readLayers(p.get("layers"), { ...layers, iss: true })).toEqual(layers);
    expect(p.get("time")).toBe("6h");
    expect(p.get("country")).toBe("fr");
    expect(p.has("perf")).toBe(false);
  });
  test("拒绝非数值与越界视角", () => {
    for (const view of ["1,2,NaN,0","120,1,6,0","1,2,13,0","0,0,5,2","0,0,,0"])
      expect(readView(new URLSearchParams({view}))).toBeUndefined();
  });
  test("翻译色标区分零成功率、无数据、供给受限", () => {
    expect([rateBand(9,10,false),rateBand(7,10,false),rateBand(0,10,false),
      rateBand(0,0,false),rateBand(1,1,true)]).toEqual([0,1,2,3,4]);
  });
  test("热度按国家封顶，缩放后仍遵守设备预算", () => {
    for (const mobile of [true,false]) {
      const counts=particleCounts(Array(34).fill(10000),mobile);
      expect(counts.reduce((a,b)=>a+b,0)).toBeLessThanOrEqual(mobile?600:1500);
    }
    const counts=particleCounts([0,1,5,10000],false);
    expect(counts[0]).toBe(0);
    expect(counts[1]).toBeLessThan(counts[2]);
    expect(counts[3]).toBe(64);
  });
});
