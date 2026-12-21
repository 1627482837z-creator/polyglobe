import { expect, test } from "bun:test";
import { Group, PerspectiveCamera, Quaternion, Vector3 } from "three";
import { earthArrival, INTRO_MS, settled } from "../client/src/arrival";
import { AstronomyClock, Ephemeris, SkyObserver } from "../client/src/astronomy";
import { fitDistance } from "../client/src/labelVisibility";
import { LunarFrame } from "../client/src/lunarFrame";
import { LunarTour } from "../client/src/lunarTour";
import { starField, precessStars } from "../client/src/starField";
import { registerDisk, returnDistance, spaceViewLayers } from "../client/src/spaceView";

const utc=Date.parse("2026-12-20T12:00:00Z");

test("HYG J2000 directions and apparent magnitudes survive six-byte packing", () => {
  const sky=starField(false);
  const {position,radiance} = sky.points.geometry.attributes;
  expect(sky.points.geometry.drawRange.count).toBe(5070);
  // HIP 32349, 91262 and 11767. +Z is the equinox and +X is RA 6h.
  for (const [hours,deg,mag] of [[6.752481,-16.716116,-1.44],[18.61564,38.783692,.03],[2.52975,89.264109,1.97]]) {
    const a=hours*Math.PI/12, d=deg*Math.PI/180;
    const target = new Vector3(Math.sin(a)*Math.cos(d),Math.sin(d),Math.cos(a)*Math.cos(d));
    let nearest = Infinity, m = 0;
    const point=new Vector3();
    for (let i=0;i<5070;i++) {
      const distance = point.fromBufferAttribute(position,i).distanceTo(target);
      if (distance<nearest) { nearest=distance; m=radiance.getW(i); }
    }
    expect(nearest).toBeLessThan(.000055);
    expect(Math.abs(m-mag)).toBeLessThan(.018);
  }
  sky.dispose();
});

test("IAU 1976 precession matches the ERFA pmat76 reference after axis permutation", () => {
  const q=new Quaternion();
  expect(precessStars(946728000000,q).angleTo(new Quaternion())).toBe(0);
  // MJD 50123.9999, first column in the usual equinox / east / north basis.
  const v=new Vector3(0,0,1).applyQuaternion(precessStars((50123.9999-40587)*86400000,q));
  expect(v.z).toBeCloseTo(.999999550432835,12);
  expect(v.x).toBeCloseTo(-.0008696632209485112,12);
  expect(v.y).toBeCloseTo(-.0003779153474950335,12);
  expect(q.length()).toBeCloseTo(1,13);
});

test("one fixed sky buffer, brightness ordered, with on-demand faint stars and no reallocation",async()=>{
  for (const compact of [true,false]) {
    const sky=starField(compact),g=sky.points.geometry;
    const pos=g.getAttribute("position"),colors=g.getAttribute("radiance");
    const first=pos.array.slice(0,5070*3);
    let wake=0;
    await Promise.all([sky.deepen(()=>wake++),sky.deepen(()=>wake++)]);
    expect(wake).toBe(1);
    expect(g.drawRange.count).toBe(5070);
    expect(sky.expose(true,.1,false)).toBe(true);
    expect(sky.uniforms.extension.value).toBeCloseTo(.25,5);
    expect(g.drawRange.count).toBe(compact?12495:25791);
    const v=new Vector3();
    let maxError=0,ordered=true;
    for(let i=0;i<g.drawRange.count;i++){
      maxError=Math.max(maxError,Math.abs(1-v.fromBufferAttribute(pos,i).length()));
      if(i>0 && colors.getW(i)<colors.getW(i-1)) ordered=false;
    }
    expect(ordered).toBe(true);
    expect(maxError).toBeLessThan(1e-6);
    for(let i=0;i<20;i++){
      sky.expose(false,0,true);
      expect(g.drawRange.count).toBe(5070);
      sky.expose(true,0,true);
      expect(g.getAttribute("position")).toBe(pos);
      expect(g.getAttribute("radiance")).toBe(colors);
    }
    expect(first).toEqual(pos.array.slice(0,5070*3));
    expect(sky.uniforms.extension.value).toBe(1);
    sky.dispose();
  }
});

test("late stellar data cannot wake or mutate a disposed scene",async()=>{
  const sky=starField(true);
  let calls=0;
  const loaded=sky.deepen(()=>calls++);
  sky.dispose();
  await loaded;
  sky.expose(true,1,true);
  expect(calls).toBe(0);
  expect(sky.points.geometry.drawRange.count).toBe(5070);
});

