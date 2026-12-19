/** One clock for the 3D scene and the HTML surround. Fractions never overshoot. */
export const INTRO_MS = 3000;
export function arrival(ms: number) {
  const t = Math.max(0, Math.min(1, ms / INTRO_MS));
  const ramp = (start:number,end:number) => {
    const x = Math.min(1,Math.max(0,(t-start)/(end-start)));
    return x*x*x*(x*(6*x-15)+10);
  };
  return {
    scale: .005 + .995*ramp(.045,.38), distance: 1 + .1*(1-ramp(.08,.87)),
    point: 1-ramp(.065,.21), stars:ramp(.01,.51), moon:ramp(.25,.69), aurora:ramp(.44,.78), surface:ramp(.065,.465),
    sun:ramp(.17,.56), air:ramp(.17,.63), clouds:ramp(.26,.67), lights:ramp(.36,.71),
    center:1-ramp(.27,.82), markers:ramp(.70,.85), labels:ramp(.76,.92),
    nav:ramp(.78,.95), left:ramp(.79,.98), right:ramp(.83,1),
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
  const close = ramp(.09,.36) * (1-ramp(.40,.86));
  return {
    close, zoom: 1 + 2.25 * close,
    rise: ramp(.22,.61),
    cinematicSun: 1 - ramp(.68,.94),
  };
}

/** Camera projection uses the canvas-local zoom, not the CSS-scaled image. */
export function projectedEarthRadius(radius: number, distance: number, zoom: number, fieldOfView: number) {
  return radius * zoom / Math.max(.001, Math.sqrt(Math.max(0, distance*distance-radius*radius))
    * Math.tan(fieldOfView*Math.PI/360));
}
