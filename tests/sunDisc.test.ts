import { test, expect } from "bun:test";
import { Vector2, Vector3, Quaternion } from "three";
import { solarDisc, projectSun } from "../client/src/sunDisc";
import { arrival, INTRO_MS } from "../client/src/arrival";

test("solar projection is continuous, bounded and stays on the lit side", () => {
  const center = new Vector2();
  const direction = new Vector3();
  for (const aspect of [.45, 1, 1.77, 2.4]) {
    for (let i = 0; i <= 360; i++) {
      const a = i * Math.PI / 180;
      direction.set(Math.sin(a), .23, Math.cos(a)).normalize();
      projectSun(direction, aspect, center);
      expect(Math.abs(center.x)).toBeLessThan(.88);
      expect(Math.abs(center.y)).toBeLessThan(.87);
      expect(direction.x * center.x + direction.y * center.y).toBeGreaterThan(0);
    }
  }
  for (const z of [-1, 1]) {
    expect(projectSun(direction.set(0,0,z),1,center).length()).toBe(0);
    expect(projectSun(direction.set(1e-6,0,z),1,center).length()).toBeLessThan(.00001);
  }
});

test("Sun shares the reveal clock and keeps a circular disc across viewports", () => {
  const {mesh, update} = solarDisc();
  const sun = new Vector3(1,0,0), rotation = new Quaternion(), shift = new Vector2();
  const u = mesh.material.uniforms;
  for (let ms = 0; ms <= INTRO_MS; ms += 10) {
    const frame = arrival(ms);
    update(sun,rotation,1.8,true,frame.sun,.01,false,shift);
    expect(u.gain.value).toBeCloseTo(frame.sun,6);
  }
  for (const aspect of [.48,1,1.8]) {
    update(sun,rotation,aspect,true,1,.016,false,shift);
    expect(u.size.value.x*aspect).toBeCloseTo(u.size.value.y);
  }
  const center = u.center.value.clone();
  shift.set(.02,-.03);
  update(sun,rotation,1.8,true,1,.016,false,shift);
  expect(u.center.value.distanceTo(center.add(shift))).toBeLessThan(1e-8);
  shift.set(0,0);
  rotation.setFromAxisAngle(new Vector3(0,1,0),Math.PI);
  update(sun,rotation,1.8,true,1,.016,false,shift);
  expect(u.center.value.x).toBeLessThan(0);
  expect(sun.toArray()).toEqual([1,0,0]);
  expect(update(sun,rotation,1.8,false,1,.016,true,shift)).toBe(true);
  expect(mesh.visible).toBe(false);
  expect(update(sun,rotation,1.8,false,1,.016,true,shift)).toBe(false);
  mesh.geometry.dispose();
  mesh.material.dispose();
});
