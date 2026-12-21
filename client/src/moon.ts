import * as THREE from "three";
import { lunarKm, type LunarFrame } from "./lunarFrame";
import proxy from "./moon-lroc.webp?url";
import colorLarge from "./lroc-2048.webp?url";
import colorSmall from "./lroc-1024.webp?url";
import demLarge from "./lola-1024.webp?url";
import demSmall from "./lola-512.webp?url";

export type MoonSource = "loading" | "mapped" | "no-relief" | "preview" | "model";

export function lunarBody(compact: boolean, wake: () => void, filtering: number) {
  let disposed = false, requested = false, detailed = false;
  const images: HTMLImageElement[] = [];
  const albedo = new THREE.Texture(), relief = new THREE.Texture(), low = new THREE.Texture();
  for (const t of [low, albedo, relief]) {
    t.wrapS = THREE.RepeatWrapping;
    t.anisotropy = Math.min(filtering, compact ? 2 : 4);
  }
  low.colorSpace = albedo.colorSpace = THREE.SRGBColorSpace;
  const uniforms = {
    albedo: {value: albedo}, relief: {value: relief}, preview: {value: low},
    sunlight: {value: new THREE.Vector3()}, earthward: {value: new THREE.Vector3()},
    gain: {value: 0}, blend: {value: 0}, hasLow: {value: 0}, terrain: {value: 0},
    earthshine: {value: 0},
  };
  const material = new THREE.ShaderMaterial({
    uniforms, transparent: true, depthWrite: true,
    vertexShader: `
      uniform sampler2D relief;
      uniform float terrain;
      varying vec2 st;
      varying vec3 radius, east, toEye;
      void main(){
        st = uv + vec2(.25, 0.);
        float h = (texture2D(relief, st).b * 255. - 128.) * (12./127./1737.4);
        float latitudeFade = smoothstep(.0, .018, length(normal.xz));
        vec3 p = position * (1. + terrain * latitudeFade * h);
        vec4 v = modelViewMatrix * vec4(p, 1.);
        toEye = -v.xyz;
        radius = normalize(normalMatrix * normal);
        east = normalMatrix * vec3(normal.z, 0., -normal.x);
        gl_Position = projectionMatrix * v;
      }`,
    fragmentShader: `
      uniform sampler2D preview, albedo, relief;
      uniform vec3 sunlight, earthward;
      uniform float gain, blend, hasLow, terrain, earthshine;
      varying vec2 st;
      varying vec3 radius, east, toEye;
      void main(){
        vec3 r = normalize(radius), eye = normalize(toEye);
        vec3 t = east * inversesqrt(max(1e-12, dot(east, east)));
        vec3 b = cross(r, t);
        vec2 slope = (texture2D(relief, st).rg * 255. - 128.) / 256.;
        vec3 n = normalize(r + (t*slope.x + b*slope.y) * (1.65*terrain));
        float mu = max(0.,dot(n,sunlight)), view = max(.035, dot(n,eye));
        // Diffuse regolith, with a Lommel-Seeliger component. The geometric
        // normal limits illumination of steep slopes across the terminator.
        float direct = smoothstep(-.035,.025,dot(r,sunlight)) *
          (.35 * mu + .98 * mu/(mu+view));
        vec3 base = mix(vec3(.39,.38,.365),texture2D(preview,st).rgb,hasLow);
        vec3 rock = mix(base,texture2D(albedo,st).rgb,blend);
        float fill = earthshine * max(0.,dot(n,earthward));
        vec3 light = vec3(.0015) + vec3(.56,.71,1.)*fill + vec3(1.,.995,.98)*direct;
        gl_FragColor = vec4(rock*light,gain);
        #include <colorspace_fragment>
      }`,
  });
  const sphere = new THREE.SphereGeometry(1,compact ? 40 : 56,compact ? 28 : 36);
  let closeSphere: THREE.SphereGeometry | undefined;
  const mesh = new THREE.Mesh(sphere,material);
  mesh.name = "Lunar phase";
  mesh.visible = false;
  mesh.renderOrder = -10;
  mesh.raycast = () => {};
  let colorDone = false, demDone = false, lowDone = false;
  function read(url: string, tex: THREE.Texture, finish: () => void) {
    const img = new Image();
    images.push(img);
    img.decoding = "async";
    const done = () => {
      if (disposed) return;
      if (img.naturalWidth) {
        tex.image = img;
        tex.needsUpdate = true;
      }
      finish();
      wake();
    };
    img.onload = img.onerror = done;
    img.src = url;
  }
  function load(close = false) {
    if (!requested) {
      requested = true;
      read(proxy, low, () => { lowDone = true; });
    }
    if (!close || detailed) return;
    detailed = true;
    read(compact ? colorSmall : colorLarge, albedo, () => { colorDone = true; });
    read(compact ? demSmall : demLarge, relief, () => { demDone = true; });
  }
  function source(): MoonSource {
    if (!colorDone || !demDone || (!albedo.image && !lowDone)) return "loading";
    if (!albedo.image) return low.image ? "preview" : "model";
    return relief.image ? "mapped" : "no-relief";
  }
  const earth = new THREE.Vector3();
  return {
    mesh, load, source, textures: [low,albedo,relief],
    dispose(){
      disposed = true;
      for (const img of images) img.onload = img.onerror = null;
      for (const tex of [low,albedo,relief]) tex.dispose();
      // The current geometry and material are disposed by the scene owner.
      if (mesh.geometry !== sphere) sphere.dispose();
      if (mesh.geometry !== closeSphere) closeSphere?.dispose();
    },
    update(frame: LunarFrame, view: THREE.Quaternion, ray: THREE.Vector3,
      camera: THREE.PerspectiveCamera, enabled: boolean, reveal: number,
      dt: number, reduced: boolean, close: boolean, scale = 5, distance = 34){
      const u = uniforms;
      const step = reduced ? 1 : dt * 2.8;
      const goal = enabled && (close || lowDone) ? reveal : 0;
      const fade = (target: {value:number}, end: number) => {
        target.value += THREE.MathUtils.clamp(end-target.value,-step,step);
        return target.value !== end;
      };
      const fading = fade(u.gain,goal);
      mesh.visible = u.gain.value > 0 && ray.z < 0;
      if (!mesh.visible) return fading;
      const k = distance / ray.length();
      mesh.position.copy(ray).multiplyScalar(k);
      mesh.position.z += camera.position.z;
      mesh.scale.setScalar(scale*lunarKm*k);
      mesh.quaternion.multiplyQuaternions(view,frame.attitude);
      u.sunlight.value.copy(frame.sun).applyQuaternion(mesh.quaternion);
      earth.copy(frame.earth).applyQuaternion(mesh.quaternion);
      u.earthward.value.copy(earth);
      u.earthshine.value = .024*(1-frame.illumination);
      if (close && !closeSphere) {
        const width = compact ? 160 : 256;
        closeSphere = new THREE.SphereGeometry(1,width,width/2);
      }
      mesh.geometry = close && closeSphere ? closeSphere : sphere;
      const lowFade = fade(u.hasLow,low.image ? 1 : 0);
      const mapped = close && colorDone && demDone;
      const colorFade = fade(u.blend,mapped && albedo.image ? 1 : 0);
      const demFade = fade(u.terrain,mapped && relief.image ? 1 : 0);
      return fading || lowFade || colorFade || demFade;
    },
  };
}
