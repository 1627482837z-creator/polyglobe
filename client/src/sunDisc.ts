import * as THREE from "three";

// Illustrative sky projection. Preserve the light-facing side, compress long
// distances into the visible sky, and let the globe occult the far-side Sun.
// Never normalize a zero-length projection at solar conjunction.
export function projectSun(direction: THREE.Vector3, aspect: number, center: THREE.Vector2) {
  const x = direction.x;
  const y = direction.y * Math.max(1.12, aspect);
  const depth = .17 + .94 * THREE.MathUtils.smoothstep(-direction.z, .52, 1);
  const divisor = ((x / .878) ** 6 + (y / .863) ** 6 + depth ** 6) ** (1 / 6);
  return center.set(x / divisor, y / divisor);
}

/** A distant disc and a short corona in one depth-tested sky pass. */
export function solarDisc() {
  const direction = new THREE.Vector3();
  const center = new THREE.Vector2();
  const size = new THREE.Vector2();
  const gain = { value: 0 };
  const material = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, depthTest: true,
    uniforms: { center: { value: center }, size: { value: size }, gain },
    vertexShader: `
      uniform vec2 center, size;
      varying vec2 p;
      void main() {
        p = position.xy * 4.6;
        gl_Position = vec4(center + p * size, .998, 1.);
      }`,
    fragmentShader: `
      uniform float gain;
      varying vec2 p;
      void main() {
        float r = length(p);
        float aa = max(.002, fwidth(r) * .65);
        if (r >= 4.6) discard;
        float disc = 1. - smoothstep(1. - aa, 1. + aa, r);
        float mu = sqrt(max(0., 1. - r*r));
        // Warm limb darkening. Smooth, static angular variation in the corona.
        vec3 photosphere = mix(vec3(1., .729, .384), vec3(1., .996, .933), pow(mu, .73));
        float d = max(r - 1., 0.);
        vec2 axis = p / max(r, .01);
        float plume = .91 + .065*sin(axis.x*11. + axis.y*5.)
                         + .025*cos(axis.y*29. - axis.x*13.);
        float halo = (.44*exp(-d*5.6) + .17*exp(-d*1.25)*plume)
                   * (1. - smoothstep(2.6, 4.6, r));
        vec3 corona = mix(vec3(1., .744, .387), vec3(1., .56, .247), smoothstep(0., 2., d));
        float alpha = disc + (1.-disc)*halo;
        vec3 color = (photosphere*disc + corona*(1.-disc)*halo) / max(alpha, .00001);
        gl_FragColor = vec4(color, alpha * gain);
      }`,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  mesh.name = "Solar disc";
  mesh.frustumCulled = false;
  mesh.visible = false;
  mesh.renderOrder = -11; // After the sky and behind the Moon.
  mesh.raycast = () => {};
  let visibility = 0;
  let wasCinematic = false;
  return { mesh, update(sun: THREE.Vector3, rotation: THREE.Quaternion, aspect: number,
    enabled: boolean, reveal: number, dt: number, reduced: boolean, shift: THREE.Vector2,
    shot?: { center: THREE.Vector2; gain: number; radiusScale?: number }) {
    // Fade the opening disc in its own shot. The real Sun may be on the
    // opposite side, so moving one bright sprite between them clips Earth.
    if (wasCinematic && !shot) visibility = 0;
    wasCinematic = !!shot;
    const delta = (enabled ? reveal * (shot?.gain ?? 1) : 0) - visibility;
    visibility += reduced || shot ? delta : THREE.MathUtils.clamp(delta, -dt*2, dt*2);
    if (visibility === 0) {
      mesh.visible = false;
      gain.value = 0;
      return delta !== 0;
    }
    if (shot) {
      center.copy(shot.center);
    } else {
      direction.copy(sun).applyQuaternion(rotation);
      projectSun(direction, aspect, center).add(shift);
    }
    const radius = (aspect < 1 ? .071 : .061) * (shot?.radiusScale ?? 1);
    size.set(radius * Math.min(1, 1/aspect), radius * Math.min(1, aspect));
    // Facing the Sun, the observer would have it behind the camera.
    const utcGain = 1 - THREE.MathUtils.smoothstep(direction.z, .95, .99);
    gain.value = visibility * (shot ? 1 : utcGain);
    mesh.visible = gain.value > 0;
    return delta !== 0;
  }};
}
