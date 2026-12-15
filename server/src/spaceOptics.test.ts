import { describe, expect, test } from 'bun:test';
import { CLOUD_SHELL_KM, CLOUD_SHELL_RATIO, EARTH_RADIUS_KM, LIMB_FADE_KM, LIMB_FALLOFF_KM, fullGlobeLimb, spaceSurface } from '../../client/src/spaceOptics';

describe('full-globe optics approximation', () => {
  test('displayed cloud separation is in the tropospheric range, not exaggerated to 30+ km', () => {
    expect((CLOUD_SHELL_RATIO - 1) * EARTH_RADIUS_KM).toBeCloseTo(CLOUD_SHELL_KM, 8);
    expect(CLOUD_SHELL_KM).toBeGreaterThan(5);
    expect(CLOUD_SHELL_KM).toBeLessThan(18);
  });
  test('the optical limb decays over a small fraction of Earth radius', () => {
    expect(LIMB_FADE_KM / EARTH_RADIUS_KM).toBeLessThan(.013);
    expect(Math.exp(-30/LIMB_FALLOFF_KM)).toBeLessThan(.03);
    expect(fullGlobeLimb).toContain('dot(p, view)');
    expect(fullGlobeLimb).not.toContain('pow(dot(view,sun),');
  });
  test('the new surface shader reuses the cloud mask and gates reflection on water and sunlight', () => {
    expect(spaceSurface.match(/texture2D\(/g)).toHaveLength(1);
    expect(spaceSurface).toContain('return water * smoothstep');
    expect(spaceSurface).toContain('dot(n,sun)');
  });
});

import { decodeLandMask, isLandCell, LAND_MASK_W, LAND_MASK_H } from '../../client/src/landMask';
import { correctedSpaceWaterMask } from '../../client/src/spaceWaterMask';

test('Pacific seam correction preserves real land and the original news red mask', () => {
  const original = decodeLandMask();
  const fixed = correctedSpaceWaterMask(original);
  const isLand = (bits: Uint8Array, longitude: number, latitude: number) =>
    isLandCell(bits, Math.floor((longitude+180)/360*LAND_MASK_W), Math.floor((90-latitude)/180*LAND_MASK_H));
  expect(isLand(original,-118.4,-16.3)).toBe(true); // old false land stripe
  expect(isLand(fixed,-118.4,-16.3)).toBe(false);
  expect(isLand(fixed,-122.4,37.76)).toBe(true); // California
  expect(isLand(fixed,178.05,-17.76)).toBe(true); // Viti Levu, Fiji
  expect(isLand(fixed,-140,40)).toBe(false);
  expect(isLand(original,-118.4,-16.3)).toBe(true);
});
