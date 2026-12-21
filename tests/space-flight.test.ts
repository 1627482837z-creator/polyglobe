import { expect, test } from "bun:test";
import { Group, PerspectiveCamera, Quaternion, Vector3 } from "three";
import { AstronomyClock, earthKm, Ephemeris, SkyObserver } from "../client/src/astronomy";
import { dayMs, lunarKm, LunarFrame } from "../client/src/lunarFrame";
import { LunarTour } from "../client/src/lunarTour";
import { bodyOf, centerOf, type Destination, framingDistance, homeLens, ObserverPose, solarKm, SpaceFlight } from "../client/src/spaceFlight";
import { fitDistance } from "../client/src/labelVisibility";

const start=Date.parse("2026-11-17T11:48:00Z");
const venues=["home","near","sun"] as const;
const modes:Destination[]=["home","near","far","sun","orbit","earth"];
const sizes=[[1366,768],[390,844],[568,320],[320,568],[844,390],[1024,768]];
function setup(w=1366,h=768,utc=start,pitch=.24,yaw=.94,z=8) {
  const group=new Group(), camera=new PerspectiveCamera(42,w/h,.1,100);
  camera.position.z=z;
  group.rotation.set(pitch,yaw,0);
  const frame=new Ephemeris().update(utc),lunar=new LunarFrame().update(utc,frame);
  const nav=new SkyObserver();
  nav.orient(pitch,yaw,frame.angle);
  const tour=new LunarTour(new AstronomyClock(),()=>{});
  tour.resize(w,h);
  tour.setActive(true,group,camera,utc,nav.view);
  const tick=(now:number,reduced=false,wall=utc)=>{
    const t=tour.resolveTime(wall,now,frame,reduced);
    lunar.update(t,frame);
    return tour.update(now,1/60,reduced,t,frame,lunar,camera,group,2,"mapped");
  };
  const settle=(dest:Destination)=>{
    tour.fly(dest);
    tick(0,true);
    return new ObserverPose().copy(tour.pose);
  };
  return {tour,frame,lunar,group,camera,nav,tick,settle};
}

function expectSame(a:ObserverPose,b:ObserverPose) {
  expect(a.eye.distanceTo(b.eye)).toBeLessThan(1e-6);
  expect(a.view.angleTo(b.view)).toBeLessThan(1e-7);
  for(const k of ["lens","shift","sunScale","moonScale","earthScale","trail"] as const)
    expect(a[k]).toBeCloseTo(b[k],9);
}

test("the starting orbit exactly preserves Earth, sky, perspective and presentation scale",()=>{
  const {group,tour,camera,nav,tick}=setup();
  const original=group.quaternion.clone(),home=new ObserverPose().copy(tour.pose);
  tour.fly("sun");
  tick(16);
  expectSame(tour.pose,home);
  expect(tour.view.angleTo(nav.view)).toBeLessThan(1e-7);
  expect(group.quaternion.angleTo(original)).toBeLessThan(1e-7);
  expect(group.position.length()).toBeLessThan(1e-9);
  expect(group.scale.x).toBeCloseTo(1,9);
  expect(camera.zoom).toBe(1);
  expect(tour.pose.sunScale).toBe(5);
  expect(tour.pose.moonScale).toBe(5);
});

test("all six routes hold and resume at 10%, 50%, 90%, with no stale control owner",()=>{
  for(const a of venues)for(const b of venues)if(a!==b)for(const cut of [.1,.5,.9]) {
    const {tour,frame,tick,settle}=setup();
    const before=settle(a);
    tour.fly(b);
    tick(0);
    expectSame(tour.pose,before);
    let now=0;
    const route=tour.flight!;
    while(route.progress<cut)tick(now+=16);
    const held=new ObserverPose().copy(tour.pose),p=route.progress;
    tour.interrupt();tick(now+=16);tick(now+=5500);
    expectSame(held,tour.pose);
    expect(route.progress).toBe(p);
    tour.fly(b);tick(now+=16);
    expectSame(held,tour.pose);
    expect(route.held).toBe(false);
    expect(route.progress).toBe(p);
    tick(now+=16);
    expect(route.progress).toBeGreaterThan(p);
    tour.drag(38,-12,750);tour.zoomBy(1.12);tick(now+=16);
    const moved=new ObserverPose().copy(tour.pose);
    expect(moved.view.angleTo(held.view)).toBeGreaterThan(.0005);
    expect(tour.flight?.held).toBe(true);
    tour.fly(b);tick(now+=16);
    expectSame(tour.pose,moved);
    for(let k=0;k<260&&tour.flight;k++)tick(now+=16);
    expect(tour.flight).toBeUndefined();
    expect(tour.mode).toBe(b);
    const dest=centerOf(bodyOf(b),frame).clone().sub(tour.pose.eye).applyQuaternion(tour.view).normalize();
    expect(dest.z).toBeCloseTo(-1,10);
  }
});

