import * as THREE from "three";
import { coronaShader, photosphere } from "./photosphere";
import { solarKm } from "./spaceFlight";

export type SolarSource = "model" | "hmi" | "unavailable";
type Options = { compact: boolean; url: string; wake: () => void; source: (state: SolarSource) => void };

export function solarDisc(options?: Options) {
  const center = new THREE.Vector2();
  const size = new THREE.Vector2();
  const gain = { value: 0 };
  const cinematic = {value: 1}, phase = {value: 0};
  const { body, texture, observed } = photosphere(!!options?.compact, gain);
  const earthward = new THREE.Vector3(), right = new THREE.Vector3(), up = new THREE.Vector3();
  const basis = new THREE.Matrix4(), normal = new THREE.Vector3(0,0,1);
  let image: HTMLImageElement | undefined;
  let ready = false, disposed = false;
  const load = () => {
    if (!options || image || disposed) return;
    image = new Image();
    image.decoding = "async";
    image.onerror = () => { if (!disposed) options.source("unavailable"); };
    image.onload = () => {
      if (disposed || !image) return;
      texture.image = image;
      texture.needsUpdate = true;
      ready = true;
      options.source("hmi");
      options.wake();
    };
    image.src = options.url;
  };
  const material = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, depthTest: true,
    uniforms: { center: { value: center }, size: { value: size }, gain, cinematic, phase },
    vertexShader: `
      uniform vec2 center, size;
      uniform float cinematic;
      varying vec2 p;
      void main() {
        p = position.xy * 4.6;
        gl_Position = cinematic > .5 ? vec4(center + p * size, .9996, 1.)
          : projectionMatrix * modelViewMatrix * vec4(p,0.,1.);
      }`,
    fragmentShader: `
      uniform float gain, cinematic, phase;
      varying vec2 p;
      ${coronaShader}
      void main() {
        float r = length(p);
        float aa = max(.002, fwidth(r) * .65);
        if (r >= 4.6) discard;
        if(cinematic < .5){
          vec4 light=coronaAt(p,r,aa,phase);
          gl_FragColor=vec4(light.rgb,light.a*gain);
          return;
        }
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
  return { mesh, body, texture, load, dispose(){
    disposed = true;
    if (image) image.onload = image.onerror = null;
    texture.dispose(); // materials and geometry belong to the scene traversal
  }, update(eyeToSun: THREE.Vector3, camera: THREE.PerspectiveCamera,
    enabled: boolean, reveal: number, dt: number, reduced: boolean, shift: THREE.Vector2,
    shot?: { center: THREE.Vector2; gain: number; radiusScale?: number },
    observer?: {view: THREE.Quaternion; eyeKm: number; earthRadius: number; time: number;
      scale?: number; range?: number; offset?: THREE.Vector3}) {
    // Fade the opening disc in its own shot. The real Sun may be on the
    // opposite side, so moving one bright sprite between them clips Earth.
    if (wasCinematic && !shot) visibility = 0;
    wasCinematic = !!shot;
    cinematic.value = +!!shot;
    body.visible = false;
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
    center.set(projection[0]*eyeToSun.x/depth-projection[8],
      projection[5]*eyeToSun.y/depth-projection[9]).add(shift);
    const radiusKm = (observer?.scale ?? 5) * solarKm;
    const radius = radiusKm / depth;
    size.set(radius * projection[0], radius * projection[5]);
    mesh.visible = Math.abs(center.x) <= 1 + 4.6*size.x && Math.abs(center.y) <= 1 + 4.6*size.y;
    const distance = eyeToSun.length();
    // During a transfer Earth is no longer on the optical axis. Compare
    // both angular radii in km (legacy Earth views use scene units).
    const offset=observer?.offset;
    const earthDistance=offset?.length() ?? camera.position.z;
    if (observer && observer.earthRadius > 0 && earthDistance > observer.earthRadius &&
        (!offset || earthDistance < distance)) {
      const separation = offset ? Math.acos(THREE.MathUtils.clamp(-offset.dot(eyeToSun)/(earthDistance*distance),-1,1))
        : Math.atan2(Math.hypot(eyeToSun.x,eyeToSun.y),depth);
      const horizon = Math.asin(observer.earthRadius / earthDistance);
      // Suppress the whole corona when the entire photosphere is eclipsed.
      const clearance = separation + Math.asin(radiusKm / distance) - horizon;
      mesh.visible &&= clearance > 0;
      gain.value = visibility * THREE.MathUtils.smoothstep(clearance,0,.004);
    } else gain.value = visibility;
    if (!mesh.visible) { gain.value=0; return delta!==0; }
    load();
    const blending = ready && observed.value < 1;
    if (blending) observed.value = reduced ? 1 : Math.min(1,observed.value+dt*2.5);
    // Preserve angle while the observer moves between the three bodies.
    const k = (observer?.range ?? 66) / distance;
    body.position.copy(eyeToSun).multiplyScalar(k);
    body.position.z += camera.position.z;
    body.position.x += shift.x*depth*k/projection[0];
    body.position.y += shift.y*depth*k/projection[5];
    body.scale.setScalar(radiusKm*k);
    body.visible = true;
    earthward.copy(eyeToSun);
    if (observer?.offset) earthward.add(observer.offset);
    else earthward.z += observer?.eyeKm ?? 0;
    earthward.normalize().negate();
    up.set(0,1,0);
    if (observer) up.applyQuaternion(observer.view);
    right.crossVectors(up,earthward).normalize();
    up.crossVectors(earthward,right);
    body.quaternion.setFromRotationMatrix(basis.makeBasis(right,up,earthward));
    mesh.position.copy(body.position);
    // The HMI hemisphere is Earth-facing. The corona is a silhouette around
    // the apparent limb, including an oblique or far-side solar observer.
    mesh.scale.setScalar(body.scale.x/Math.sqrt(Math.max(.001,1-(radiusKm/distance)**2)));
    mesh.quaternion.setFromUnitVectors(normal,earthward.copy(eyeToSun).normalize().negate());
    if (!reduced && observer) phase.value = observer.time * .00032;
    return delta!==0 || blending;
  }};
}
