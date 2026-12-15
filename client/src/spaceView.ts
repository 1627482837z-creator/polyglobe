import type { GlobeLayers } from "./Globe";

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
