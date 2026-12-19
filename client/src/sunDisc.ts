import * as THREE from "three";

/** A distant disc and a short corona in one depth-tested sky pass. */
export function solarDisc() {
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
        gl_Position = vec4(center + p * size, .9996, 1.);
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
  return { mesh, update(eyeToSun: THREE.Vector3, camera: THREE.PerspectiveCamera,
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
      const aspect = camera.aspect;
      const radius = (aspect < 1 ? .071 : .061) * (shot.radiusScale ?? 1);
      size.set(radius * Math.min(1, 1/aspect), radius * Math.min(1, aspect));
      gain.value = visibility;
      mesh.visible = true;
      return delta !== 0;
    }
    // Perspective projection in the observer frame. Keep off-screen objects
    // off screen, including directions behind the eye. Only radius is enlarged.
    const depth = -eyeToSun.z;
    if (depth <= 0) {
      mesh.visible = false;
      gain.value = 0;
      return delta !== 0;
    }
    const projection = camera.projectionMatrix.elements;
    center.set(projection[0]*eyeToSun.x/depth, projection[5]*eyeToSun.y/depth).add(shift);
    const radius = 5 * 695700 / depth;
    size.set(radius * projection[0], radius * projection[5]);
    mesh.visible = Math.abs(center.x) <= 1 + 4.6*size.x && Math.abs(center.y) <= 1 + 4.6*size.y;
    gain.value = mesh.visible ? visibility : 0;
    return delta !== 0;
  }};
}
