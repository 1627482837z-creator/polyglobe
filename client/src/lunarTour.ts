import * as T from "three";
import { AstronomyClock, earthKm, Ephemeris } from "./astronomy";
import { dayMs, lunarKm, LunarFrame } from "./lunarFrame";
import { LunarTime, span } from "./lunarTime";
import { bodyOf, centerOf, type Body, type Destination, framingDistance, ObserverPose, origin, renderRange, solarKm, SpaceFlight } from "./spaceFlight";
import type { MoonSource } from "./moon";

export type LunarView = "near" | "far" | "orbit" | "earth";
export type LunarReadout = {
  utc: number; offset: number; live: boolean; playing: boolean; speed: number;
  flight: "flying" | "held" | "settled"; progress:number; range:number;
  solarFacing:number; restoring:boolean;
  view: Destination; free: boolean; realScale: boolean; source: MoonSource;
  illumination: number; elongation: number; distance: number; visibleFraction: number;
  longitude: number; latitude: number;
};
const east = new T.Vector3(1,0,0);
const north = new T.Vector3(0,1,0);
const clamp = T.MathUtils.clamp;

// Fit the default disk inside the space between the two control rows.
// Off-axis projection shifts the whole sky together, never the Moon alone.
export function lunarFraming(w: number, h: number) {
  const landscape = h <= 545 && w > h;
  const narrow = w <= 780 && !landscape;
  const top = narrow ? (h <= 710 ? 199 : 270) : 73;
  const bottom = landscape ? 102 : narrow ? 159 : 178;
  const availableWidth=narrow||landscape?.83*w:w-(w<=980?350:442);
  const fill = Math.max(.12, Math.min(.72, availableWidth/h, (h-top-bottom)/h));
  return {fill, offset:(bottom-top)/2};
}

