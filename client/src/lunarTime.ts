import { AstronomyClock, Ephemeris } from "./astronomy";
import { dayMs, LunarFrame } from "./lunarFrame";

export const span = 31;
export const speeds = [6, 24, 72] as const; // simulated hours per real second
export const phaseStops = ["新月", "上弦", "满月", "下弦"] as const;

// Find the next crossing of each longitude difference on this timeline.
// Independent scratch ephemeris keeps a seek from disturbing the rendered sky.
export function nextPhases(start: number) {
  const frame = new Ephemeris(), moon = new LunarFrame();
  const angle = (t: number) => moon.update(t,frame.update(t)).elongation;
  const origin = angle(start);
  return phaseStops.map((_,i) => {
    const target = i*90;
    const days = ((target-origin+360)%360)/360*29.53059;
    // Use signed residuals near the predicted node to avoid the 360° seam.
    let lo = start+(days-3)*dayMs, hi = start+(days+3)*dayMs;
    for (let n=0; n<22; n++) {
      const t = .5*(lo+hi);
      if ((angle(t)-target+540)%360 < 180) lo = t;
      else hi = t;
    }
    return Math.max(start,Math.round((lo+hi)/2));
  });
}

export class LunarTime {
  start = 0;
  speed: number = 24;
  private stops?: number[];
  constructor(readonly clock: AstronomyClock) {}

  reset(wall: number) {
    this.clock.resumeLive();
    this.start = wall;
    this.stops = undefined;
  }
  read(wall: number, now: number) {
    if (this.clock.live) return wall;
    const utc = this.clock.read(wall,now);
    const end = this.start + span*dayMs;
    if (utc >= end && this.clock.playing) this.clock.setDemo(end,now,0);
    return Math.min(utc,end);
  }
  seek(days: number, now: number) {
    const offset = Math.max(0,Math.min(span,days));
    this.clock.setDemo(this.start + offset*dayMs,now,0);
  }
  phase(i: number, now: number) {
    this.stops ??= nextPhases(this.start);
    this.clock.setDemo(this.stops[i],now,0);
  }
  toggle(wall: number, now: number) {
    const playing = this.clock.playing;
    if (this.clock.live) this.reset(wall);
    const utc = this.read(wall,now);
    const rewind = !playing && utc >= this.start+span*dayMs;
    this.clock.setDemo(rewind ? this.start : utc,now,playing ? 0 : this.speed*3600);
  }
  rate(hours: number, wall: number, now: number) {
    const utc = this.read(wall,now);
    this.speed = hours;
    if (this.clock.playing) this.clock.setDemo(utc,now,hours*3600);
  }
}
