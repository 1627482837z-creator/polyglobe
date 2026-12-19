import { expect, test } from "bun:test";
import { arrival, INTRO_MS, settled, sunriseShot, projectedEarthRadius } from "../client/src/arrival";
import { surfaceSize } from "../client/src/earthQuality";

test("the reveal, dolly and UI never reverse or overshoot", () => {
  expect(INTRO_MS).toBe(3000);
  let previous = arrival(-1);
  for (let ms=0; ms<=INTRO_MS; ms+=5) {
    const current = arrival(ms);
    for (const key of Object.keys(current) as (keyof typeof current)[]) {
      const direction = ["point","distance","center"].includes(key) ? -1 : 1;
      expect((current[key]-previous[key])*direction).toBeGreaterThanOrEqual(-1e-10);
    }
    if (current.markers > 0) expect(current.scale).toBeGreaterThan(.92);
    previous = current;
  }
  expect(arrival(9000)).toEqual(settled);
  expect(settled).toMatchObject({scale:1,distance:1,center:0,point:0,labels:1,right:1});
});

test("one surface resolution respects GPU limits, viewport and memory", () => {
  expect(surfaceSize(true,1600,8192,8,8,8)).toBe(2048);
  expect(surfaceSize(false,1600,2048,8,8,8)).toBe(2048);
  expect(surfaceSize(false,674,8192,8,8,8)).toBe(4096);
  expect(surfaceSize(false,1600,8192,4,8,8)).toBe(4096);
  expect(surfaceSize(false,1600,8192,8,8,8)).toBe(8192);
});

test("sunrise camera returns exactly to the normal projection and UTC Sun", () => {
  expect(sunriseShot(0)).toMatchObject({close:0,zoom:1,rise:0,cinematicSun:1});
  expect(sunriseShot(1200).zoom).toBeGreaterThan(3);
  expect(sunriseShot(3000)).toEqual({close:0,zoom:1,rise:1,cinematicSun:0});
  expect(arrival(2400).nav).toBeLessThan(.15);
});

test("camera framing scales with its own projection and not with the CSS enlargement twice", () => {
  const full = projectedEarthRadius(2, 6, 2.8, 42);
  const canvas = projectedEarthRadius(2, 6, 2.8/2.3, 42);
  expect(canvas * 2.3).toBeCloseTo(full, 10);
  expect(Number.isFinite(projectedEarthRadius(2, 2, 1, 42))).toBe(true);
});
