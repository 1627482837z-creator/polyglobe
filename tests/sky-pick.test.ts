import { expect, test } from "bun:test";
import { Group, PerspectiveCamera, Vector3 } from "three";
import { AstronomyClock, Ephemeris } from "../client/src/astronomy";
import { LunarFrame } from "../client/src/lunarFrame";
import { LunarTour } from "../client/src/lunarTour";
import { isSkyTap, skyPicker, type SkyPress } from "../client/src/skyPick";

const rect={left:21,top:38,width:900,height:600};
const cx=rect.left+rect.width/2, cy=rect.top+rect.height/2;

function scene() {
  const camera=new PerspectiveCamera(42,1.5,.1,100);
  camera.position.z=8;
  camera.updateMatrixWorld();
  const earth=new Group(), moon=new Group(), sun=new Group();
  moon.position.set(0,0,-26);
  sun.position.set(0,0,-58);
  moon.scale.setScalar(.12);
  sun.scale.setScalar(.25);
  const pick=skyPicker(camera,[
    {body:"sun",object:sun,radius:1},
    {body:"moon",object:moon,radius:1},
    {body:"earth",object:earth,radius:2},
  ]);
  const project=(o:Group)=>{
    const p=o.position.clone().project(camera);
    return [cx+p.x*rect.width/2,cy-p.y*rect.height/2] as const;
  };
  return {camera,earth,moon,sun,pick,project};
}

test("the nearest surface wins across the three scene ranges, including a transit",()=>{
  const {earth,moon,sun,pick}=scene();
  expect(pick(cx,cy,rect,false)).toBe("earth");
  earth.visible=false;
  expect(pick(cx,cy,rect,true)).toBe("moon");
  moon.visible=false;
  expect(pick(cx,cy,rect,true)).toBe("sun");
  sun.visible=false;
  expect(pick(cx,cy,rect,true)).toBeUndefined();
  moon.visible=sun.visible=earth.visible=true;
  moon.position.z=5;
  expect(pick(cx,cy,rect,true)).toBe("moon");
  expect(pick(cx+50,cy,rect,true)).toBe("earth");
});

test("tiny discs get CSS pixel hit areas independent of render DPR",()=>{
  const {moon,sun,pick,project}=scene();
  moon.position.x=12;
  sun.position.y=21;
  for(const [body,o] of [["moon",moon],["sun",sun]] as const) {
    const [x,y]=project(o);
    expect(pick(x,y,rect,false)).toBe(body);
    expect(pick(x+10,y,rect,false)).toBe(body);
    expect(pick(x+17,y,rect,false)).toBeUndefined();
    expect(pick(x+17,y,rect,true)).toBe(body);
    expect(pick(x+23,y,rect,true)).toBeUndefined();
  }
});

test("no halo through Earth, outside the viewport, behind the eye or across the far plane",()=>{
  const {moon,sun,camera,pick,project}=scene();
  const px=rect.height*.5*camera.projectionMatrix.elements[5];
  const edge=px*2/Math.sqrt(8**2-2**2);
  moon.position.x=(edge-6)*34/px;
  expect(pick(cx+edge+3,cy,rect,true)).toBeUndefined();
  expect(pick(cx+edge-6,cy,rect,true)).toBe("earth");
  moon.position.x=(rect.width/2+9)*34/px;
  expect(pick(rect.left+rect.width-1,cy,rect,true)).toBeUndefined();
  expect(pick(...project(moon),rect,false)).toBeUndefined();
  moon.position.set(2,0,14);
  sun.position.set(39,0,-110);
  expect(pick(...project(moon),rect,true)).toBeUndefined();
  expect(pick(...project(sun),rect,true)).toBeUndefined();
  expect(pick(cx,cy,{...rect,width:0},false)).toBeUndefined();
});

test("a partially visible Moon remains selectable at the exposed limb only",()=>{
  const {moon,camera,pick}=scene();
  const px=rect.height*.5*camera.projectionMatrix.elements[5];
  const edge=px*2/Math.sqrt(8**2-2**2);
  moon.position.x=(edge-2)*34/px;
  moon.scale.setScalar(.45);
  expect(pick(cx+edge-2,cy,rect,true)).toBe("earth");
  expect(pick(cx+edge+5,cy,rect,true)).toBe("moon");
  expect(pick(cx+edge+15,cy,rect,true)).toBeUndefined();
});

test("hit position follows off-axis framing, animated radii and zoom",()=>{
  const {camera,earth,moon,pick,project}=scene();
  earth.position.set(-1,-.25,-15);earth.scale.setScalar(.85);
  moon.position.set(3,1,-12);
  camera.zoom=1.8;camera.setViewOffset(900,600,0,91,900,600);
  const [x,y]=project(moon);
  expect(pick(x,y,rect,false)).toBe("moon");
  expect(pick(x+32,y,rect,false)).toBeUndefined();
  moon.scale.multiplyScalar(5);
  expect(pick(x+32,y,rect,false)).toBe("moon");
  expect(pick(...project(earth),rect,false)).toBe("earth");
  camera.clearViewOffset();
  expect(pick(x,y,rect,false)).toBeUndefined();
  expect(pick(...project(moon),rect,false)).toBe("moon");
});

test("only a short release on the original pointer completes an armed tap",()=>{
  const down:SkyPress={id:3,x:200,y:140,time:100,body:"moon"};
  const up={type:"pointerup",pointerId:3,clientX:201,clientY:142,timeStamp:213};
  expect(isSkyTap(down,up)).toBe(true);
  for (const changed of [{type:"pointercancel"},{type:"lostpointercapture"},{pointerId:4},{clientX:206},{timeStamp:800}])
    expect(isSkyTap(down,{...up,...changed})).toBe(false);
});

test("body taps use the tour's flight queue and keep a local far-side view intact",()=>{
  const clock=new AstronomyClock(), tour=new LunarTour(clock,()=>{});
  const {camera,earth}=scene(),frame=new Ephemeris(),lunar=new LunarFrame();
  const utc=Date.parse("2026-12-18T04:00:00Z");
  tour.resize(900,600);
  const step=()=>{
    const t=tour.resolveTime(utc,200,frame,true);
    tour.update(200,.016,true,t,frame,lunar.update(t,frame),camera,earth,2,"mapped");
  };
  tour.visitBody("sun");
  expect(tour.pending).toBe("sun");
  tour.setActive(true,earth,camera,utc);
  step();
  expect(tour.mode).toBe("sun");
  const lens=camera.zoom;
  tour.visitBody("sun");step();expect(camera.zoom).toBeCloseTo(lens*1.65,6);
  tour.visitBody("sun");step();expect(camera.zoom).toBeCloseTo(lens,6);
  tour.visitBody("moon");step();expect(tour.mode).toBe("near");
  tour.select("far",200);step();
  const before=tour.view.clone(),eye=new Vector3().copy(tour.pose.eye);
  tour.visitBody("moon");step();
  expect(tour.mode).toBe("far");
  expect(tour.view.angleTo(before)).toBeLessThan(1e-6);
  expect(tour.pose.eye.distanceTo(eye)).toBeLessThan(.001);
  tour.select("orbit",200);step();
  tour.visitBody("moon");step();expect(tour.mode).toBe("near");
  tour.select("earth",200);step();
  tour.visitBody("earth");step();expect(tour.mode).toBe("home");
});
