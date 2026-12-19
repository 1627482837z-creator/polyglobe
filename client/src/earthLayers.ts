import * as THREE from "three";

// These files are data masks, already aligned to the globe by prepare-earth-layers.cjs.
// One byte per texel keeps each 2K layer within the former 1K RGBA texture budget.
export function emptyMask() {
  return new THREE.DataTexture(new Uint8Array(1), 1, 1, THREE.RedFormat);
}

export function loadMask(url: string, width: number, ready: (texture: THREE.DataTexture) => void, failed?: () => void) {
  const image = new Image();
  image.decoding = "async";
  image.fetchPriority = "auto";
  image.onload = () => {
    const { naturalWidth: w, naturalHeight: h } = image;
    if (w !== width || h !== width / 2) return failed?.();
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return failed?.();
    let rgba: Uint8ClampedArray;
    try {
      ctx.drawImage(image, 0, 0);
      rgba = ctx.getImageData(0, 0, w, h).data;
    } catch {
      return failed?.(); // Retain the transparent layer if this browser cannot read the mask.
    } finally {
      canvas.width = canvas.height = 0;
    }
    const pixels = new Uint8Array(w * h);
    for (let i = 0; i < pixels.length; i++) pixels[i] = rgba[4 * i];
    const mask = new THREE.DataTexture(pixels, w, h, THREE.RedFormat);
    mask.wrapS = THREE.RepeatWrapping;
    mask.magFilter = THREE.LinearFilter;
    mask.minFilter = THREE.LinearMipmapLinearFilter;
    mask.generateMipmaps = true;
    mask.needsUpdate = true;
    ready(mask);
  };
  image.onerror = () => failed?.();
  image.src = url;
  return () => { image.onload = image.onerror = null; };
}

// Both shells and the surface evaluate incidence in the same Earth-local coordinates.
export const solarShading = `
  float daylightAt(float mu, float enabled) {
    return mix(1.0, smoothstep(-.13, .105, mu), enabled);
  }
  float duskAt(float mu, float enabled) {
    return enabled * (1.0 - smoothstep(.0, .135, abs(mu + .022)));
  }
`;
