import * as THREE from "three";
import { EARTH_RADIUS_KM } from "./spaceOptics";

// Approximate dipole frame. Longitude samples wrap in the NOAA grid, including
// the meridian through Greenwich. The two hemispheres are traced independently.
const pole = new THREE.Vector3(-.154,.987,.049).normalize();
const east = new THREE.Vector3(pole.y,-pole.x,0).normalize();
const meridian = new THREE.Vector3().crossVectors(east,pole);
const deg = Math.PI/180;
const fallback = 22*deg;

function bearing(a:number, out:THREE.Vector3) {
  return out.copy(east).multiplyScalar(Math.sin(a)).addScaledVector(meridian,Math.cos(a));
}

// Once per new grid, follow the local band of elevated forecast values along
// each magnetic meridian. Smoothing is circular to avoid a seam at 0 / 360°.
export function traceOval(pixels:Uint8Array, sign:number, count:number) {
  const raw = new Float32Array(count);
  const ray = new THREE.Vector3(), p = new THREE.Vector3();
  for (let i=0;i<count;i++) {
    bearing(i*2*Math.PI/count,ray);
    let weighted=0, weight=0;
    for (let j=9;j<=42;j++) {
      p.copy(ray).multiplyScalar(Math.sin(j*deg)).addScaledVector(pole,sign*Math.cos(j*deg));
      const x=(Math.round(Math.atan2(p.x,p.z)/deg)+360)%360;
      const y=90+Math.round(Math.asin(p.y)/deg);
      const w=pixels[y*360+x]**2;
      weighted+=w*j;
      weight+=w;
    }
    raw[i]=weight ? deg*weighted/weight : fallback;
  }
  const span=Math.max(2,Math.round(count/80));
  return raw.map((_,i)=>{
    let sum=0;
    for(let j=-span;j<=span;j++) sum+=raw[(i+j+count)%count]*(span+1-Math.abs(j));
    return sum/((span+1)**2);
  });
}

export function curtainGeometry(compact:boolean) {
  const slices=compact?192:384;
  const levels=[0,.09,.22,.42,.68,1];
  // Three folded ribbons, plus a soft horizontal emission footprint. The
  // footprint keeps the lights readable when looking straight down a curtain.
  const widths=[-1,0,1,2];
  const geometry=new THREE.BufferGeometry();
  const coords:number[]=[], indices:number[]=[];
  for (let hemisphere=0;hemisphere<2;hemisphere++) for (const lane of widths) {
    const start=coords.length/3;
    for (let i=0;i<=slices;i++) for (let j=0;j<levels.length;j++) {
      coords.push(i*2*Math.PI/slices,levels[j],lane);
      if(i<slices && j<levels.length-1) {
        const a=start+i*levels.length+j, b=a+levels.length;
        indices.push(a,b,a+1,a+1,b,b+1);
      }
    }
  }
  const positions=new THREE.BufferAttribute(new Float32Array(coords.length),3);
  geometry.setIndex(indices);
  geometry.setAttribute("position",positions);
  geometry.setAttribute("curtain",new THREE.Float32BufferAttribute(coords,3));
  const ray=new THREE.Vector3();
  const setGrid=(pixels?:Uint8Array)=>{
    let k=0;
    for(const sign of [-1,1]) {
      const oval=pixels && traceOval(pixels,sign,slices);
      for(let layer=0;layer<widths.length;layer++) for(let i=0;i<=slices;i++){
        const colat=oval?.[i%slices] ?? fallback;
        bearing((i%slices)*2*Math.PI/slices,ray).multiplyScalar(Math.sin(colat))
          .addScaledVector(pole,sign*Math.cos(colat));
        for(let j=0;j<levels.length;j++) positions.setXYZ(k++,ray.x,ray.y,ray.z);
      }
    }
    positions.needsUpdate=true;
  };
  setGrid();
  return { geometry, setGrid, pole };
}

export const curtainVertex = /* glsl */ `
  attribute vec3 curtain;
  uniform vec3 pole;
  uniform float radius, flow;
  varying vec3 foot;
  varying vec3 field;
  void main(){
    float a=curtain.x, h=curtain.y, lane=curtain.z;
    vec3 n=normalize(position);
    float hemisphere=sign(dot(pole,n));
    vec3 magnetic=pole*hemisphere;
    vec3 tangent=normalize(magnetic-n*dot(n,magnetic));
    float phase=a+hemisphere*.73;
    float wave=.024*sin(4.*phase+.21*flow)+.014*sin(9.*phase-.33*flow)
              +.007*sin(19.*phase+.48*flow+1.8*sin(5.*phase));
    float fold=.005*sin(32.*phase+.31*flow+2.1*sin(9.*phase-.36*flow));
    float offset=lane*(.031+.016*sin(7.*phase+.28*flow))
                +.011*sin(14.*phase+lane*2.4-.19*flow);
    float peak=286.+55.*sin(6.*phase-.28*flow+lane)+28.*sin(17.*phase+.3*flow);
    float height=94.+h*peak;
    // The upper edge leans equatorward along the tilted field lines.
    float slope=-h*(.022+.008*sin(8.*phase+flow*.26));
    if(lane>1.5){
      offset=(h-.5)*.175;
      height=114.;
      slope=0.;
    }
    foot=normalize(n+tangent*(wave+fold+offset));
    field=curtain;
    vec3 world=normalize(foot+tangent*slope)*radius*(1.+height/${EARTH_RADIUS_KM}.);
    gl_Position=projectionMatrix*modelViewMatrix*vec4(world,1.);
  }`;

export const curtainFragment = /* glsl */ `
  uniform vec3 sun;
  uniform sampler2D forecast;
  uniform float useGrid,gain,flow;
  varying vec3 foot;
  varying vec3 field;
  void main(){
    vec3 n=normalize(foot);
    float night=1.-smoothstep(-.32,.025,dot(n,sun));
    if(night<.002) discard;
    float a=field.x, h=field.y, lane=field.z;
    float strength=.54;
    if(useGrid>.5){
      vec2 uv=vec2(atan(n.x,n.z)/6.2831853+.5/360.,(asin(clamp(n.y,-1.,1.))*57.29578+90.5)/181.);
      strength=pow(texture2D(forecast,uv).r,.62);
    }
    float b=a+.022*sin(6.*a-.27*flow)+.014*sin(11.*a+.44*flow);
    float envelope=.67+.21*sin(5.*b-.48*flow+lane)+.12*cos(12.*b+.36*flow);
    float lobe=.5+.5*sin(3.*b+lane*2.7+.18*flow+1.2*sin(6.*b-.27*flow));
    float ray=68.*b+2.8*sin(17.*b+.54*flow)-1.45*flow+lane*2.5;
    float fine=1.-smoothstep(.55,2.7,fwidth(ray));
    float rays=.74+fine*(.18*sin(ray)+.08*cos(ray*2.+.71*flow));
    float taper=smoothstep(0.,.12,h)*(1.-smoothstep(.23,1.,h));
    vec3 green=vec3(.105,1.,.54);
    vec3 tint=mix(vec3(.46,.18,.96),green,smoothstep(.025,.21,h));
    tint=mix(tint,vec3(.92,.12,.16),smoothstep(.39,.79,h));
    float opacity=taper*envelope*rays*mix(1.32,.16+.98*lobe,abs(lane));
    if(lane>1.5){
      tint=green;
      opacity=.36*envelope*(1.-smoothstep(.02,.5,abs(h-.5)));
    }
    gl_FragColor=vec4(tint,gain*strength*night*opacity);
  }`;
