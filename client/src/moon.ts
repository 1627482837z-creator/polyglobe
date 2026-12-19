import * as THREE from "three";
import { sublunarPoint } from "./celestial";
import moonUrl from "./moon-lroc.webp?url";

// Independent, north-up view of the lunar near side, with the same Sun as
// the globe. Its placement is compressed into a sky inset, not an orbital scale.
export function lunarBody(compact:boolean, wake:()=>void) {
  let disposed=false,requested=false,ready=false, last=NaN;
  const texture=new THREE.Texture();
  texture.colorSpace=THREE.SRGBColorSpace;
  texture.wrapS=THREE.RepeatWrapping;
  const light=new THREE.Vector3();
  const u={albedo:{value:texture},light:{value:light},gain:{value:0}};
  const material=new THREE.ShaderMaterial({
    uniforms:u,transparent:true,depthWrite:false,
    vertexShader:`
      varying vec2 st;
      varying vec3 n;
      void main(){
        st=uv+vec2(.25,0.);
        n=normal;
        // Project about the lunar optical axis, then offset in the sky.
        // A wide off-axis perspective would stretch the disk at the corner.
        vec3 center=modelViewMatrix[3].xyz;
        vec3 local=mat3(modelViewMatrix)*position;
        gl_Position=projectionMatrix*vec4(local.xy,center.z+local.z,1.);
        gl_Position.xy+=vec2(projectionMatrix[0][0],projectionMatrix[1][1])
          *center.xy*gl_Position.w/(-center.z);
      }`,
    fragmentShader:`
      varying vec2 st;
      varying vec3 n;
      uniform sampler2D albedo;
      uniform vec3 light;
      uniform float gain;
      void main(){
        vec3 normal=normalize(n);
        float mu=max(0.,dot(normal,light));
        float disk=mu/(mu+max(.04,normal.z));
        vec3 rock=texture2D(albedo,st).rgb;
        vec3 c=rock*(.012+.44*mu+.65*disk)*vec3(.91,.92,.94);
        gl_FragColor=vec4(c,gain);
        #include <colorspace_fragment>
      }`,
  });
  const mesh=new THREE.Mesh(new THREE.SphereGeometry(1,compact?32:48,compact?20:28),material);
  mesh.renderOrder=-10;
  mesh.name="Lunar phase";
  mesh.visible=false;
  mesh.raycast=()=>{};
  let image:HTMLImageElement|undefined;
  function load(){
    if(requested)return;
    requested=true;
    image=new Image();
    image.onload=()=>{
      if(disposed)return;
      texture.image=image;
      texture.needsUpdate=true;
      ready=true;
      wake();
    };
    image.onerror=()=>{if(!disposed)wake();};
    image.src=moonUrl;
  }
  const direction=new THREE.Vector3(),right=new THREE.Vector3(),north=new THREE.Vector3();
  let scale=1;
  return {mesh,texture,load,dispose(){
    disposed=true;
    if(image)image.onload=image.onerror=null;
    texture.dispose();
  },update(time:number,sun:THREE.Vector3,camera:THREE.PerspectiveCamera,
    enabled:boolean,reveal:number,dt:number,reduced:boolean,shift:THREE.Vector2){
    const goal=enabled&&ready?reveal:0;
    const delta=goal-u.gain.value;
    u.gain.value+=reduced?delta:THREE.MathUtils.clamp(delta,-dt*2,dt*2);
    mesh.visible=u.gain.value>0;
    if(!mesh.visible)return delta!==0;
    if(!Number.isFinite(last)||Math.abs(time-last)>=1000){
      last=time;
      const p=sublunarPoint(time),a=p.lon*Math.PI/180,b=p.lat*Math.PI/180;
      direction.set(Math.sin(a)*Math.cos(b),Math.sin(b),Math.cos(a)*Math.cos(b));
      right.set(-Math.cos(a),0,Math.sin(a));
      north.crossVectors(right,direction);
      light.set(sun.dot(right),sun.dot(north),-sun.dot(direction)).normalize();
      scale=384400/p.km;
    }
    const z=34;
    const halfY=z*Math.tan(camera.fov*Math.PI/360),halfX=halfY*camera.aspect;
    const r=Math.min(halfX,halfY)*.076*scale;
    // Keep the position smooth through the date line. An east/north projection
    // is deliberately compressed so the lunar disk never covers the news globe.
    const x=-.793+.075*direction.x;
    const y=(camera.aspect<.85?.598:.707)+.112*direction.y;
    mesh.position.set((x+shift.x)*halfX,(y+shift.y)*halfY,camera.position.z-z);
    mesh.scale.setScalar(r);
    return delta!==0;
  }};
}
