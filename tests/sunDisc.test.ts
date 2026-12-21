import { test, expect } from "bun:test";
import { PerspectiveCamera, Quaternion, Vector2, Vector3 } from "three";
import { solarDisc } from "../client/src/sunDisc";
import { arrival, INTRO_MS, sunriseShot } from "../client/src/arrival";

test("a fully occulted Sun suppresses its corona and avoids an archive request", () => {
  const solar=solarDisc({compact:true,url:"unused",source(){},wake(){}});
  const camera=new PerspectiveCamera(42,1.8,.1,100);
  camera.position.z=8;
  const observer={eyeKm:25484,earthRadius:2,view:new Quaternion(),time:0};
  for(const x of [0,.04,.15,.21,2]){
    solar.update(new Vector3(x,0,-1).multiplyScalar(149597870),camera,true,1,.016,true,new Vector2(),undefined,observer);
    expect(solar.mesh.visible).toBe(false);
    expect(solar.body.visible).toBe(false);
    expect(solar.mesh.material.uniforms.gain.value).toBe(0);
  }
  expect(solar.texture.image).toBeNull();
  solar.dispose();
});

test("a travelling observer sees an off-axis eclipse only when Earth is nearer", () => {
  const solar=solarDisc(), camera=new PerspectiveCamera(42,1.8,.1,100);
  camera.position.z=8;
  const ray=new Vector3(.27,-.09,-1).normalize().multiplyScalar(149597870);
  const offset=ray.clone().setLength(-25484);
  const observer={eyeKm:0,offset,earthRadius:6371,view:new Quaternion(),time:0,scale:1,range:62};
  const show=()=>solar.update(ray,camera,true,1,.016,true,new Vector2(),undefined,observer);
  show();
  expect(solar.mesh.visible).toBe(false);
  expect(solar.body.visible).toBe(false);
  offset.set(0,0,25484);show();
  expect(solar.body.visible).toBe(true);
  offset.copy(ray).setLength(-2*ray.length());show();
  expect(solar.body.visible).toBe(true);
  solar.dispose();
});

test("3D photosphere lies behind the Moon and projects along the S1 ray", () => {
  const solar=solarDisc(), camera=new PerspectiveCamera(42,1.78,.1,100);
  camera.position.z=8;
  camera.updateMatrixWorld();
  const observer={eyeKm:25484,earthRadius:2,view:new Quaternion(),time:1000};
  const ray=new Vector3(.41,.01,-1).normalize().multiplyScalar(149597870);
  solar.update(ray,camera,true,1,.016,true,new Vector2(),undefined,observer);
  expect(solar.body.visible).toBe(true);
  expect(solar.body.geometry.type).toBe("SphereGeometry");
  const distance=solar.body.position.distanceTo(camera.position);
  expect(distance).toBeGreaterThan(34);
  expect(distance+solar.body.scale.x).toBeLessThan(camera.far);
  expect(solar.body.scale.x/distance).toBeCloseTo(5*695700/ray.length(),10);
  const expected=ray.clone().add(camera.position).project(camera);
  const projected=solar.body.position.clone().project(camera);
  expect(projected.x).toBeCloseTo(expected.x,10);
  expect(projected.y).toBeCloseTo(expected.y,10);
  const north=new Vector3(0,0,1).applyQuaternion(solar.body.quaternion);
  expect(north.dot(ray.clone().add(new Vector3(0,0,observer.eyeKm)).normalize())).toBeCloseTo(-1,9);
  expect(solar.mesh.material.uniforms.phase.value).toBe(0);
  solar.update(ray,camera,false,1,.016,true,new Vector2(),undefined,observer);
  expect(solar.body.visible).toBe(false);
  solar.dispose();
});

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
