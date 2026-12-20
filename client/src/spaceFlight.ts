import { Matrix4, MathUtils, Quaternion, Vector3 } from "three";
import { earthKm, type Ephemeris } from "./astronomy";
import { lunarKm } from "./lunarFrame";
import { fitDistance } from "./labelVisibility";

export const solarKm = 695700;
export type Destination = "home" | "near" | "far" | "orbit" | "earth" | "sun";
export type Body = "earth" | "moon" | "sun";
export function bodyOf(mode: Destination): Body {
  return mode === "sun" ? "sun" : mode === "near" || mode === "far" ? "moon" : "earth";
}
export const origin = new Vector3();
const north = new Vector3(0,1,0);
const east = new Vector3(1,0,0);
const normal = new Vector3(0,0,1);
const radii = {earth:earthKm, moon:lunarKm, sun:solarKm};
const bodies: Body[] = ["earth","moon","sun"];
export const centerOf = (body: Body, frame: Ephemeris) => body === "earth" ? origin : frame[body];
const {lerp, smootherstep, clamp} = MathUtils;

// Positions stay in geocentric km until the final, camera-relative projection.
// view transforms inertial vectors to the renderer's fixed, forward -Z frame.
export class ObserverPose {
  readonly eye = new Vector3();
  readonly view = new Quaternion();
  lens = 1;
  shift = 0; // fraction of the viewport height, positive upward
  earthScale = 1;
  moonScale = 1;
  sunScale = 1;
  trail = 0;

  copy(from: ObserverPose) {
    this.eye.copy(from.eye);
    this.view.copy(from.view);
    this.lens=from.lens;
    this.shift=from.shift;
    this.earthScale=from.earthScale;
    this.moonScale=from.moonScale;
    this.sunScale=from.sunScale;
    this.trail=from.trail;
    return this;
  }
  orbit(center: Vector3, distance: number, inverse: Quaternion) {
    this.eye.set(0,0,distance).applyQuaternion(inverse.copy(this.view).invert()).add(center);
  }
}

// Make the target's angular diameter fit the safe portion of the viewport.
export function framingDistance(radius: number, fill: number, lens: number, tangent: number) {
  return radius * Math.hypot(1,lens/(fill*tangent));
}

// The deep-space toolbar needs a clear strip above the default Earth.
// Use an optical multiplier only; the user's news zoom is never overwritten.
export function homeLens(w:number,h:number,fov:number) {
  const fit=fitDistance(w/h);
  const fraction=Math.max(.18, Math.min(.95*w/h,1-144/h));
  return Math.min(1,fraction*Math.tan(fov*Math.PI/360)*Math.sqrt((fit/2)**2-1));
}

// The same small finite frustum covers metres of relief and interplanetary
// distances. Preserve angle and physical depth order, even when the Sun is near.
export function renderRange(range: number) {
  return range <= 28 ? range : 28+4.5*Math.log1p((range-28)/4.5);
}

// The clearance sphere includes the atmosphere, terrain and a steering margin.
// The line-of-sight waypoint handles actual transits, not only sampled points.
function launch(from: ObserverPose, target: Body, frame: Ephemeris) {
  const goal=centerOf(target,frame), via=from.eye.clone();
  const ray=new Vector3(), lateral=new Vector3(), toBody=new Vector3();
  const right=east.clone().applyQuaternion(from.view.clone().invert());
  for(let pass=0;pass<3;pass++) {
    for(const key of bodies) {
      if (key===target) continue;
      const center=centerOf(key,frame), clearance=radii[key]*1.8;
      ray.subVectors(goal,via);
      const length=ray.length();
      ray.normalize();
      const ahead=toBody.subVectors(center,via).dot(ray);
      if(ahead<=0 || ahead>=length) continue;
      lateral.copy(ray).multiplyScalar(ahead).sub(toBody);
      const span=lateral.length();
      if(span>=clearance) continue;
      if(span<.001) {
        lateral.copy(right).projectOnPlane(ray);
        if(lateral.lengthSq()<1e-8) lateral.copy(north).projectOnPlane(ray);
        if(lateral.lengthSq()<1e-8) lateral.copy(normal).projectOnPlane(ray);
      }
      // Moving the observer by x only moves the ray by x*(1-ahead/length)
      // at the obstacle. Keep the same side of the silhouette on every pass.
      const lift=(clearance-span)/Math.max(1e-6,1-ahead/length);
      via.addScaledVector(lateral.normalize(),Math.min(length*.14,lift));
    }
  }
  return via;
}

