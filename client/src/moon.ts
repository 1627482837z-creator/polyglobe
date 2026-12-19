import * as THREE from "three";
import type { SkyObserver } from "./astronomy";
import moonUrl from "./moon-lroc.webp?url";

// Earth-facing lunar proxy. The observer determines its position, never the viewport corners.
export function lunarBody(compact:boolean, wake:()=>void) {
  let disposed=false,requested=false,ready=false;
  const texture=new THREE.Texture();
  texture.colorSpace=THREE.SRGBColorSpace;
  texture.wrapS=THREE.RepeatWrapping;
  const light=new THREE.Vector3();
  const u={eye:{value:new THREE.Vector3()},albedo:{value:texture},light:{value:light},gain:{value:0}};
  const material=new THREE.ShaderMaterial({
    uniforms:u,transparent:true,depthWrite:false,
    vertexShader:`
      varying vec2 st;
      varying vec3 n;
      void main(){
        st=uv+vec2(.25,0.);
        n=normalMatrix*normal;
        gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);
      }`,
    fragmentShader:`
      varying vec2 st;
      varying vec3 n;
      uniform sampler2D albedo;
      uniform vec3 light,eye;
      uniform float gain;
      void main(){
        vec3 normal=normalize(n);
        float mu=max(0.,dot(normal,light));
        float disk=mu/(mu+max(.04,dot(normal,eye)));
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
  const nearSide=new THREE.Vector3(),right=new THREE.Vector3(),north=new THREE.Vector3();
  const basis=new THREE.Matrix4();
  return {mesh,texture,load,dispose(){
    disposed=true;
    if(image)image.onload=image.onerror=null;
    texture.dispose();
  },update(observer:SkyObserver,eyeKm:number,camera:THREE.PerspectiveCamera,
    enabled:boolean,reveal:number,dt:number,reduced:boolean,shift:THREE.Vector2){
    const goal=enabled&&ready?reveal:0;
    const delta=goal-u.gain.value;
    u.gain.value+=reduced?delta:THREE.MathUtils.clamp(delta,-dt*2,dt*2);
    mesh.visible=u.gain.value>0;
    if(!mesh.visible)return delta!==0;
    const ray=observer.moon;
    if(ray.z>=0){mesh.visible=false;return delta!==0;}
    // A uniform rescale of position and radius keeps parallax and angular
    // size while fitting the existing depth buffer. Display magnification ×5.
    const k=34/ray.length();
    mesh.position.copy(ray).multiplyScalar(k);
    mesh.position.z+=camera.position.z;
    mesh.position.x-=shift.x*ray.z*k/camera.projectionMatrix.elements[0];
    mesh.position.y-=shift.y*ray.z*k/camera.projectionMatrix.elements[5];
    mesh.scale.setScalar(5*1737.4*k);
    nearSide.copy(ray);
    nearSide.z+=eyeKm;
    nearSide.normalize().negate();
    north.set(0,1,0).applyQuaternion(observer.view);
    right.crossVectors(north,nearSide).normalize();
    north.crossVectors(nearSide,right);
    mesh.quaternion.setFromRotationMatrix(basis.makeBasis(right,north,nearSide));
    light.copy(observer.moonLight);
    u.eye.value.copy(ray).normalize().negate();
    return delta!==0;
  }};
}
