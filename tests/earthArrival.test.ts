import { expect, test } from "bun:test";
import { arrival, INTRO_MS, settled } from "../client/src/arrival";
import { surfaceSize } from "../client/src/earthQuality";

test("the reveal, dolly and UI never reverse or overshoot", () => {
  expect(INTRO_MS).toBeGreaterThanOrEqual(3200);
  expect(INTRO_MS).toBeLessThanOrEqual(3800);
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
