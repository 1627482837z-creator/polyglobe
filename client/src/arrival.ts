/** One clock for the 3D scene and the HTML surround. Fractions never overshoot. */
export const INTRO_MS = 3000;
export function arrival(ms: number) {
  const t = Math.max(0, Math.min(1, ms / INTRO_MS));
  const ramp = (start:number,end:number) => {
    const x = Math.min(1,Math.max(0,(t-start)/(end-start)));
    return x*x*x*(x*(6*x-15)+10);
  };
  return {
    scale: 1, distance: 1 + .1*(1-ramp(.08,.87)),
    point: 1-ramp(.045,.10), stars:ramp(.01,.34), moon:ramp(.78,1), aurora:ramp(.84,1), surface:ramp(.31,.57),
    sun:ramp(.027,.105), air:ramp(.295,.47), clouds:ramp(.38,.72), lights:ramp(.66,.92),
    center:1-ramp(.56,.85), markers:ramp(.80,.91), labels:ramp(.83,.96),
    nav:ramp(.82,.98), left:ramp(.86,1), right:ramp(.88,1),
  };
}
export const settled = arrival(INTRO_MS);

/** Cinematic framing only; normal UTC sunlight and camera resume at the endpoint. */
export function sunriseShot(ms: number) {
  const t = Math.max(0, Math.min(1, ms / INTRO_MS));
  const ramp = (from: number, to: number) => {
    const x = Math.min(1, Math.max(0, (t - from) / (to - from)));
    return x*x*x*(x*(6*x-15)+10);
  };
  const close = ramp(.20,.33) * (1-ramp(.55,.87));
  return {
    close, zoom: 1 + 2.25 * close,
    rise: ramp(.36,.61),
    focusSun: 1 - ramp(.20,.303),
    sunSize: (.043 + 1.407 * ramp(.025,.165)) * (1 - .56 * ramp(.21,.38)) + .362 * ramp(.61,.96),
    warmth: ramp(.30,.38) * (1-ramp(.58,.83)),
    cinematicSun: 1 - ramp(.76,1),
    introDiscGain: 1 - ramp(.83,.99),
  };
}

/** Camera projection uses the canvas-local zoom, not the CSS-scaled image. */
export function projectedEarthRadius(radius: number, distance: number, zoom: number, fieldOfView: number) {
  return radius * zoom / Math.max(.001, Math.sqrt(Math.max(0, distance*distance-radius*radius))
    * Math.tan(fieldOfView*Math.PI/360));
}

// A slow frame cannot leap over a shot. On regular frame pacing this does
// not stretch the 3 s timeline; on stalls it presents the missed beat first.
const INTRO_BEATS = [{start: 500, end: 880}, {start: 1420, end: 1770}] as const;
export function preserveArrivalBeat(previousMs: number, nextMs: number) {
  const missed = INTRO_BEATS.find(beat => previousMs < beat.start && nextMs > beat.end);
  return missed?.start ?? nextMs;
}

/** Use the same visible solar disc from the seed point to the sunrise.
 * Its center stays just above the true silhouette; only its lower edge
 * can be occluded during the reveal, instead of the whole sun dropping out. */
export function openingSunPosition(shot: ReturnType<typeof sunriseShot>, disk: number,
  aspect: number, shiftX: number, shiftY: number, skyX: number, skyY: number) {
  const x = shiftX + disk * .24 / aspect;
  const limb = shiftY + disk * Math.sqrt(1 - .24**2);
  const y = limb + (.008 + .12 * shot.rise) * Math.min(1,aspect);
  const tracking = 1 - shot.focusSun;
  return { x: skyX + x * tracking, y: skyY + y * tracking };
}