test("retargeting in flight, background suspension and reduced motion keep a single pose",()=>{
  const {tour,tick,settle}=setup();
  settle("sun");
  let now=0;
  for(const dest of ["home","near","orbit","far","earth","sun"] as const) {
    const pose=new ObserverPose().copy(tour.pose);
    tour.fly(dest);tick(now+=17);
    expectSame(tour.pose,pose);
    for(let i=0;i<21;i++)tick(now+=17);
    const half=new ObserverPose().copy(tour.pose);
    tour.flight!.pauseClock();tick(now+=9500);
    expectSame(half,tour.pose);
  }
  tick(now+=17,true);
  expect(tour.flight).toBeUndefined();
  expect(tour.mode).toBe("sun");
  tour.fly("home");tick(now+=16,true);
  expect(tour.flight).toBeUndefined();
  expect(tour.pose.lens).toBe(1);
});

test("return from 31-day demonstration follows the short rotation and resumes live sunlight",()=>{
  const {tour,tick,frame,settle}=setup();
  settle("near");
  tour.time.seek(26.6,0);tour.time.rate(72,start,0);tour.time.toggle(start,0);tick(160);
  expect(tour.time.clock.playing).toBe(true);
  tour.fly("sun");tick(180);
  expect(tour.time.clock.playing).toBe(false);
  expect(tour.time.clock.live).toBe(false);
  tick(220,true);
  tour.fly("home");tick(240);
  const sun=frame.sun.clone();
  let maxAngle=0,now=240;
  while(tour.flight&&now<6000) {
    tick(now+=16,false,start+now);
    maxAngle=Math.max(maxAngle,sun.angleTo(frame.sun));
    sun.copy(frame.sun);
  }
  expect(maxAngle).toBeLessThan(.025);
  expect(tour.time.clock.live).toBe(true);
  expect(frame.sun.distanceTo(new Ephemeris().update(start+now).sun)).toBeLessThan(.02);
});

test("a hidden tab does not consume a face turn or an interrupted UTC hand-off",()=>{
  const {tour,tick,settle,frame,lunar}=setup();
  settle("near");
  tour.rotateTo(Math.PI,0);
  for(let i=0;i<=26;i++) tick(16*i);
  const last=new ObserverPose().copy(tour.pose);
  tour.pauseClock();tick(30000);
  expectSame(tour.pose,last);
  tick(30016);expect(tour.pose.view.angleTo(last.view)).toBeGreaterThan(.02);
  tour.time.seek(12.7,30020);tour.fly("home");
  let t=30020;
  do tick(t+=16);while(tour.flight!.progress<.6);
  const sun=frame.sun.clone(),attitude=lunar.attitude.clone();
  tour.pauseClock();tick(t+=17000);
  expect(frame.sun.distanceTo(sun)).toBeLessThan(.001);
  expect(lunar.attitude.angleTo(attitude)).toBeLessThan(1e-6);
  tour.interrupt();tick(t+=16,true);
  expect(tour.time.clock.live).toBe(false);
  expect(tour.flight!.held).toBe(true);
  tour.fly("home");tick(t+16,true);
  expect(tour.flight).toBeUndefined();
  expect(tour.time.clock.live).toBe(true);
});

test("camera range, near and far clipping, and fit adapt to each aspect ratio",()=>{
  for(const [w,h] of sizes){
    const {tour,camera,group,settle,frame}=setup(w,h);
    for(const mode of modes) {
      const p=settle(mode);
      const z=camera.position.z;
      const de=group.position.clone().sub(camera.position).length();
      for(const [range,r] of [[de,2*group.scale.x],[tour.moonDistance,tour.moonDistance*lunarKm*p.moonScale/tour.moon.length()],[tour.sunDistance,tour.sunDistance*solarKm*p.sunScale/tour.sun.length()]]) {
        expect(range-r).toBeGreaterThan(camera.near);
        expect(range+r).toBeLessThan(camera.far);
      }
      expect(z).toBe(8);
      const body=bodyOf(mode),d=p.eye.distanceTo(centerOf(body,frame));
      const r=body==="sun"?solarKm:body==="moon"?lunarKm:earthKm;
      const tangent=Math.tan(camera.fov*Math.PI/360);
      const fraction=p.lens*r/(tangent*Math.sqrt(d*d-r*r));
      if(mode!=="home"&&mode!=="orbit") {
        expect(fraction*h).toBeLessThan(.9*w);
        expect(h*(.5-p.shift-fraction/2)).toBeGreaterThan(60);
        expect(h*(.5+p.shift-fraction/2)).toBeGreaterThan(73);
        expect(framingDistance(r,fraction,p.lens,tangent)).toBeCloseTo(d,6);
      }
    }
  }
});

