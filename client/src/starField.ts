import * as THREE from "three";

// A fixed, synthetic celestial field. Position is expressed in the camera's
// tangent plane. Neither the globe transform nor the camera dolly rotates it.
export function starField(compact:boolean) {
  let seed=0x524154;
  const rand=()=>((seed=Math.imul(1664525,seed)+1013904223>>>0)/4294967296);
  const count=compact?1190:2680;
  const pos=[],light=[];
  for(let i=0;i<count;i++){
    const x=rand()*2-1;
    const band=rand()<.42;
    const y=band ? .58*x+.39+.08*Math.sin(5*x)+(rand()+rand()+rand()-1.5)*.34 : rand()*2-1;
    const strength=Math.pow(rand(),6);
    // Sparse bright stars, many fainter members along a broken galactic band.
    const flux=(.12+.75*strength)*(band?.63+.23*Math.sin(17*x+4*y):1);
    const temp=rand();
    const color=temp<.16?[1,.80,.62]:temp<.49?[1,.97,.91]:[.72+.21*rand(),.84,.99];
    pos.push(x,y,.94+1.65*strength);
    light.push(color[0]*flux,color[1]*flux,color[2]*flux,rand());
  }
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute("position",new THREE.Float32BufferAttribute(pos,3));
  geometry.setAttribute("radiance",new THREE.Float32BufferAttribute(light,4));
  const uniforms={gain:{value:0},dpr:{value:1},density:{value:1},shift:{value:new THREE.Vector2()}};
  const material=new THREE.ShaderMaterial({
    uniforms,transparent:true,premultipliedAlpha:true,depthWrite:false,blending:THREE.AdditiveBlending,
    vertexShader:`
      attribute vec4 radiance;
      varying vec3 flux;
      uniform float gain,dpr,density;
      uniform vec2 shift;
      void main(){
        gl_Position=vec4(position.xy+shift,.9998,1.);
        gl_PointSize=max(1.,position.z*dpr*1.55);
        float fine=1.-smoothstep(density-.14,density,radiance.w);
        flux=radiance.rgb*gain*mix(fine,1.,smoothstep(1.4,2.4,position.z));
        if(fine==0. && position.z<=1.4) gl_Position.x=2.;
      }`,
    fragmentShader:`
      varying vec3 flux;
      void main(){
        vec2 uv=gl_PointCoord*2.-1.;
        float r=dot(uv,uv);
        float psf=exp(-5.8*r)+.085*exp(-2.*r);
        gl_FragColor=vec4(flux*psf,max(max(flux.r,flux.g),flux.b)*psf);
      }`,
  });
  const points=new THREE.Points(geometry,material);
  points.name="Fixed sky";
  points.frustumCulled=false;
  points.renderOrder=-12;
  points.raycast=()=>{};
  return {points,uniforms};
}