function face(eye: Vector3, target: Vector3) {
  const back=eye.clone().sub(target).normalize();
  const side=new Vector3().crossVectors(north,back);
  if(side.lengthSq()<1e-10) side.crossVectors(east,back);
  side.normalize();
  const up=new Vector3().crossVectors(back,side);
  return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(side,up,back)).invert();
}

const scaleOf=(pose:ObserverPose, body:Body) => body==="earth" ? pose.earthScale :
  body==="moon" ? pose.moonScale : pose.sunScale;

// The telephoto lens pulls back before the turn. On approach the apparent
// radius and focal length are interpolated together, solving for range in
// kilometres. Linear travel across one AU would leave a dot until the end.
export class SpaceFlight {
  private readonly start = new ObserverPose();
  private readonly via: Vector3;
  private readonly aim: Quaternion;
  private readonly inverse = new Quaternion();
  private readonly delta = new Vector3();
  private readonly anchor = new Vector3();
  private readonly outward = new Vector3();
  private readonly bend = new Quaternion();
  private readonly bypass: { peak:number; offset:Vector3 }[] = [];
  private readonly target: Body;
  private readonly pivot: number;
  private readonly pullback: number;
  private readonly wide: number;
  private readonly distance: number;
  readonly duration: number;
  elapsed = 0;
  private last?: number;
  held = false;

  constructor(from: ObserverPose, to: ObserverPose, mode: Destination, frame: Ephemeris) {
    this.start.copy(from);
    this.target=bodyOf(mode);
    const center=centerOf(this.target,frame);
    this.anchor.copy(center);
    this.via=launch(from,this.target,frame);
    this.distance=this.via.distanceTo(center);
    this.aim=face(this.via,center);
    const pan=from.view.angleTo(this.aim)/Math.PI;
    const arc=to.view.angleTo(this.aim)/Math.PI;
    const toRange=to.eye.distanceTo(center);
    const ratio=Math.abs(Math.log(this.distance/toRange));
    const coast=clamp(ratio/5,0,1);
    const hasLift=this.via.distanceTo(from.eye)>.001;
    this.pullback=clamp(Math.log2(from.lens)/4,0,1)*smootherstep(pan,.015,.3);
    this.pivot=clamp(.09+.216*Math.sqrt(pan)+.055*Number(hasLift)+.095*this.pullback,.095,.41);
    this.wide=lerp(from.lens,Math.min(.76,from.lens),smootherstep(pan,.012,.29));
    this.duration=clamp(1570+690*pan+470*arc+880*coast+160*Number(hasLift)+240*this.pullback,1550,3700);
    this.clearPath(to,frame);
  }

  // An orbiting arrival can bend back across the departure body even after
  // clearing its tangent at launch. Test *segments* of the proposed path at
  // planning time, then ease a lateral detour through the closest approach.
  // This also covers a collinear far-side Moon -> Earth look-back transfer.
  private clearPath(to:ObserverPose, frame:Ephemeris) {
    const p=new ObserverPose(), previous=new Vector3(), edge=new Vector3(), point=new Vector3();
    const offset=new Vector3(), tangent=new Vector3(), steps=96;
    for(let pass=0;pass<3;pass++) {
      let peak=0, min=1.25, radius=0;
      previous.copy(this.start.eye);
      for(let i=1;i<=steps;i++) {
        this.path(i/steps,to,frame,p);
        edge.subVectors(p.eye,previous);
        const lengthSq=Math.max(1e-20,edge.lengthSq());
        for(const key of bodies) {
          if(key===this.target) continue;
          point.subVectors(previous,centerOf(key,frame));
          const u=clamp(-point.dot(edge)/lengthSq,0,1);
          point.addScaledVector(edge,u);
          const d=point.length()/radii[key];
          if(d>=min) continue;
          min=d;
          radius=radii[key];
          peak=(i-1+u)/steps;
          offset.copy(point);
          tangent.copy(edge).normalize();
        }
        previous.copy(p.eye);
      }
      if(peak<=0 || peak>=1) break;
      if(min<.015) {
        offset.copy(east).applyQuaternion(this.inverse.copy(this.start.view).invert()).projectOnPlane(tangent);
        if(offset.lengthSq()<1e-8) offset.copy(north).projectOnPlane(tangent);
        if(offset.lengthSq()<1e-8) offset.copy(normal).projectOnPlane(tangent);
      }
      this.bypass.push({peak,offset:offset.clone().setLength(radius*(2.25-min))});
    }
  }

