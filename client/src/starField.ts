import * as THREE from "three";

// Deterministic synthetic sky on a unit sphere, independent of Earth spin.
export function starField(compact:boolean) {
  let seed=0x524154;
  const rand=()=>((seed=Math.imul(1664525,seed)+1013904223>>>0)/4294967296);
  const count=compact?12000:30000;
  const pos=[],light=[];
  for(let i=0;i<count;i++){
    const lon=rand()*Math.PI*2;
    const band=rand()<.35;
    const y=band ? .44*Math.sin(lon)+(rand()+rand()+rand()-1.5)*.24 : rand()*2-1;
    const r=Math.sqrt(1-y*y);
    const strength=Math.pow(rand(),6);
    // Sparse bright stars, many fainter members along a broken galactic band.
    const flux=(.12+.75*strength)*(band?.63+.23*Math.sin(17*lon+4*y):1);
    const temp=rand();
    const color=temp<.16?[1,.80,.62]:temp<.49?[1,.97,.91]:[.72+.21*rand(),.84,.99];
    pos.push(r*Math.sin(lon),y,r*Math.cos(lon));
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
        vec3 ray=mat3(modelViewMatrix)*position;
        gl_Position=projectionMatrix*vec4(ray,1.);
        gl_Position.xy+=shift*gl_Position.w;
        gl_Position.z=.9998*gl_Position.w;
        float size=.94+1.65*max(max(radiance.r,radiance.g),radiance.b);
        gl_PointSize=max(1.,size*dpr*1.55);
        float fine=1.-smoothstep(density-.14,density,radiance.w);
        flux=radiance.rgb*gain*mix(fine,1.,smoothstep(1.4,2.4,size));
        if(fine==0. && size<=1.4) gl_Position.x=2.;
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
