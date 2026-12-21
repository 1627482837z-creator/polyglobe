import * as THREE from "three";
import bright from "./catalogue/bright";

const arcsec = Math.PI / (180 * 3600);
const north = new THREE.Vector3(0,1,0), east = new THREE.Vector3(1,0,0);
const turn = new THREE.Quaternion();

// IAU 1976, J2000 to mean equator of date. The engine's polar axis is Y
// and RA=0 is +Z. UTC is sufficient here. No proper motion or aberration.
export function precessStars(utc: number, out: THREE.Quaternion) {
  const t = (utc - 946728000000) / (36525 * 86400000);
  const zeta = t * (2306.2181 + t * (.30188 + .017998*t)) * arcsec;
  const z = t * (2306.2181 + t * (1.09468 + .018203*t)) * arcsec;
  const theta = t * (2004.3109 - t * (.42665 + .041833*t)) * arcsec;
  return out.setFromAxisAngle(north,z).multiply(turn.setFromAxisAngle(east,-theta))
    .multiply(turn.setFromAxisAngle(north,zeta));
}

// HYG 4.2 / David Nash, field definitions and licence in catalogue/README.md.
// Pack six bytes per source. Positions remain in J2000 for the life of the GPU buffer.
function unpack(encoded: string, start: number, xyz: Float32Array, light: Float32Array) {
  const data = atob(encoded);
  const word = (i:number) => data.charCodeAt(i) + 256 * data.charCodeAt(i+1);
  for (let i = 0, j = start; i < data.length; i += 6, j++) {
    const ra = word(i) * (2*Math.PI/65536);
    const dec = word(i+2) * (Math.PI/65535) - Math.PI/2;
    const mag = data.charCodeAt(i+4) / 28 - 1.5;
    const bv = data.charCodeAt(i+5) / 100 - .4;
    const r = Math.cos(dec);
    xyz[3*j] = Math.sin(ra)*r;
    xyz[3*j+1] = Math.sin(dec);
    xyz[3*j+2] = Math.cos(ra)*r;
    // Photometric values guide exposure, not a calibrated display transfer.
    const red = THREE.MathUtils.smoothstep(bv,.36,1.85);
    const blue = 1-THREE.MathUtils.smoothstep(bv,-.28,.58);
    const flux = .077 + 1.12/(1 + Math.pow(10,(mag-3.35)*.34));
    light[4*j] = flux*(1-.29*blue);
    light[4*j+1] = flux*(.98-.22*red-.1*blue);
    light[4*j+2] = flux*(1-.45*red);
    light[4*j+3] = mag;
  }
  return start + data.length / 6;
}

export function starField(compact:boolean) {
  const capacity = compact ? 12495 : 25791;
  const xyz = new Float32Array(capacity*3), light = new Float32Array(capacity*4);
  const base = unpack(bright,0,xyz,light);
  const geometry = new THREE.BufferGeometry();
  const position = new THREE.BufferAttribute(xyz,3), radiance = new THREE.BufferAttribute(light,4);
  geometry.setAttribute("position",position);
  geometry.setAttribute("radiance",radiance);
  geometry.setDrawRange(0,base);
  const uniforms = {
    gain:{value:0}, dpr:{value:1}, density:{value:1}, shift:{value:new THREE.Vector2()},
    aperture:{value:1}, extension:{value:0},
  };
  const material = new THREE.ShaderMaterial({
    uniforms,transparent:true,premultipliedAlpha:true,depthWrite:false,blending:THREE.AdditiveBlending,
    vertexShader:`
      attribute vec4 radiance;
      varying vec3 flux;
      uniform float gain,dpr,density,aperture,extension;
      uniform vec2 shift;
      void main(){
        vec3 ray=mat3(modelViewMatrix)*position;
        gl_Position=projectionMatrix*vec4(ray.xy*aperture,ray.z,1.);
        gl_Position.xy+=shift*gl_Position.w;
        gl_Position.z=.999999*gl_Position.w;
        float mag=radiance.w;
        float size=1.88+2.8*(1.-smoothstep(-1.5,7.6,mag));
        gl_PointSize=max(1.,size*dpr);
        float cutoff=mix(4.65,8.2,density);
        float dim=1.-smoothstep(cutoff-.65,cutoff,mag);
        flux=radiance.rgb*gain*dim*(gl_VertexID<${base} ? 1. : extension);
        if(dim==0.) gl_Position.x=2.;
      }`,
    fragmentShader:`
      varying vec3 flux;
      void main(){
        vec2 uv=gl_PointCoord*2.-1.;
        float r=dot(uv,uv);
        float psf=(exp(-5.9*r)+.09*exp(-2.1*r))*(1.-smoothstep(.73,1.,r));
        gl_FragColor=vec4(flux*psf,max(max(flux.r,flux.g),flux.b)*psf);
      }`,
  });
  const points = new THREE.Points(geometry,material);
  points.name="Fixed sky";
  points.frustumCulled=false;
  points.renderOrder=-12;
  points.raycast=()=>{};

  let requested = false, disposed = false, count = base;
  async function deepen(wake:()=>void) {
    if (requested || disposed) return;
    requested = true;
    // A missing optional chunk never removes the bright sky or fails the scene.
    const [common,extra] = await Promise.all([
      import("./catalogue/faint").catch(()=>null),
      compact ? null : import("./catalogue/deep").catch(()=>null),
    ]);
    if (disposed || !common) return;
    count = unpack(common.default,base,xyz,light);
    if (extra) count = unpack(extra.default,count,xyz,light);
    position.addUpdateRange(base*3,(count-base)*3);
    radiance.addUpdateRange(base*4,(count-base)*4);
    position.needsUpdate = radiance.needsUpdate = true;
    wake();
  }
  function expose(space: boolean,dt:number,reduced:boolean) {
    const target = space && count>base ? 1 : 0;
    const prev = uniforms.extension.value;
    const value = reduced ? target : THREE.MathUtils.clamp(target,prev-2.5*dt,prev+2.5*dt);
    uniforms.extension.value = value;
    geometry.setDrawRange(0,value>0 ? count : base);
    return prev !== value || value !== target;
  }
  return {points,uniforms,deepen,expose,dispose(){disposed=true;}};
}
