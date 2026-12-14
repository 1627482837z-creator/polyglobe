import * as THREE from "three";
import type { GlobeChannel } from "./Globe";
import { particleCounts } from "./globeV3";

export function heatPoints() {
  const geometry = new THREE.BufferGeometry();
  const material = new THREE.ShaderMaterial({
    transparent:true, depthWrite:false,
    uniforms:{ seconds:{value:0}, alpha:{value:.28}, scale:{value:1} },
    vertexShader:`
      attribute vec3 phase;
      uniform float seconds, scale;
      varying float fade;
      void main(){
        float age=fract(phase.x + seconds/phase.y);
        vec3 east=normalize(cross(vec3(0.,1.,0.),position));
        vec3 north=cross(position,east);
        vec3 tangent=east*cos(phase.z)+north*sin(phase.z);
        vec3 pos=normalize(position+tangent*(.022+.105*age))*2.008;
        gl_Position=projectionMatrix*modelViewMatrix*vec4(pos,1.);
        gl_PointSize=scale*(2.+age);
        fade=sin(age*3.14159);
      }`,
    fragmentShader:`
      varying float fade;
      uniform float alpha;
      void main(){
        float r=length(gl_PointCoord-.5);
        gl_FragColor=vec4(.38,.88,1.,alpha*fade*(1.-smoothstep(.15,.5,r)));
      }`
  });
  const points = new THREE.Points(geometry,material);
  points.renderOrder=-1;
  points.frustumCulled=false;
  points.visible=false;
  points.raycast=()=>{};
  const position = new THREE.BufferAttribute(new Float32Array(4500),3);
  const phase = new THREE.BufferAttribute(new Float32Array(4500),3);
  geometry.setAttribute("position",position);
  geometry.setAttribute("phase",phase);
  let count=0;
  function rebuild(channels: GlobeChannel[], mobile: boolean) {
    const counts=particleCounts(channels.map(c=>c.id==="global"?0:c.heat??0),mobile);
    count=0;
    // Interleave countries so a reduced draw range still covers the hemisphere.
    for(let i=0;i<64;i++) channels.forEach((c,j)=>{
      if(i>=counts[j]) return;
      const x=c.lat*Math.PI/180, y=c.lon*Math.PI/180;
      position.setXYZ(count,Math.cos(x)*Math.sin(y),Math.sin(x),Math.cos(x)*Math.cos(y));
      phase.setXYZ(count++,Math.random(),4+Math.random()*4,Math.random()*Math.PI*2);
    });
    position.needsUpdate=phase.needsUpdate=true;
  }
  function tick(now:number, ratio:number, dim:boolean, dpr:number) {
    points.visible=ratio>0 && count>0;
    geometry.setDrawRange(0,Math.floor(count*ratio));
    material.uniforms.seconds.value=Math.floor(now/40)*.04;
    material.uniforms.alpha.value=dim?.07:.28;
    material.uniforms.scale.value=dpr;
  }
  return {points,rebuild,tick};
}
