// Lock the surface for the lifetime of the renderer. Resize and DPR changes never fetch another map.
export function surfaceSize(mobile:boolean, pixels:number, max:number, ram:number, cores:number, anisotropy:number) {
  if (mobile || max < 4096 || ram < 4 || cores < 4 || pixels < 650) return 2048;
  if (max >= 8192 && ram >= 8 && cores >= 8 && anisotropy >= 8 && pixels >= 1550) return 8192;
  return 4096;
}
