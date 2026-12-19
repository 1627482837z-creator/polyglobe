import { expect, test } from "bun:test";
import { arrival, INTRO_MS, settled, sunriseShot, projectedEarthRadius, preserveArrivalBeat, openingSunPosition } from "../client/src/arrival";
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
  expect(sunriseShot(3000)).toMatchObject({close:0,zoom:1,rise:1,focusSun:0,warmth:0,cinematicSun:0});
  expect(sunriseShot(3000).sunSize).toBeCloseTo(1, 3);
  expect(arrival(2400).nav).toBeLessThan(.15);
});

test("camera framing scales with its own projection and not with the CSS enlargement twice", () => {
  const full = projectedEarthRadius(2, 6, 2.8, 42);
  const canvas = projectedEarthRadius(2, 6, 2.8/2.3, 42);
  expect(canvas * 2.3).toBeCloseTo(full, 10);
  expect(Number.isFinite(projectedEarthRadius(2, 2, 1, 42))).toBe(true);
});


test("solar focus has a separate hold before Earth, then daylight and UI reveal", () => {
  expect(arrival(600).surface).toBe(0);
  expect(arrival(600).sun).toBeGreaterThan(.49);
  expect(sunriseShot(500).focusSun).toBe(1);
  expect(sunriseShot(1500).rise).toBeGreaterThan(.5);
  expect(sunriseShot(1500).warmth).toBeGreaterThan(.8);
  expect(arrival(2100).nav).toBe(0);
});

test("a slow GPU frame cannot skip the Sun-only or horizon shots", () => {
  expect(preserveArrivalBeat(410, 980)).toBe(500);
  expect(preserveArrivalBeat(500, 980)).toBe(980);
  expect(preserveArrivalBeat(1190, 1810)).toBe(1420);
  expect(preserveArrivalBeat(500, 516)).toBe(516);
});

test("the distant point grows in place before the horizon enters and the Sun stays above it", () => {
  for (const aspect of [.46, 1, 1.8]) {
    for (let ms=0; ms<=2250; ms+=5) {
      const s = sunriseShot(ms);
      const disk = .55 * s.zoom;
      const shiftY = -.89 * disk * s.close;
      const center = openingSunPosition(s,disk,aspect,-.11*s.close,shiftY,0,0);
      if (arrival(ms).surface > 0) {
        expect(center.y).toBeGreaterThan(shiftY + disk * Math.sqrt(1-.24**2));
      }
    }
  }
  expect(openingSunPosition(sunriseShot(0),.55,.46,0,0,.3,-.2)).toEqual({x:.3,y:-.2});
  expect(sunriseShot(0).sunSize).toBeLessThan(.05);
  expect(sunriseShot(490).sunSize).toBeGreaterThan(1.4);
  expect(arrival(275).sun + arrival(275).point).toBeGreaterThan(.8);
});