test("the equatorial frame is independent of Earth spin for fixed UTC and observer",()=>{
  const a=new Ephemeris().update(utc), observer=new SkyObserver();
  observer.orient(.2,1.5,a.angle);
  observer.update(a,3*6371);
  const q=observer.view.clone().multiply(precessStars(utc,new Quaternion()));
  const sun=observer.sun.clone(),moon=observer.moon.clone();
  const v=new Vector3(.4,.3,-.8).normalize(),ref=v.clone().applyQuaternion(q);
  // Rotate the terrestrial meridian through a full turn, including the zero
  // crossing. Rebuild the observer from the resulting Earth pose as on takeoff.
  let yaw=1.5;
  for(let i=0;i<=360;i+=10){
    const spin=i*Math.PI/180;
    const meridian=(a.angle+spin)%(2*Math.PI);
    yaw=observer.earthYaw(meridian,yaw);
    expect(yaw).toBeCloseTo(1.5+spin,12);
    observer.orient(.2,yaw,meridian);
    observer.update(a,3*6371);
    expect(observer.sun.distanceTo(sun)/sun.length()).toBeLessThan(1e-12);
    expect(observer.moon.distanceTo(moon)/moon.length()).toBeLessThan(1e-12);
    const frame=observer.view.clone().multiply(precessStars(utc,new Quaternion()));
    expect(v.clone().applyQuaternion(frame).distanceTo(ref)).toBeLessThan(1e-12);
  }
});

test("non-solar opening grows from a point without a dark interval and settles on the same beat",()=>{
  let previous=0;
  for(let ms=0;ms<=INTRO_MS;ms+=10){
    const f=earthArrival(ms);
    expect(f.scale).toBeGreaterThanOrEqual(previous);
    expect(f.scale).toBeLessThanOrEqual(1);
    expect(f.point+f.surface).toBeGreaterThan(.85);
    expect(f.sun).toBe(1);
    previous=f.scale;
  }
  expect(earthArrival(0).scale).toBeLessThan(.01);
  expect(earthArrival(INTRO_MS)).toEqual(settled);
});

test("news zoom survives a trip, with a safe refit only after a real aspect change",()=>{
  const pose={pitch:.3,yaw:-3,distance:7.45,aspect:1.35,clustered:true,hold:421};
  expect(returnDistance(pose,pose.aspect,3.4)).toBe(pose.distance);
  expect(returnDistance(pose,.5,5.6)).toBe(pose.distance);
  expect(returnDistance({...pose,distance:4},.45,6)).toBe(6);
  expect(returnDistance({...pose,distance:6},.5,5.6)).toBe(fitDistance(.5));
  expect(returnDistance({...pose,aspect:.45,distance:12},1.6,3.4)).toBe(6);
});

test("both images share exactly one circular silhouette during registered handoff",()=>{
  const a={x:632,y:393,radius:281}, b={x:683,y:384,radius:312};
  const out=registerDisk(a,b), incoming=registerDisk(b,a);
  for(const t of [0,.1,.25,.5,.85,1]) for(const angle of [0,.8,2.4,4.6]) {
    for(const [k,dx] of [["x",Math.cos(angle)],["y",Math.sin(angle)]] as const){
      const pa=a[k]+a.radius*dx,pb=b[k]+b.radius*dx;
      const old=pa*(1-t)+t*(pa*out.scale+out[k]);
      const next=(pb*incoming.scale+incoming[k])*(1-t)+t*pb;
      expect(old).toBeCloseTo(next,9);
    }
  }
});

test("a half-scaled departure launches continuously, then returns at true body radii",()=>{
  const tour=new LunarTour(new AstronomyClock(),()=>{});
  const frame=new Ephemeris().update(utc), lunar=new LunarFrame().update(utc,frame);
  const camera=new PerspectiveCamera(42,16/9,.1,100),group=new Group();
  camera.position.z=8;
  tour.resize(1366,768);
  tour.setHomeRadius(1);
  tour.updateHomeRadius(.21,false);
  expect(tour.homeRadius).toBeCloseTo(3,8);
  tour.setActive(true,group,camera,utc,new Quaternion());
  const tick=(t:number,reduced:boolean)=>{
    const sample=tour.resolveTime(utc,t,frame,reduced);
    tour.update(t,.016,reduced,sample,frame,lunar,camera,group,2,"mapped");
  };
  tour.fly("near");tick(0,false);
  expect(tour.pose.moonScale).toBeCloseTo(3,8);
  expect(tour.pose.sunScale).toBeCloseTo(3,8);
  tick(1,true);
  tour.fly("home");tick(16,true);
  expect(tour.pose.moonScale).toBe(1);
  expect(tour.pose.sunScale).toBe(1);
  expect(tour.pose.earthScale).toBe(1);
  expect(tour.time.clock.live).toBe(true);
});

test("space masks only news content and leaves preferences intact",()=>{
  const saved=Object.freeze({sun:false,moon:true,aurora:true,autoRotate:true,daylight:false,markers:true,
    labels:true,particles:true,rates:true,arcs:true,iss:true});
  expect(spaceViewLayers(saved,true)).toEqual({sun:false,moon:true,aurora:true,autoRotate:true,daylight:true,
    markers:false,labels:false,particles:false,rates:false,arcs:false,iss:false});
  expect(spaceViewLayers(saved,false)).toBe(saved);
});
