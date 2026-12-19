import { expect, test } from "bun:test";
import { arrival, INTRO_MS, settled, sunriseShot, projectedEarthRadius, preserveArrivalBeat, sunriseFraming } from "../client/src/arrival";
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

test("sunrise camera returns exactly to the normal projection and UTC Sun", () => {
  expect(sunriseShot(0)).toMatchObject({close:1,zoom:3.24,rise:0,cinematicSun:1});
  expect(sunriseShot(1200).zoom).toBeGreaterThan(3);
  expect(sunriseShot(INTRO_MS)).toMatchObject({close:0,zoom:1,rise:1,focusSun:0,warmth:0,cinematicSun:0});
  expect(sunriseShot(INTRO_MS).sunSize).toBeCloseTo(1, 3);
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
  expect(sunriseShot(1800).rise).toBeGreaterThan(.5);
  expect(sunriseShot(1500).warmth).toBeGreaterThan(.8);
  expect(arrival(2100).nav).toBe(0);
});

test("a slow GPU frame cannot skip the Sun-only or horizon shots", () => {
  expect(preserveArrivalBeat(410, 980)).toBe(500);
  expect(preserveArrivalBeat(500, 980)).toBe(980);
  expect(preserveArrivalBeat(1190, 1810)).toBe(1420);
  expect(preserveArrivalBeat(500, 516)).toBe(516);
});

test("the horizon enters from below and settles without clipping the Sun", () => {
  for (const [aspect, distance, cover] of [[.46,12,1.18],[.52,10.78,1.18],[1,6,1.85],[1.16,6,1.94],[1.8,6,1.4]]) {
    const end = projectedEarthRadius(2,distance,1,42);
    let lastY = -Infinity, lastZoom = Infinity;
    for(let ms=0;ms<=INTRO_MS;ms+=5) {
      const shot = sunriseShot(ms), frame = arrival(ms);
      const scale = 1+(cover-1)*shot.close;
      const disk = projectedEarthRadius(2,distance*frame.distance,shot.zoom,42);
      const pos = sunriseFraming(shot,disk,end,aspect,scale);
      const y = pos.y*scale, x = pos.x*aspect*scale;
      const r = shot.sunSize*(aspect < 1 ? .071 : .061)*Math.min(1,aspect);
      expect(y+r).toBeLessThan(1);
      expect(x+r).toBeLessThan(aspect);
      expect(y).toBeGreaterThanOrEqual(lastY-1e-8);
      expect(shot.zoom).toBeLessThanOrEqual(lastZoom);
      if (frame.surface > 0) expect(y-pos.shiftY*scale).toBeGreaterThan(Math.sqrt(disk*disk-x*x));
      else expect(pos.shiftY+disk/scale).toBeLessThan(-1);
      if (ms===0) expect([x,y]).toEqual([0,0]);
      if (ms===INTRO_MS) expect(pos.shiftY).toBeCloseTo(0,9);
      lastY=y; lastZoom=shot.zoom;
    }
  }
  expect(sunriseShot(0).sunSize).toBeLessThan(.05);
  expect(sunriseShot(550).sunSize).toBeGreaterThan(1.4);
  expect(arrival(275).sun + arrival(275).point).toBeGreaterThan(.8);
});
test("the camera settles before UI completion and spins up progressively", () => {
  expect(arrival(2700).spin).toBe(0);
  expect(arrival(3300).spin).toBeGreaterThan(0);
  expect(settled.spin).toBe(1);
  expect(sunriseShot(3000).zoom).toBe(1);
  const mid = arrival(3050);
  expect(mid.nav).toBeGreaterThan(mid.left);
  expect(mid.left).toBeGreaterThan(mid.right);
});