// One past sidereal month of geocentric positions, not a decorative ellipse.
// Cache the 4 h knots for a session. Only the head follows the current instant.
function orbitTrail() {
  const count = 165, step = dayMs/6;
  const positions = new T.BufferAttribute(new Float32Array(3*count),3).setUsage(T.DynamicDrawUsage);
  const colors = new T.BufferAttribute(new Float32Array(4*count),4);
  for (let i=0; i<count; i++) {
    const t = i/(count-1);
    colors.setXYZW(i,.26,.49,.65,.65*Math.pow(t,.75));
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute("position",positions);
  geometry.setAttribute("color",colors);
  const line = new T.Line(geometry,new T.LineBasicMaterial({
    vertexColors:true, transparent:true, depthWrite:false,
  }));
  line.name = "Lunar orbit · past positions";
  line.frustumCulled = false;
  line.renderOrder = -9;
  line.visible = false;
  line.raycast = () => {};
  const cache = new Map<number,T.Vector3>(), sample = new Ephemeris();
  let last = NaN;
  function set(utc: number, frame: Ephemeris) {
    const end = Math.floor(utc/step);
    if (last !== end) {
      if (cache.size > count + span*6 + 8) cache.clear();
      for (let i=0; i<count-1; i++) {
        const key = end - (count-2-i);
        let p = cache.get(key);
        if (!p) {
          p = sample.update(key*step).moon.clone();
          cache.set(key,p);
        }
        positions.setXYZ(i,p.x,p.y,p.z);
      }
      last = end;
    }
    const p = frame.moon;
    positions.setXYZ(count-1,p.x,p.y,p.z);
    positions.needsUpdate = true;
  }
  return {line,set};
}

// A local observer expressed in the existing scene's +Z camera frame. Keep
// physical vectors in km until projecting into the finite 0.1–100 depth range.
export class LunarTour {
  readonly time: LunarTime;
  readonly pose = new ObserverPose();
  readonly view = this.pose.view;
  readonly sun = new T.Vector3();
  readonly moon = new T.Vector3();
  readonly trail = orbitTrail();
  readonly eye = new T.Vector3(); // in view axes, relative to Earth's centre
  private readonly destination = new ObserverPose();
  private readonly right = new T.Vector3();
  private readonly up = new T.Vector3();
  private readonly axis = new T.Vector3();
  private readonly rotation = new T.Quaternion();
  private readonly basis = new T.Matrix4();
  private readonly angles = new T.Euler();
  private readonly saved = new T.Euler();
  private readonly home = new T.Quaternion();
  private width = 1;
  private height = 1;
  private framing = lunarFraming(1,1);
  private resized = true;
  private yaw = 0;
  private pitch = 0;
  private zoom = 1;
  private goal = 1;
  private turn?: {last?: number; elapsed: number; from: number; to: number; pitch: number};
  private lastMessage = -Infinity;
  private changed = true;
  private previousSource?: MoonSource;
  private lastPlaying = false;
  private planned = false;
  private heldZoom = 1;
  private steered = false;
  pending?: Destination;
  flight?: SpaceFlight;
  active = false;
  homeZoom = 1;
  homeRadius = 5;
  homeTarget: 1 | 5 = 5;
  reportHome?: (utc: number, above: boolean) => void;
  private radiusFrom = 5;
  private radiusTime = 0;
  setHomeRadius(target: 1 | 5) {
    this.homeTarget = target;
    this.radiusFrom = this.homeRadius;
    this.radiusTime = 0;
    this.invalidate();
  }
  updateHomeRadius(dt:number,reduced:boolean) {
    if (this.homeRadius === this.homeTarget) return false;
    this.radiusTime += dt;
    const t = reduced ? 1 : T.MathUtils.smootherstep(this.radiusTime,0,.42);
    this.homeRadius = t === 1 ? this.homeTarget : T.MathUtils.lerp(this.radiusFrom,this.homeTarget,t);
    return true;
  }
  mode: Destination = "near";
  free = false;
  realScale = false;
  moonDistance = 18;
  sunDistance = 66;
  report?: (snapshot?: LunarReadout) => void;
  get close() { return this.mode === "near" || this.mode === "far"; }
  get magnified() { return this.goal>1.1; }
  get detailed() { return this.close || this.pose.eye.distanceTo(this.lastMoon)<155000; }
  private readonly lastMoon = new T.Vector3();

  constructor(clock: AstronomyClock, private readonly wake: () => void) {
    this.time = new LunarTime(clock);
  }
  invalidate() { this.changed = true; this.wake(); }
  resize(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.framing = lunarFraming(width,height);
    this.resized = true;
  }
  setActive(active: boolean, group: T.Group, camera: T.PerspectiveCamera, wall: number,
    homeView?: T.Quaternion) {
    if (this.active === active) return;
    this.active = active;
    this.time.reset(wall);
    this.turn = this.flight = undefined;
    this.planned = false;
    this.rejoin = undefined;
    if (active) {
      this.saved.copy(group.rotation);
      this.home.copy(homeView ?? group.quaternion);
      this.resized = true;
      this.mode = "near";
      this.free = this.realScale = false;
      this.yaw = this.pitch = 0;
      this.zoom = this.goal = 1;
      this.changed = true;
      this.homePose(this.pose,camera);
      // If the scale was changing, take off at the last displayed radius.
      this.homeRadius = this.homeTarget;
    } else {
      this.pending = undefined;
      group.position.set(0,0,0);
      group.scale.setScalar(1);
      group.rotation.copy(this.saved);
      group.visible = true;
      this.trail.line.visible = false;
      camera.zoom = 1;
      camera.clearViewOffset();
      this.report?.();
    }
  }
  private homePose(p: ObserverPose, camera: T.PerspectiveCamera) {
    p.view.copy(this.home);
    p.orbit(origin,camera.position.z*earthKm/2,this.rotation);
    p.lens=this.homeZoom;
    p.shift=p.trail=0;
    p.earthScale=1;
    p.sunScale=p.moonScale=this.homeRadius;
  }
  // Navigation, including a new destination mid-flight, starts with the
  // last presented frame. Never ask the Earth controls to write a second pose.
  fly(mode: Destination) {
    if(mode==="home" && !this.active && !this.pending) return;
    if(this.flight && mode===this.mode && !this.pending && !this.steered) {
      if (this.flight.held) {
        this.flight.held=false;
        this.flight.pauseClock();
        this.invalidate();
      }
      return;
    }
    this.pending=mode;
    this.turn=undefined;
    this.invalidate();
  }
  visitBody(body: Body) {
    if (this.active && !this.flight && !this.pending &&
        ((body==="moon" && this.close) || (body==="sun" && this.mode==="sun"))) {
      // Keep the current hemisphere and the user's viewing direction.
      this.goal=this.magnified ? 1 : 1.65;
      this.invalidate();
      return;
    }
    this.fly(body==="earth" ? "home" : body==="moon" ? "near" : "sun");
  }
  select(mode: LunarView, now: number) {
    if(this.flight || this.pending || !((this.close && (mode==="near"||mode==="far")) || this.mode===mode)) {
      this.fly(mode);
      return;
    }
    this.rotateTo(mode==="far" ? Math.PI : 0,now);
    this.mode=mode;
  }
  rotateTo(target: number, now: number) {
    const delta=Math.atan2(Math.sin(target-this.yaw),Math.cos(target-this.yaw));
    this.turn={last:now,elapsed:0,from:this.yaw,to:this.yaw+delta,pitch:this.pitch};
    this.goal=1;
    this.free=false;
    this.invalidate();
  }
  interrupt() {
    if(this.flight && !this.flight.held) {
      this.flight.held=true;
      this.steered=false;
      this.heldZoom=this.pose.lens;
      this.invalidate();
    }
    if(this.turn) {
      this.turn=undefined;
      this.free=true;
      this.invalidate();
    }
  }
  // A hidden tab must not consume the rest of a turn or a clock hand-off.
  pauseClock() {
    this.flight?.pauseClock();
    if(this.turn) this.turn.last=undefined;
    if(this.rejoin) this.rejoin.last=undefined;
  }
  drag(dx: number, dy: number, size: number) {
    this.interrupt();
    if(this.flight) {
      this.steered=true;
      const k=.98/(Math.max(160,size)*Math.max(.35,this.pose.lens));
      this.rotation.setFromEuler(this.angles.set(dy*k,dx*k,0));
      this.view.premultiply(this.rotation).normalize();
    } else {
      const k=3.5/(Math.max(180,size)*this.zoom);
      this.yaw+=dx*k;
      this.pitch=clamp(this.pitch+dy*k,-1.52,1.52);
      this.free=true;
    }
    this.invalidate();
  }
  zoomBy(factor: number) {
    this.interrupt();
    if(this.flight) {
      this.steered=true;
      this.heldZoom=clamp(this.heldZoom*factor,.32,60);
    }
    else this.goal=clamp(this.goal*factor,.6,this.mode==="orbit"?1.65:3.5);
    this.invalidate();
  }
  // Demonstrations pause on departure. On the way home, ease the orientations
  // onto the live sky via shortest arcs rather than spinning Earth up to 31 times.
  private rejoin?: {
    elapsed:number; from:Ephemeris; live:Ephemeris; last?:number;
    start: T.Quaternion; current: LunarFrame; attitude: T.Quaternion;
  };
  resolveTime(wall: number, now: number, frame: Ephemeris, reduced: boolean) {
    if (this.pending && this.time.clock.playing) this.time.toggle(wall,now);
    const utc=this.time.read(wall,now);
    if (this.pending==="home" && !this.time.clock.live && !this.rejoin) {
      const from=new Ephemeris().update(utc);
      this.rejoin={elapsed:0,last:now,from,live:new Ephemeris(),
        start:new LunarFrame().update(utc,from).attitude, current:new LunarFrame(), attitude:new T.Quaternion()};
    }
    frame.update(utc);
    if(!this.rejoin) return utc;
    const {from,live}=this.rejoin;
    // Hold the departure sky through the initial pan. An accelerated Sun
    // must not race off-screen before the camera has even begun to move.
    if(this.rejoin.last!==undefined && !this.flight?.held && !this.pending && (!this.flight || this.flight.progress>.4)) {
      this.rejoin.elapsed+=clamp(now-this.rejoin.last,0,80)/Math.min(1120,(this.flight?.duration??1800)*.49);
    }
    this.rejoin.last=now;
    const f=reduced && (!this.flight?.held || this.pending) ? 1 : T.MathUtils.smootherstep(this.rejoin.elapsed,0,1);
    if(f===1) {
      this.rejoin=undefined;
      this.time.reset(wall);
      frame.update(wall);
      return wall;
    }
    live.update(wall);
    const d=live.angle-from.angle;
    frame.angle=from.angle+f*Math.atan2(Math.sin(d),Math.cos(d));
    for (const key of ["moon","sun"] as const) {
      const src=from[key], dst=live[key];
      this.rotation.setFromUnitVectors(this.axis.copy(src).normalize(),this.up.copy(dst).normalize());
      frame[key].copy(src).applyQuaternion(this.blend.identity().slerp(this.rotation,f))
        .setLength(T.MathUtils.lerp(src.length(),dst.length(),f));
      if (key==="moon") {
        // Use the same arc as the orbit, even close to opposition. Only
        // interpolate the residual libration in the Moon's local frame.
        const {start,current,attitude}=this.rejoin;
        attitude.multiplyQuaternions(this.blend,start);
        this.rotation.multiply(start).invert().multiply(current.update(wall,live).attitude);
        attitude.multiply(this.blend.identity().slerp(this.rotation,f)).normalize();
      }
    }
    frame.moonToSun.subVectors(frame.sun,frame.moon).normalize();
    frame.sunEarthFixed.copy(frame.sun).normalize().applyAxisAngle(north,-frame.angle);
    return utc;
  }
  private readonly blend = new T.Quaternion();
  private targetPose(frame: Ephemeris, camera: T.PerspectiveCamera) {
    const p=this.destination;
    if(this.mode==="home") {
      this.homePose(p,camera);
      return;
    }
    const overview=this.mode==="orbit", sun=this.mode==="sun";
    const {fill,offset}=this.framing;
    const tangent=Math.tan(camera.fov*Math.PI/360);
    this.rotation.setFromEuler(this.angles.set(this.pitch,this.yaw,0));
    p.trail=+overview;
    p.earthScale=p.moonScale=overview&&!this.realScale ? 12 : 1;
    p.sunScale=1;
    p.shift=offset/this.height;
    if(overview) {
      p.view.setFromAxisAngle(east,1.31).premultiply(this.rotation);
      p.orbit(origin,1_900_000,this.rotation);
      p.lens=fill*tangent*1_900_000/430000;
    } else {
      const target=centerOf(bodyOf(this.mode),frame);
      this.axis.copy(sun?frame.sun:frame.moon).normalize().multiplyScalar(this.mode==="earth"?1:-1);
      this.right.crossVectors(north,this.axis).normalize();
      this.up.crossVectors(this.axis,this.right);
      p.view.setFromRotationMatrix(this.basis.makeBasis(this.right,this.up,this.axis))
        .invert().premultiply(this.rotation);
      if(sun) {
        const narrow=this.width<=780 && this.height>545;
        const top=narrow?(this.height<=710?152:205):82;
        const bottom=narrow?114:96;
        const clearWidth=this.width>780 && this.height>545 ?
          this.width-(this.width<=980?356:470) : .72*this.width;
        const fraction=Math.max(.14,Math.min(.64,clearWidth/this.height,(this.height-top-bottom)/this.height));
        p.shift=(bottom-top)/(2*this.height);
        p.lens=1.65;
        p.orbit(target,framingDistance(solarKm,fraction,p.lens,tangent),this.rotation);
      } else {
        // The look-back station is 0.35 lunar radii above the near surface.
        // Rotate on the inner shell, never through the Moon's centre.
        const distance=this.close ? 60*lunarKm : frame.moon.length()-1.35*lunarKm;
        const r=this.close ? lunarKm : earthKm;
        p.lens=fill*tangent*Math.sqrt((distance/r)**2-1);
        p.orbit(target,distance,this.rotation);
      }
    }
    p.lens*=this.zoom;
  }
  private project(frame: Ephemeris, utc: number, camera: T.PerspectiveCamera, group: T.Group, radius: number) {
    const p=this.pose;
    this.lastMoon.copy(frame.moon);
    this.eye.copy(p.eye).applyQuaternion(p.view);
    this.sun.subVectors(frame.sun,p.eye).applyQuaternion(p.view);
    this.moon.subVectors(frame.moon,p.eye).applyQuaternion(p.view);
    const de=p.eye.length(), dm=this.moon.length(), ds=this.sun.length();
    const k=Math.min(radius/earthKm,18/Math.min(de,dm,ds));
    const earthRange=renderRange(de*k);
    group.position.copy(this.eye).multiplyScalar(-earthRange/de);
    group.position.z+=camera.position.z;
    group.scale.setScalar(p.earthScale*earthKm*earthRange/(de*radius));
    group.visible=this.eye.z> -earthKm*p.earthScale;
    group.quaternion.multiplyQuaternions(p.view,this.rotation.setFromAxisAngle(north,frame.angle));
    this.moonDistance=renderRange(dm*k);
    this.sunDistance=renderRange(ds*k);
    const track=this.trail.line;
    track.visible=p.trail>.0001;
    if(track.visible) {
      this.trail.set(utc,frame);
      track.material.opacity=p.trail;
      track.position.copy(group.position);
      track.scale.setScalar(earthRange/de);
      track.quaternion.copy(p.view);
    }
    const offset=p.shift*this.height;
    if(this.resized || !camera.view?.enabled || Math.abs(camera.view.offsetY-offset)>1e-7) {
      camera.zoom=p.lens;
      camera.setViewOffset(this.width,this.height,0,offset,this.width,this.height);
      this.resized=false;
    } else if(Math.abs(camera.zoom-p.lens)>1e-8) {
      camera.zoom=p.lens;
      camera.updateProjectionMatrix();
    }
  }
  update(now: number, dt: number, reduced: boolean, utc: number,
    frame: Ephemeris, lunar: LunarFrame, camera: T.PerspectiveCamera, group: T.Group,
    radius: number, source: MoonSource) {
    if(this.rejoin) lunar.orient(frame,this.rejoin.attitude);
    if (this.pending) {
      this.mode=this.pending;
      this.pending=undefined;
      this.planned=true;
      this.steered=false;
      this.zoom=this.goal=1;
      this.free=false;
      this.pitch=0;
      this.yaw=this.mode==="far"?Math.PI:0;
      this.changed=true;
    }
    if (this.turn) {
      const a=this.turn;
      if(a.last!==undefined) a.elapsed+=clamp(now-a.last,0,80);
      a.last=now;
      const f=reduced?1:T.MathUtils.smootherstep(a.elapsed,0,1050);
      this.yaw=T.MathUtils.lerp(a.from,a.to,f);
      this.pitch=a.pitch*(1-f);
      if(f===1) {
        this.turn=undefined;
        this.changed=true;
      }
    }
    const smooth=(v:number,goal:number)=>{
      const next=reduced?goal:T.MathUtils.lerp(v,goal,1-Math.exp(-12*dt));
      return Math.abs(next-goal)<.0002 ? goal : next;
    };
    this.zoom=smooth(this.zoom,this.goal);
    this.targetPose(frame,camera);
    if(this.planned) {
      this.flight=new SpaceFlight(this.pose,this.destination,this.mode,frame);
      this.planned=false;
    }
    const f=this.flight;
    if(f?.held) this.pose.lens=smooth(this.pose.lens,this.heldZoom);
    else if(f) {
      f.advance(now,reduced);
      f.sample(f.progress,this.destination,frame,this.pose);
      if(f.progress===1) {
        this.flight=undefined;
        this.changed=true;
      }
    } else this.pose.copy(this.destination);
    this.project(frame,utc,camera,group,radius);
    if (this.report && (this.changed || this.previousSource!==source ||
        now-this.lastMessage >= (this.flight || this.time.clock.playing || this.turn?80:400) ||
        (!this.time.clock.playing && !this.time.clock.live && this.lastPlaying))) {
      const v=this.axis.copy(this.moon).normalize().negate();
      const light=this.up.copy(frame.moonToSun).applyQuaternion(this.view);
      this.report({
        utc, offset:(utc-this.time.start)/dayMs, live:this.time.clock.live,
        playing:this.time.clock.playing, speed:this.time.speed, view:this.mode,
        free:this.free, realScale:this.realScale, source, illumination:lunar.illumination,
        elongation:lunar.elongation, distance:frame.moon.length(),
        visibleFraction:(1+v.dot(light))*.5,
        longitude:Math.atan2(lunar.earth.x,lunar.earth.z)*180/Math.PI,
        latitude:Math.asin(lunar.earth.y)*180/Math.PI,
        flight:this.flight ? this.flight.held?"held":"flying":"settled",
        progress:this.flight?.progress??1,
        range:this.pose.eye.distanceTo(centerOf(bodyOf(this.mode),frame)),
        solarFacing:Math.cos(this.pitch)*Math.cos(this.yaw),
        restoring:!!this.rejoin,
      });
      this.previousSource=source;
      this.lastMessage=now;
      this.changed=false;
    }
    this.lastPlaying=this.time.clock.playing;
    return !!this.turn || (!!this.rejoin && !f?.held) || this.zoom!==this.goal ||
      !!(f && (!f.held || this.pose.lens!==this.heldZoom));
  }
}
