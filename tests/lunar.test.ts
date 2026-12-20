import { expect, test } from "bun:test";
import { Group, PerspectiveCamera, Quaternion, Vector3 } from "three";
import { AstronomyClock, Ephemeris, earthKm } from "../client/src/astronomy";
import { dayMs, lunarKm, LunarFrame, phaseName } from "../client/src/lunarFrame";
import { LunarTime, nextPhases, span } from "../client/src/lunarTime";
import { LunarTour, lunarFraming } from "../client/src/lunarTour";
import rows from "./moon-reference.json";

// NASA SVS 5587, Dial-A-Moon hourly table. UTC, phase %, sub-Earth and
// subsolar east longitude/latitude, north pole position angle, distance km.
// https://science.nasa.gov/specials/apps/dial-a-moon/jsons/years/mooninfo_2026.json
const deg = 180/Math.PI;
const delta = (a: number,b: number) => Math.abs((a-b+540)%360-180);
const north = new Vector3(0,1,0);
const start = Date.parse("2026-11-06T08:40Z");

test("NASA LRO orientation, geocentric fraction, subsolar point and pole on 70 dates",()=>{
  const f = new Ephemeris(), m = new LunarFrame();
  expect(rows.length).toBe(70);
  for (const [date, phase, lon, lat, slon, slat, pa, distance] of rows) {
    const t = Date.parse(String(date));
    m.update(t,f.update(t));
    expect(Math.abs(m.illumination*100-Number(phase))).toBeLessThan(.05);
    expect(delta(Math.atan2(m.earth.x,m.earth.z)*deg,+lon)).toBeLessThan(.06);
    expect(Math.abs(Math.asin(m.earth.y)*deg-Number(lat))).toBeLessThan(.04);
    expect(delta(Math.atan2(m.sun.x,m.sun.z)*deg,+slon)).toBeLessThan(.025);
    expect(Math.abs(Math.asin(m.sun.y)*deg-Number(slat))).toBeLessThan(.01);
    const east = north.clone().cross(f.moon).normalize();
    const up = f.moon.clone().cross(east).normalize();
    expect(delta(Math.atan2(m.pole.dot(east),m.pole.dot(up))*deg,+pa)).toBeLessThan(.22);
    expect(Math.abs(f.moon.length()/Number(distance)-1)).toBeLessThan(.001);
  }
});

test("USNO 2026 UTC primary phases, correct waxing and waning through the 360° seam",()=>{
  const f = new Ephemeris(), m = new LunarFrame();
  const targets = ["2026-11-09T07:02Z","2026-11-17T11:48Z","2026-11-24T14:53Z","2026-12-01T06:08Z"];
  for (const [i,t] of nextPhases(start).entries()) {
    expect(Math.abs(t-Date.parse(targets[i]))).toBeLessThan(6*60000);
    m.update(t,f.update(t));
    expect(phaseName(m.elongation)).toBe(["新月","上弦月","满月","下弦月"][i]);
    expect(Math.abs(m.illumination-[0,.5,1,.5][i])).toBeLessThan(.02);
    expect(delta(m.elongation,90*i)).toBeLessThan(.0001);
  }
  for (let i=0; i<365; i+=3) {
    const utc=start+i*dayMs;
    for (const [j,t] of nextPhases(utc).entries()) {
      expect(t).toBeGreaterThanOrEqual(utc);
      expect(t).toBeLessThan(utc+span*dayMs);
      expect(delta(m.update(t,f.update(t)).elongation,90*j)).toBeLessThan(.0001);
    }
  }
});

test("a continuous month keeps the near side toward Earth but allows libration",()=>{
  const f = new Ephemeris(), m = new LunarFrame();
  const origin = m.update(start,f.update(start)).attitude.clone();
  const last = origin.clone(), meanFace = new Vector3(0,0,1);
  let max = 0, turns = 0;
  for (let h=0; h<=31*24; h++) {
    const t = start+h*3600000;
    m.update(t,f.update(t));
    const spin = last.angleTo(m.attitude)*deg;
    expect(spin).toBeLessThan(.57);
    turns += spin;
    last.copy(m.attitude);
    max = Math.max(max,m.earth.angleTo(meanFace)*deg);
    expect(m.earth.z).toBeGreaterThan(.98);
    expect(m.sun.clone().applyQuaternion(m.attitude).distanceTo(f.moonToSun)).toBeLessThan(1e-10);
  }
  expect(max).toBeGreaterThan(6);
  expect(31*360/turns).toBeCloseTo(27.32,1);
  const conjunction = nextPhases(start)[0];
  const next = nextPhases(conjunction+dayMs)[0];
  expect((next-conjunction)/dayMs).toBeGreaterThan(29);
  expect((next-conjunction)/dayMs).toBeLessThan(30);
});

test("a simulated month runs to its endpoint, pauses and resets independently",()=>{
  const clock = new AstronomyClock(), time = new LunarTime(clock);
  time.reset(start);
  time.rate(72,start,0);
  time.toggle(start,0);
  expect(time.read(start,10000)).toBe(start+30*dayMs);
  time.toggle(start,10000);
  expect(time.read(start+30000,20000)).toBe(start+30*dayMs);
  time.rate(6,start,20000);
  time.toggle(start,20000);
  expect(time.read(start,24000)).toBe(start+span*dayMs);
  expect(clock.playing).toBe(false);
  time.toggle(start,30000);
  expect(time.read(start,30000)).toBe(start);
  time.seek(-1,30001);
  expect(time.read(start,35000)).toBe(start);
  time.phase(1,35000);
  expect(time.read(start,45000)).toBe(nextPhases(start)[1]);
  time.reset(start+2000);
  expect(time.read(start+3000,61000)).toBe(start+3000);
  expect(clock.live).toBe(true);
});

