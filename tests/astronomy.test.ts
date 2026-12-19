import { expect, test } from "bun:test";
import { Vector3, Euler } from "three";
import { AstronomyClock, Ephemeris, SkyObserver } from "../client/src/astronomy";
import rows from "./horizons.json";

// NASA/JPL Horizons DE441, observer 500@399 (geocentre), targets 10 and 301.
// QUANTITIES=2,20, ANG_FORMAT=DEG. UTC, apparent RA/Dec of date, range in km.
// https://ssd.jpl.nasa.gov/horizons/  No runtime or test network dependency.
const rad = Math.PI/180;
function error(v: Vector3, ra:number, dec:number) {
  return v.angleTo(new Vector3().setFromSphericalCoords(1, Math.PI/2-dec*rad, ra*rad))/rad;
}

test("24 independent geocentric positions including solstices, equinoxes and syzygies", () => {
  const f = new Ephemeris();
  expect(rows).toHaveLength(24);
  for (const [utc,ra,dec,km,mra,mdec,mkm] of rows) {
    f.update(Date.parse(String(utc)));
    expect(error(f.sun,+ra,+dec)).toBeLessThan(.1);
    expect(error(f.moon,+mra,+mdec)).toBeLessThan(.5);
    expect(Math.abs(f.moon.length()/+mkm-1)).toBeLessThan(.01);
    expect(Math.abs(f.sun.length()/+km-1)).toBeLessThan(.001);
  }
});

test("a fixed observer sees a stable sky as Earth turns and a new sky when orbiting", () => {
  const f = new Ephemeris().update(Date.parse("2026-12-19T08:40Z"));
  const o = new SkyObserver();
  o.orient(.2,-1.3,f.angle);
  o.update(f,19113);
  const sun = o.sun.clone(), moon = o.moon.clone(), sky = o.view.clone();
  for (let i=0; i<=360; i++) {
    const angle=f.angle+i*rad;
    const earth = new Euler(.2,o.earthYaw(angle),0);
    const dir = f.sun.clone().normalize().applyAxisAngle(new Vector3(0,1,0),-angle).applyEuler(earth);
    expect(dir.distanceTo(f.sun.clone().normalize().applyQuaternion(sky))).toBeLessThan(1e-12);
    o.update(f,19113);
    expect(o.sun.distanceTo(sun)+o.moon.distanceTo(moon)).toBe(0);
    expect(o.view.equals(sky)).toBe(true);
  }
  o.orient(.2,-.6,f.angle);
  o.update(f,19113);
  expect(o.sun.angleTo(sun)).toBeGreaterThan(.4);
  expect(o.moonLight.distanceTo(o.sun.clone().sub(o.moon).normalize())).toBeLessThan(1e-12);
  expect(f.sunEarthFixed.clone().applyEuler(new Euler(.2,-.6,0)).distanceTo(f.sun.clone().applyQuaternion(o.view).normalize())).toBeLessThan(1e-12);
});

test("sidereal wrap does not insert a whole turn into the orbit", () => {
  const o = new SkyObserver();
  o.orient(.2,1.5,Math.PI-.001);
  const yaw=o.earthYaw(-Math.PI+.001,1.5);
  expect(yaw).toBeCloseTo(1.502,10);
  expect(o.earthYaw(Math.PI-.001,yaw)).toBeCloseTo(1.5,10);
});

test("wall clock, pause, accelerated time, seek and live reset remain independent", () => {
  const c = new AstronomyClock(), f = new Ephemeris();
  const t = Date.parse("2026-12-31T23:59:59Z");
  expect(c.read(t,25)).toBe(t);
  c.setDemo(t,25,54000);
  const future=c.read(t+1,1625);
  expect(future-t).toBe(86400000);
  c.setDemo(future,1625,0);
  expect(c.read(t-4000,11625)).toBe(future);
  expect(c.playing).toBe(false);
  expect(c.live).toBe(false);
  f.update(future);
  const a=f.update(t).sun.clone();
  expect(a.distanceTo(new Ephemeris().update(t).sun)).toBeLessThan(.0001);
  expect(a.angleTo(f.update(t+2000).sun)).toBeLessThan(.00001);
  c.resumeLive();
  expect(c.read(t+3000,12625)).toBe(t+3000);
});