test("the Earth lens clears the toolbar and returns to the very same optical frame",()=>{
  for(const [w,h] of [...sizes,[820,730],[640,360],[1920,1080]]) {
    const z=fitDistance(w/h);
    const {tour,camera,tick,settle}=setup(w,h,start,.16,-.94,z);
    tour.homeZoom=homeLens(w,h,camera.fov);
    const home=settle("home");
    const diameter=h*home.lens/(Math.tan(camera.fov*Math.PI/360)*Math.sqrt((z/2)**2-1));
    expect(diameter).toBeLessThanOrEqual(.95*w+.0001);
    expect((h-diameter)/2).toBeGreaterThan(71.99);
    settle("sun");
    tour.fly("home");
    for(let n=0;n<250;n++)tick(16*n);
    expectSame(home,tour.pose);
    expect(camera.zoom).toBeCloseTo(tour.homeZoom,8);
  }
});

test("rejoining live UTC transports lunar attitude and light, including a redirected return",()=>{
  for(const days of [2.9,12.5,13.6,14.4,24,30.5]){
    const {tour,frame,lunar,settle,tick}=setup();
    settle("near");tour.time.seek(days,0);tick(0);
    let last=lunar.attitude.clone(),max=0,now=0,redirected=false;
    tour.fly("home");
    for(let i=0;i<600;i++){
      tick(now+=16,false,start+now);
      if(!redirected && (tour.flight?.progress??0)>.58){
        tour.fly("near");
        redirected=true;
      }
      max=Math.max(max,last.angleTo(lunar.attitude));
      last.copy(lunar.attitude);
      expect(lunar.earth.z).toBeGreaterThan(.93);
      expect(lunar.sun.clone().applyQuaternion(lunar.attitude).distanceTo(frame.moonToSun)).toBeLessThan(1e-8);
      if(!tour.flight&&tour.time.clock.live)break;
    }
    expect(redirected).toBe(true);
    expect(tour.time.clock.live).toBe(true);
    expect(tour.flight).toBeUndefined();
    expect(max).toBeLessThan(.11);
    expect(lunar.attitude.angleTo(new LunarFrame().update(start+now,frame).attitude)).toBeLessThan(1e-6);
  }
});

test("all directed routes stay outside the physical and displayed disks across dates and headings",()=>{
  const p=new ObserverPose(),prev=new ObserverPose();
  let clearance=Infinity, physical=Infinity,maxStep=0,samples=0;
  const scratch=new Vector3(),path=new Vector3();
  for(let j=0;j<30;j++){
    const [w,h]=sizes[j%sizes.length];
    const {settle,frame}=setup(w,h,start+dayMs*12.47*j,Math.sin(j*1.38),j*.762,3.4+j%9);
    const poses=Object.fromEntries(modes.map(m=>[m,settle(m)])) as Record<Destination,ObserverPose>;
    for(const a of modes)for(const b of modes)if(a!==b) {
      const flight=new SpaceFlight(poses[a],poses[b],b,frame);
      const n=Math.ceil(flight.duration*.06);
      prev.copy(poses[a]);
      for(let i=0;i<=n;i++) {
        flight.sample(i/n,poses[b],frame,p);
        if(!Number.isFinite(p.lens+p.eye.length())||p.lens<=0||Math.abs(1-p.view.length())>1e-8)throw Error("invalid lens or attitude");
        maxStep=Math.max(maxStep,p.view.angleTo(prev.view));
        path.subVectors(p.eye,prev.eye);
        for(const key of ["earth","moon","sun"] as const) {
          const center=centerOf(key,frame);
          const r=key==="moon"?lunarKm:key==="earth"?earthKm:solarKm;
          const scale=key==="moon"?p.moonScale:key==="earth"?p.earthScale:p.sunScale;
          clearance=Math.min(clearance,p.eye.distanceTo(center)/(scale*r));
          scratch.subVectors(prev.eye,center);
          const t=Math.max(0,Math.min(1,-scratch.dot(path)/Math.max(1e-12,path.lengthSq())));
          const min=scratch.addScaledVector(path,t).length()/r;
          physical=Math.min(physical,min);
          if(min<1.02)throw Error("surface crossing "+[j,a,b,i,n,key,min]);
        }
        prev.copy(p); samples++;
      }
      expectSame(p,poses[b]);
    }
  }
  expect(samples).toBeGreaterThan(100000);
  expect(clearance).toBeGreaterThan(1.08);
  expect(physical).toBeGreaterThan(1.02);
  expect(maxStep).toBeLessThan(.14);
});
