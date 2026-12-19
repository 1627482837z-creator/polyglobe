import * as THREE from "three";
import { getOvation } from "./celestial";
import { EARTH_RADIUS_KM } from "./spaceOptics";

export function polarLight(radius:number, compact:boolean, sun:{value:THREE.Vector3},
  wake:()=>void, report:(label:string)=>void) {
  // Two emission altitudes over both polar caps share one indexed draw.
  const geometry=new THREE.BufferGeometry();
  const v=[],indices=[];
  const slices=compact?72:120, rows=compact?14:22;
  for(const sign of [-1,1]) for(const altitude of [125,245]){
    const start=v.length/3, r=radius*(1+altitude/EARTH_RADIUS_KM);
    for(let j=0;j<=rows;j++)for(let i=0;i<=slices;i++){
      const lat=sign*(39+51*j/rows)*Math.PI/180, lon=i/slices*2*Math.PI;
      v.push(r*Math.cos(lat)*Math.sin(lon),r*Math.sin(lat),r*Math.cos(lat)*Math.cos(lon));
      if(j<rows && i<slices){
        const a=start+j*(slices+1)+i,b=a+slices+1;
        indices.push(a,b,a+1,b,b+1,a+1);
      }
    }
  }
  geometry.setIndex(indices);
  geometry.setAttribute("position",new THREE.Float32BufferAttribute(v,3));
  const buffer=new Uint8Array(360*181);
  const grid=new THREE.DataTexture(buffer,360,181,THREE.RedFormat);
  grid.wrapS=THREE.RepeatWrapping;
  grid.minFilter=grid.magFilter=THREE.LinearFilter;
  grid.needsUpdate=true;
  const u={sun,forecast:{value:grid},useGrid:{value:0},gain:{value:0},radius:{value:radius}};
  const mat=new THREE.ShaderMaterial({
    uniforms:u,transparent:true,blending:THREE.AdditiveBlending,depthWrite:false,
    side:THREE.DoubleSide,forceSinglePass:true,
    vertexShader:`
      varying vec3 local;
      varying float high;
      uniform float radius;
      void main(){
        local=position;
        high=step(radius*1.03,length(position));
        gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);
      }`,
    fragmentShader:`
      uniform vec3 sun;
      uniform sampler2D forecast;
      uniform float useGrid,gain;
      varying vec3 local;
      varying float high;
      void main(){
        vec3 n=normalize(local);
        float night=1.-smoothstep(-.29,.04,dot(n,sun));
        if(night<.002) discard;
        float longitude=atan(n.x,n.z);
        float latitude=asin(clamp(n.y,-1.,1.));
        float power;
        if(useGrid>.5){
          vec2 uv=vec2(longitude/6.2831853+.5/360.,(latitude*57.29578+90.5)/181.);
          power=pow(texture2D(forecast,uv).r,.74);
        }else{
          // Approximate tilted dipole, restricted to a narrow magnetic oval.
          float mag=asin(min(1.,abs(dot(n,normalize(vec3(-.154,.987,.049))))));
          float oval=(mag-1.185-.025*sin(5.*longitude)-.012*sin(13.*longitude))/.046;
          power=.62*exp(-oval*oval)*(.72+.28*cos(7.*longitude+3.*mag));
        }
        float filaments=.79+.14*sin(58.*longitude+51.*latitude)+.07*sin(134.*longitude);
        vec3 tint=mix(vec3(.115,.93,.51),vec3(.46,.063,.105),high);
        gl_FragColor=vec4(tint,gain*night*power*filaments*mix(.88,.58,high));
      }`,
  });
  const mesh=new THREE.Mesh(geometry,mat);
  mesh.renderOrder=-1.5;
  mesh.visible=false;
  mesh.name="Polar emissions";
  mesh.raycast=()=>{};
  let enabled=false,loaded=false,disposed=false,expires=0;
  let request=0;
  const setEnabled=(next:boolean)=>{
    if(next===enabled)return;
    enabled=next;
    const id=++request;
    loaded=false;
    if(!next){report("");return;}
    report("极光预报加载中");
    getOvation().then(result=>{
      if(disposed||request!==id)return;
      if(result){
        buffer.set(result.pixels);
        grid.needsUpdate=true;
        u.useGrid.value=1;
        expires=result.expires;
        report("NOAA 极光预报 · "+new Date(result.forecast).toISOString().slice(5,16).replace("T"," ")+" UTC");
      }else{
        u.useGrid.value=0;
        report("极光模拟 · 无有效预报");
      }
      loaded=true;
      wake();
    });
  };
  return {mesh,setEnabled,dispose(){disposed=true;grid.dispose();},
    update(now:number,dt:number,reduced:boolean,reveal:number){
      if(loaded && u.useGrid.value && now>=expires){
        // Fade out an expired forecast. Never silently replace it with a model.
        loaded=false;
        report("极光预报已过期 · 重新开启可更新");
      }
      const target=enabled&&loaded?reveal:0;
      const delta=target-u.gain.value;
      u.gain.value+=reduced?delta:THREE.MathUtils.clamp(delta,-dt*2,dt*2);
      mesh.visible=u.gain.value>0;
      return delta!==0;
    }};
}
