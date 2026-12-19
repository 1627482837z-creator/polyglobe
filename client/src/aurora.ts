import * as THREE from "three";
import { getOvation } from "./celestial";
import { curtainGeometry, curtainVertex, curtainFragment } from "./auroraCurtain";

export function polarLight(radius:number, compact:boolean, sun:{value:THREE.Vector3},
  wake:()=>void, report:(label:string)=>void) {
  // Allocate the curtain buffers only on first use, then reuse them on toggles.
  let curtains: ReturnType<typeof curtainGeometry> | undefined;
  const buffer=new Uint8Array(360*181);
  const grid=new THREE.DataTexture(buffer,360,181,THREE.RedFormat);
  grid.wrapS=THREE.RepeatWrapping;
  grid.minFilter=grid.magFilter=THREE.LinearFilter;
  grid.needsUpdate=true;
  const u={sun,pole:{value:new THREE.Vector3()},flow:{value:0},forecast:{value:grid},useGrid:{value:0},gain:{value:0},radius:{value:radius}};
  const mat=new THREE.ShaderMaterial({
    uniforms:u,transparent:true,blending:THREE.AdditiveBlending,depthWrite:false,
    side:THREE.DoubleSide,forceSinglePass:true,
    vertexShader:curtainVertex,fragmentShader:curtainFragment,
  });
  const mesh=new THREE.Mesh(new THREE.BufferGeometry(),mat);
  // The vertex shader expands the unit footpoints to the globe's radius.
  mesh.frustumCulled=false;
  mesh.renderOrder=-1.5;
  mesh.visible=false;
  mesh.name="Polar emissions";
  mesh.raycast=()=>{};
  let enabled=false,loaded=false,disposed=false,expires=0,moving=false;
  let previous: Uint8Array | undefined;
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
      if(!curtains){
        curtains=curtainGeometry(compact);
        mesh.geometry.dispose();
        mesh.geometry=curtains.geometry;
        u.pole.value.copy(curtains.pole);
      }
      if(previous!==result?.pixels){
        previous=result?.pixels;
        curtains.setGrid(previous);
        if(previous){
          buffer.set(previous);
          grid.needsUpdate=true;
        }
      }
      if(result){
        u.useGrid.value=1;
        expires=result.expires;
        report("NOAA 极光预报 · "+new Date(result.forecast).toISOString().slice(5,16).replace("T"," ")+" UTC");
      }else{
        u.useGrid.value=0;
        report("极光模拟 · 无有效预报");
      }
      loaded=!result || result.pixels.some(p=>p>0);
      wake();
    });
  };
  return {mesh,setEnabled,get moving(){return moving;},dispose(){disposed=true;grid.dispose();},
    update(now:number,dt:number,reduced:boolean,reveal:number,paused:boolean){
      if(loaded && u.useGrid.value && now>=expires){
        // Fade out an expired forecast. Never silently replace it with a model.
        loaded=false;
        report("极光预报已过期 · 重新开启可更新");
      }
      const target=enabled&&loaded?reveal:0;
      const delta=target-u.gain.value;
      u.gain.value+=reduced?delta:THREE.MathUtils.clamp(delta,-dt*2,dt*2);
      mesh.visible=u.gain.value>0;
      moving=mesh.visible && loaded && !paused && !reduced;
      if(moving) u.flow.value+=dt;
      return delta!==0;
    }};
}
