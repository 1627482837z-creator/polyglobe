import { test, expect } from "bun:test";
import { PerspectiveCamera, Vector2, Vector3 } from "three";
import { solarDisc } from "../client/src/sunDisc";
import { arrival, INTRO_MS, sunriseShot } from "../client/src/arrival";

test("the sky Sun follows perspective and can leave the frame on either side", () => {
  const {mesh,update} = solarDisc();
  const u = mesh.material.uniforms;
  const shift = new Vector2();
  const sun = new Vector3();
  for (const aspect of [.46,1,1.8]) {
    const camera = new PerspectiveCamera(42,aspect,.1,100);
    for (const x of [-.10,0,.10]) {
      sun.set(x,0,-1).multiplyScalar(149597870);
      update(sun,camera,true,1,.016,true,shift);
      expect(mesh.visible).toBe(true);
      expect(u.size.value.x*aspect).toBeCloseTo(u.size.value.y,8);
      expect(u.center.value.x).toBeCloseTo(sun.clone().project(camera).x,8);
    }
    for (const ray of [[0,0,1],[1,0,0],[-2,0,-1],[2,0,-1],[0,1,-.01]]) {
      update(sun.fromArray(ray).multiplyScalar(149597870),camera,true,1,.016,true,shift);
      expect(mesh.visible).toBe(false);
      expect(u.gain.value).toBe(0);
    }
  }
  mesh.geometry.dispose();
  mesh.material.dispose();
});

test("cinematic Sun uses its own track, fades out and cannot leak into the news view", () => {
  const {mesh,update} = solarDisc();
  const sun = new Vector3(-.06,-.08,-1).multiplyScalar(149597870);
  const center = new Vector2(.13,.62), shift = new Vector2();
  const camera = new PerspectiveCamera(42,1,.1,100);
  const u = mesh.material.uniforms;
  for (let ms=0; ms<=INTRO_MS; ms+=10) {
    const frame=arrival(ms), shot=sunriseShot(ms);
    update(sun,camera,true,frame.sun,.01,false,shift,{center,gain:shot.introDiscGain});
    expect(u.gain.value).toBeCloseTo(frame.sun*shot.introDiscGain,6);
    if (mesh.visible) expect(u.center.value.distanceTo(center)).toBe(0);
  }
  expect(mesh.visible).toBe(false);
  update(sun,camera,true,1,.016,false,shift,{center,gain:1});
  update(sun,camera,true,1,.016,false,shift);
  expect(u.gain.value).toBeCloseTo(.032);
  expect(u.center.value.y).toBeLessThan(0);
  update(sun,camera,false,1,.016,true,shift);
  expect(mesh.visible).toBe(false);
  expect(update(sun,camera,false,1,.016,true,shift)).toBe(false);
  mesh.geometry.dispose();
  mesh.material.dispose();
});
