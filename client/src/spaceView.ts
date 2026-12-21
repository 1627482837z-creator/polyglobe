import type { GlobeLayers } from "./Globe";
import { fitDistance } from "./labelVisibility";

export type NewsPose = {
  pitch: number; yaw: number; distance: number; aspect: number;
  clustered: boolean; hold: number;
};

// Pause news navigation at the last visible pose. When the viewport changed
// during a trip only refit a previously fitted Earth or respect the new limit.
export function returnDistance(saved: NewsPose, aspect: number, minimum: number) {
  return Math.abs(saved.aspect-aspect) > 1e-6 &&
    Math.abs(saved.distance - fitDistance(saved.aspect)) < .01
    ? fitDistance(aspect) : Math.max(minimum,saved.distance);
}

export type Disk = {x:number; y:number; radius:number};
// Affine registration of two full-page snapshots. Both images of Earth move
// along exactly the same screen-space track, without stretching the globe.
export function registerDisk(a: Disk, b: Disk) {
  const scale = b.radius / a.radius;
  return {scale, x:b.x-a.x*scale, y:b.y-a.y*scale};
}

/**
 * Presentation only: never write transient layer choices to saved preferences.
 * Keep auto-rotation (and Globe's reduced-motion guard) exactly as requested.
 */
export function spaceViewLayers(layers: GlobeLayers, active: boolean): GlobeLayers {
  if (!active) return layers;
  return {
    ...layers,
    daylight: true,
    markers: false,
    labels: false,
    rates: false,
    particles: false,
    arcs: false,
    iss: false,
  };
}
