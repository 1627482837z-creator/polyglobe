/** One clock for the 3D scene and the HTML surround. Fractions never overshoot. */
export const INTRO_MS = 3560;
export function arrival(ms: number) {
  const t = Math.max(0, Math.min(1, ms / INTRO_MS));
  const ramp = (start:number,end:number) => {
    const x = Math.min(1,Math.max(0,(t-start)/(end-start)));
    return x*x*x*(x*(6*x-15)+10);
  };
  return {
    scale: .005 + .995*ramp(.02,.86), distance: 1 + .26*(1-ramp(.08,.87)),
    point: 1-ramp(.065,.195), stars:ramp(.01,.51), moon:ramp(.25,.69), aurora:ramp(.44,.78), surface:ramp(.065,.465),
    sun:ramp(.16,.61), air:ramp(.17,.63), clouds:ramp(.26,.67), lights:ramp(.36,.71),
    center:1-ramp(.27,.82), markers:ramp(.68,.84), labels:ramp(.74,.91),
    nav:ramp(.735,.90), left:ramp(.78,.955), right:ramp(.815,1),
  };
}
export const settled = arrival(INTRO_MS);