function setup() {
  const frame = new Ephemeris().update(start), lunar = new LunarFrame().update(start,frame);
  const group = new Group(), camera = new PerspectiveCamera(42,1366/768,.1,100);
  camera.position.z=8;
  group.rotation.set(.25,-.71,0);
  const saved = group.quaternion.clone();
  const tour = new LunarTour(new AstronomyClock(),()=>{});
  tour.resize(1366,768);
  tour.setActive(true,group,camera,start);
  const tick = (now=100, reduced=true) => tour.update(now,.016,reduced,start,frame,lunar,camera,group,2,"mapped");
  return {frame,lunar,group,camera,saved,tour,tick};
}

test("opposite views and Earth from the Moon use physical sight lines and shared sunlight",()=>{
  const {frame,lunar,group,camera,saved,tour,tick} = setup();
  const facing = new Vector3(0,0,1);
  for (const mode of ["near","far","earth"] as const) {
    tour.select(mode,0);
    tick();
    expect(frame.moon.clone().normalize().applyQuaternion(tour.view).z)
      .toBeCloseTo(mode === "near" ? -1 : 1,10);
    if (mode === "earth") {
      const station=frame.moon.clone().setLength(frame.moon.length()-1.35*lunarKm);
      const sight=frame.sun.clone().sub(station).normalize().applyQuaternion(tour.view);
      expect(tour.sun.clone().normalize().distanceTo(sight)).toBeLessThan(1e-10);
      expect((camera.position.z-group.position.z)/(2*group.scale.x)).toBeCloseTo(station.length()/earthKm,8);
      expect(tour.moon.length()).toBeCloseTo(1.35*lunarKm,8);
      expect(tour.moon.z).toBeGreaterThan(0);
    } else {
      const q = tour.view.clone().multiply(lunar.attitude);
      const dir = facing.clone().applyQuaternion(q.clone().invert());
      expect(dir.dot(lunar.earth)).toBeCloseTo(mode === "near" ? 1 : -1,9);
      expect(tour.sun.clone().sub(tour.moon).normalize().distanceTo(lunar.sun.clone().applyQuaternion(q))).toBeLessThan(1e-10);
    }
    const sunlight = frame.sunEarthFixed.clone().applyQuaternion(group.quaternion);
    expect(sunlight.distanceTo(frame.sun.clone().normalize().applyQuaternion(tour.view))).toBeLessThan(1e-10);
  }
  tour.time.toggle(start,100);
  tour.setActive(false,group,camera,start+2000);
  expect(tour.time.clock.live).toBe(true);
  expect(group.quaternion.angleTo(saved)).toBeLessThan(1e-7);
  expect(group.position.length()).toBe(0);
  expect(group.scale.x).toBe(1);
  expect(camera.zoom).toBe(1);
  expect(camera.view?.enabled).toBe(false);
});

test("orbit scale, path endpoint, interruptible rotation, zoom and camera bounds",()=>{
  const {tour,tick,camera,group,frame} = setup();
  tour.select("far",0);
  tick(240,false);
  tour.drag(35,7,700);
  tick(350,false);
  const interrupted = new Quaternion().copy(tour.view);
  tick(3000,false);
  expect(tour.view.angleTo(interrupted)).toBeLessThan(1e-7);
  expect(tour.free).toBe(true);
  tour.select("orbit",3100);
  tick(3101);
  const track = tour.trail.line, scale = track.scale.x;
  expect(track.visible).toBe(true);
  expect(2*group.scale.x/scale).toBeCloseTo(12*earthKm,8);
  const path = track.geometry.getAttribute("position");
  expect(new Vector3().fromBufferAttribute(path,path.count-1).distanceTo(frame.moon)).toBeLessThan(.05);
  tour.realScale = true;
  tick(3200);
  expect(2*group.scale.x/scale).toBeCloseTo(earthKm,8);
  expect(tour.moonDistance/tour.moon.length()*lunarKm/scale).toBeCloseTo(lunarKm,8);
  const before = camera.zoom;
  tour.zoomBy(100);
  tick(3300);
  expect(camera.zoom/before).toBeCloseTo(1.65);
  expect(tour.moonDistance).toBeGreaterThan(camera.near+group.scale.x*2);
  expect(tour.moonDistance).toBeLessThan(camera.far);
});

test("off-axis lunar framing clears the controls across phone and desktop sizes",()=>{
  for (const [w,h] of [[320,568],[390,844],[667,375],[844,390],[768,1024],[1366,768],[1920,1080]]) {
    const {fill,offset} = lunarFraming(w,h);
    const top = h*(1-fill)/2-offset, bottom = h*(1-fill)/2+offset;
    expect(top).toBeGreaterThan(62);
    expect(bottom).toBeGreaterThan(h<546 ? 90 : 145);
    expect(h*fill).toBeLessThan(w*.9);
  }
});
