/** One monotonic shot clock. Quintic ramps join with zero velocity and acceleration. */
export const INTRO_MS = 3540;
function ramp(t: number, from: number, to: number) {
  const x = Math.max(0, Math.min(1, (t - from) / (to - from)));
  return x*x*x*(x*(6*x-15)+10);
}
const mix = (a:number, b:number, t:number) => a+(b-a)*t;

export function arrival(ms: number) {
  const t = ms / INTRO_MS;
  return {
    scale: 1, distance: 1 + .1*(1-ramp(t,.12,.82)),
    point: 1-ramp(t,.035,.108), stars:ramp(t,.02,.33), moon:ramp(t,.76,.94),
    aurora:ramp(t,.82,1), surface:ramp(t,.19,.52), sun:ramp(t,.012,.091),
    air:ramp(t,.19,.405), clouds:ramp(t,.315,.66), lights:ramp(t,.54,.845),
    center:1-ramp(t,.49,.82), markers:ramp(t,.745,.88), labels:ramp(t,.79,.935),
    nav:ramp(t,.755,.935), left:ramp(t,.805,.975), right:ramp(t,.845,1),
    spin:ramp(t,.81,1),
  };
}
// With the solar layer off there is no light source for the staged sunrise.
// Bring the Earth itself out of the loading point on the same UI timeline.
export function earthArrival(ms: number) {
  const t = ms / INTRO_MS;
  return {
    ...arrival(ms),
    scale: .006 + .994*ramp(t,.025,.795),
    surface: ramp(t,.005,.13),
    air: ramp(t,.018,.22),
    clouds: ramp(t,.12,.48),
    lights: ramp(t,.05,.42),
    sun: 1,
    point: 1-ramp(t,.048,.135),
  };
}

export const settled = arrival(INTRO_MS);

export function sunriseShot(ms: number) {
  const t = ms / INTRO_MS;
  const pullback = ramp(t,.455,.825);
  const close = 1-pullback;
  return {
    close, pullback,
    // Interpolate field magnification in log space. The perceived pullback
    // eases to rest rather than racing through its last few degrees.
    zoom: Math.pow(3.24,close),
    horizon:ramp(t,.19,.438),
    rise:ramp(t,.39,.595),
    focusSun:1-ramp(t,.16,.42),
    sunSize:.043+1.377*ramp(t,.012,.155)-.58*ramp(t,.17,.44)+.16*pullback,
    warmth:ramp(t,.19,.36)*(1-ramp(t,.47,.77)),
    cinematicSun:1-ramp(t,.52,.845),
    introDiscGain:1-ramp(t,.79,.95),
  };
}

/** Camera projection uses the canvas-local zoom, not the CSS-scaled image. */
export function projectedEarthRadius(radius: number, distance: number, zoom: number, fieldOfView: number) {
  return radius * zoom / Math.max(.001, Math.sqrt(Math.max(0, distance*distance-radius*radius))
    * Math.tan(fieldOfView*Math.PI/360));
}

// A slow frame cannot leap over a shot. On regular frame pacing this does
// not stretch the shot duration; on stalls it presents the missed beat first.
const INTRO_BEATS = [{start: 500, end: 880}, {start: 1420, end: 1770}] as const;
export function preserveArrivalBeat(previousMs: number, nextMs: number) {
  const missed = INTRO_BEATS.find(beat => previousMs < beat.start && nextMs > beat.end);
  return missed?.start ?? nextMs;
}

// Positions here are measured on the displayed stage, before undoing CSS cover.
// Both the horizon and the Sun follow one screen-space track. The projected
// sphere equation gives the lens offset; no world-space Earth translation.
export function sunriseFraming(shot: ReturnType<typeof sunriseShot>, disk: number,
  finalDisk: number, aspect: number, cover: number) {
  const short = Math.min(1,aspect);
  const radius = (aspect < 1 ? .071 : .061) * short;
  // A portrait stage has spare sky above the globe; leave room for labels.
  const gap = radius * 1.34 + .15 * short * (1-ramp(aspect,.55,.95));
  // Allow room for the whole disc even on a nearly square desktop stage.
  const endX = Math.min(.86*aspect, Math.max(.375*finalDisk,
    Math.sqrt(Math.max(0,finalDisk**2-(.967-gap-radius)**2))));
  const endLimb = Math.sqrt(Math.max(0, finalDisk**2-endX**2));
  const x = mix(.19*short*(1-shot.focusSun), endX, shot.pullback);
  const y = mix((.103*(1-shot.focusSun)+.084*shot.rise)*short,
    Math.min(.967-radius,endLimb+gap), shot.pullback);
  const limb = mix(mix(-1.25*cover, .072*short, shot.horizon), endLimb, shot.pullback);
  const offset = limb - Math.sqrt(Math.max(0,disk**2-x**2));
  return { x:x/aspect/cover, y:y/cover, shiftY:offset/cover };
}