  get progress() { return Math.min(1,this.elapsed/this.duration); }
  pauseClock() { this.last=undefined; }
  advance(now: number, reduced: boolean) {
    if(this.held) return;
    if(reduced) this.elapsed=this.duration;
    else if(this.last!==undefined) this.elapsed+=clamp(now-this.last,0,80);
    this.last=now;
  }

  private path(t: number, to: ObserverPose, frame: Ephemeris, out: ObserverPose) {
    if(t<=0) return out.copy(this.start);
    if(t>=1) return out.copy(to);
    const a=this.start, target=centerOf(this.target,frame);
    const pan=smootherstep(t,this.pivot*this.pullback*.31,this.pivot);
    const approach=smootherstep(t,this.pivot,1);
    out.shift=lerp(a.shift,to.shift,smootherstep(t,.04,.85));
    out.earthScale=lerp(a.earthScale,to.earthScale,approach);
    out.moonScale=lerp(a.moonScale,to.moonScale,approach);
    out.sunScale=lerp(a.sunScale,to.sunScale,approach);
    out.trail=a.trail*(1-smootherstep(t,0,.17))+to.trail*smootherstep(t,.74,1);
    // Keep the departure and final camera still to first and second order.
    // The lens widens before the pan and settles at the target's own distance.
    if(t<this.pivot) {
      const relax=smootherstep(t,0,this.pivot*(.92-.19*this.pullback));
      out.lens=Math.exp(lerp(Math.log(a.lens),Math.log(this.wide),relax));
      out.view.copy(a.view).slerp(this.aim,pan);
      out.eye.lerpVectors(a.eye,this.via,pan);
      out.eye.addScaledVector(this.delta.subVectors(target,this.anchor),pan);
    } else {
      const align=smootherstep(t,this.pivot+.018,.96);
      out.view.copy(this.aim).slerp(to.view,align);
      const end=to.eye.distanceTo(target);
      const r=radii[this.target];
      const startScale=scaleOf(a,this.target), endScale=scaleOf(to,this.target);
      const display=scaleOf(out,this.target);
      const q0=startScale*this.wide, q1=endScale*to.lens;
      const focal=lerp(q0,q1,approach);
      const apparent=lerp(q0/Math.sqrt(Math.max(1,this.distance**2-(r*startScale)**2)),
        q1/Math.sqrt(Math.max(1,end**2-(r*endScale)**2)),approach);
      const range=Math.hypot(focal/apparent,display*r);
      out.lens=focal/display;
      out.orbit(target,range,this.inverse);
    }
    if(this.bypass.length) {
      this.outward.subVectors(out.eye,target).normalize();
      for(const {peak,offset} of this.bypass) {
        const w=t<peak?smootherstep(t,Math.max(0,peak-.32),peak):
          1-smootherstep(t,peak,Math.min(1,peak+.32));
        out.eye.addScaledVector(offset,w);
      }
      // Keep the same target on the optical axis throughout the detour.
      this.delta.subVectors(out.eye,target).normalize();
      out.view.multiply(this.bend.setFromUnitVectors(this.delta,this.outward));
    }
    return out;
  }
  sample(t:number, to:ObserverPose, frame:Ephemeris, out:ObserverPose) {
    this.path(t,to,frame,out);
    // While circling an off-axis target, do not cross an intervening globe.
    // Scale only presentation radii that would encompass the camera.
    for (const key of bodies) {
      const center=centerOf(key,frame), r=radii[key];
      this.delta.subVectors(out.eye,center);
      const d=this.delta.length()/r;
      if(d<1.22) {
        if(d<1e-8) this.delta.subVectors(this.start.eye,center);
        const inset=clamp((d-1.10)/.12,0,1);
        out.eye.copy(center).addScaledVector(this.delta.normalize(),r*(1.16+.06*inset*inset));
      }
    }
    out.earthScale=Math.min(out.earthScale,out.eye.length()/(earthKm*1.12));
    out.moonScale=Math.min(out.moonScale,out.eye.distanceTo(frame.moon)/(lunarKm*1.12));
    out.sunScale=Math.min(out.sunScale,out.eye.distanceTo(frame.sun)/(solarKm*1.12));
    return out;
  }
}
