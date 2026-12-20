import * as T from "three";
import { AstronomyClock, earthKm, Ephemeris } from "./astronomy";
import { dayMs, lunarKm, type LunarFrame } from "./lunarFrame";
import { LunarTime, span } from "./lunarTime";
import type { MoonSource } from "./moon";

export type LunarView = "near" | "far" | "orbit" | "earth";
export type LunarReadout = {
  utc: number; offset: number; live: boolean; playing: boolean; speed: number;
  view: LunarView; free: boolean; realScale: boolean; source: MoonSource;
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
  const fill = Math.max(.12, Math.min(.72, .83*w/h, (h-top-bottom)/h));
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
  readonly view = new T.Quaternion();
  readonly sun = new T.Vector3();
  readonly moon = new T.Vector3();
  readonly trail = orbitTrail();
  readonly eye = new T.Vector3();
  private readonly right = new T.Vector3();
  private readonly up = new T.Vector3();
  private readonly axis = new T.Vector3();
  private readonly rotation = new T.Quaternion();
  private readonly basis = new T.Matrix4();
  private readonly angles = new T.Euler();
  private readonly saved = new T.Euler();
  private width = 1;
  private height = 1;
  private framing = lunarFraming(1,1);
  private resized = true;
  private yaw = 0;
  private pitch = 0;
  private zoom = 1;
  private goal = 1;
  private turn?: {start: number; from: number; to: number; pitch: number};
  private lastMessage = -Infinity;
  private changed = true;
  private previousSource?: MoonSource;
  active = false;
  mode: LunarView = "near";
  free = false;
  realScale = false;
  moonDistance = 18;
  magnification = 1;
  report?: (snapshot: LunarReadout) => void;
  get close() { return this.mode === "near" || this.mode === "far"; }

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
  setActive(active: boolean, group: T.Group, camera: T.PerspectiveCamera, wall: number) {
    if (this.active === active) return;
    this.active = active;
    this.time.reset(wall);
    this.turn = undefined;
    if (active) {
      this.saved.copy(group.rotation);
      this.resized = true;
      this.mode = "near";
      this.free = this.realScale = false;
      this.yaw = this.pitch = 0;
      this.zoom = this.goal = 1;
      this.changed = true;
    } else {
      group.position.set(0,0,0);
      group.scale.setScalar(1);
      group.rotation.copy(this.saved);
      group.visible = true;
      this.trail.line.visible = false;
      camera.zoom = 1;
      camera.clearViewOffset();
    }
  }
  select(mode: LunarView, now: number) {
    const target = mode === "far" ? Math.PI : 0;
    this.turn = undefined;
    if (this.close && (mode === "near" || mode === "far")) {
      const delta = Math.atan2(Math.sin(target-this.yaw),Math.cos(target-this.yaw));
      this.turn = {start:now, from:this.yaw, to:this.yaw+delta, pitch:this.pitch};
    } else {
      this.pitch = 0;
      this.yaw = target;
      this.zoom = 1;
    }
    this.goal = 1;
    this.free = false;
    this.mode = mode;
    this.invalidate();
  }
  interrupt() {
    if (!this.turn) return;
    this.turn = undefined;
    this.free = true;
    this.invalidate();
  }
  drag(dx: number, dy: number, size: number) {
    this.turn = undefined;
    const k = 3.5 / (Math.max(180,size)*this.zoom);
    this.yaw += dx*k;
    this.pitch = clamp(this.pitch+dy*k,-1.52,1.52);
    this.free = true;
    this.invalidate();
  }
  zoomBy(factor: number) {
    this.goal = clamp(this.goal*factor,.6,this.mode === "orbit" ? 1.65 : 3.5);
    this.invalidate();
  }
  update(now: number, dt: number, reduced: boolean, utc: number,
    frame: Ephemeris, lunar: LunarFrame, camera: T.PerspectiveCamera, group: T.Group,
    radius: number, source: MoonSource) {
    if (this.turn) {
      const a = this.turn;
      const f = reduced ? 1 : T.MathUtils.smootherstep(now-a.start,0,1050);
      this.yaw = T.MathUtils.lerp(a.from,a.to,f);
      this.pitch = a.pitch*(1-f);
      if (f === 1) {
        this.turn = undefined;
        this.changed = true;
      }
    }
    this.zoom = reduced ? this.goal : T.MathUtils.lerp(this.zoom,this.goal,1-Math.exp(-12*dt));
    if (Math.abs(this.zoom-this.goal)<.0002) this.zoom=this.goal;
    const overview = this.mode === "orbit";
    this.trail.line.visible = overview;
    const {fill,offset} = this.framing;
    const tangent = Math.tan(camera.fov*Math.PI/360);
    this.rotation.setFromEuler(this.angles.set(this.pitch,this.yaw,0));
    let lens: number;
    if (overview) {
      // A fixed, inclined inertial view. Earth spins inside it, the path does not.
      this.view.setFromAxisAngle(east,1.31).premultiply(this.rotation);
      const z = 1_900_000, k = 18/z;
      this.eye.set(0,0,z);
      this.magnification = this.realScale ? 1 : 12;
      this.moon.copy(frame.moon).applyQuaternion(this.view).sub(this.eye);
      this.moonDistance = k*this.moon.length();
      group.position.set(0,0,camera.position.z-18);
      group.scale.setScalar(this.magnification*earthKm*k/radius);
      lens = fill*tangent*z/430000;
      const track = this.trail.line;
      this.trail.set(utc,frame);
      track.position.copy(group.position);
      track.scale.setScalar(k);
      track.quaternion.copy(this.view);
    } else {
      const close = this.close;
      this.axis.copy(frame.moon).normalize().multiplyScalar(close ? -1 : 1);
      this.right.crossVectors(north,this.axis).normalize();
      this.up.crossVectors(this.axis,this.right);
      this.view.setFromRotationMatrix(this.basis.makeBasis(this.right,this.up,this.axis))
        .invert().premultiply(this.rotation);
      this.magnification = 1;
      const r = close ? lunarKm : earthKm;
      // A long lens avoids stretching the limb near the craters. Keep a
      // comfortable angular margin over Earth's diameter on the far side.
      const distance = close ? 60*lunarKm : frame.moon.length();
      lens = fill*tangent*Math.sqrt((distance/r)**2-1);
      this.moon.copy(frame.moon).applyQuaternion(this.view);
      if (close) {
        this.eye.copy(this.moon);
        this.eye.z += distance;
        this.moon.set(0,0,-distance);
        this.moonDistance = 18;
      } else {
        // Telephoto view along the actual Moon→Earth line. The Moon itself
        // is the observer, so it cannot also be rendered in front of the lens.
        this.eye.set(0,0,distance);
      }
      const k = (close ? 43 : 18)/this.eye.length();
      group.position.copy(this.eye).multiplyScalar(-k);
      group.position.z += camera.position.z;
      group.scale.setScalar(earthKm*k/radius);
    }
    lens *= this.zoom;
    if (this.resized) {
      camera.zoom = lens;
      camera.setViewOffset(this.width,this.height,0,offset,this.width,this.height);
      this.resized = false;
    } else if (Math.abs(camera.zoom-lens)>1e-8) {
      camera.zoom = lens;
      camera.updateProjectionMatrix();
    }
    group.visible = overview || !this.close || this.eye.z > 0;
    group.quaternion.multiplyQuaternions(this.view,this.rotation.setFromAxisAngle(north,frame.angle));
    this.sun.copy(frame.sun).applyQuaternion(this.view).sub(this.eye);
    if (this.report && (this.changed || this.previousSource !== source ||
      now-this.lastMessage >= (this.time.clock.playing || this.turn ? 100 : 400) ||
      (!this.time.clock.playing && !this.time.clock.live && this.lastPlaying))) {
      const v = this.axis.copy(this.moon).normalize().negate();
      const light = this.up.copy(frame.moonToSun).applyQuaternion(this.view);
      this.report({
        utc, offset:(utc-this.time.start)/dayMs, live:this.time.clock.live,
        playing:this.time.clock.playing, speed:this.time.speed, view:this.mode,
        free:this.free, realScale:this.realScale, source, illumination:lunar.illumination,
        elongation:lunar.elongation, distance:frame.moon.length(),
        visibleFraction:(1+v.dot(light))*.5,
        longitude:Math.atan2(lunar.earth.x,lunar.earth.z)*180/Math.PI,
        latitude:Math.asin(lunar.earth.y)*180/Math.PI,
      });
      this.previousSource = source;
      this.lastMessage = now;
      this.changed = false;
    }
    this.lastPlaying = this.time.clock.playing;
    return !!this.turn || this.zoom!==this.goal;
  }
  private lastPlaying = false;
}
