import * as THREE from "three";

// The HMI frame is a single orthographic view. Its +Z hemisphere faces
// Earth, +Y is image north. Never repeat sunspots on the far side.
export function photosphere(compact: boolean, gain: {value: number}) {
  const texture = new THREE.Texture();
  texture.colorSpace = THREE.NoColorSpace; // use display values as intensity data
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  const observed = {value: 0};
  const material = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, depthTest: true,
    uniforms: {gain, observed, hmi: {value: texture}},
    vertexShader: `
      varying vec3 localN, eyeN, toEye;
      void main() {
        localN = normal;
        eyeN = normalMatrix * normal;
        vec4 view = modelViewMatrix * vec4(position, 1.);
        toEye = -view.xyz;
        gl_Position = projectionMatrix * view;
      }`,
    fragmentShader: `
      varying vec3 localN, eyeN, toEye;
      uniform float gain, observed;
      uniform sampler2D hmi;
      float cell(vec3 p) {
        p = fract(p*.1031);
        p += dot(p, p.yzx+33.33);
        return fract((p.x+p.y)*p.z);
      }
      float grain(vec3 p) {
        vec3 i=floor(p), f=fract(p);
        f=f*f*(3.-2.*f);
        vec4 a=vec4(cell(i),cell(i+vec3(1,0,0)),cell(i+vec3(0,1,0)),cell(i+vec3(1,1,0)));
        i.z+=1.;
        vec4 b=vec4(cell(i),cell(i+vec3(1,0,0)),cell(i+vec3(0,1,0)),cell(i+vec3(1,1,0)));
        vec4 v=mix(a,b,f.z);
        return mix(mix(v.x,v.y,f.x),mix(v.z,v.w,f.x),f.y);
      }
      void main(){
        vec3 n=normalize(localN);
        float mu=clamp(dot(normalize(eyeN),normalize(toEye)),0.,1.);
        float footprint=length(fwidth(n));
        float cells=(grain(n*143.)-.5)*(1.-smoothstep(.003,.015,footprint));
        float model=.40+.57*mu+.095*cells;
        // The original rim is at 402 px in the 1024 px frame. Inset
        // slightly to exclude JPEG borders. HMI already contains limb falloff.
        vec3 sampleRGB=texture2D(hmi, .5+n.xy*(398./1024.)).rgb;
        float data=dot(sampleRGB,vec3(.35,.57,.08))/.785;
        // Remove the archive's radial exposure before applying the current
        // viewing angle. Otherwise the original limb becomes a dark stripe
        // across the middle of an oblique view. Fit to HMI frame 00200.
        float z=max(n.z,0.);
        float profile=max(.265,.125+1.15*z-.29*z*z);
        float residual=clamp(data-profile,-.95,.13);
        float flux=clamp(model+observed*smoothstep(.14,.45,z)*residual,.0,1.);
        vec3 surface=mix(vec3(.49,.14,.024),vec3(1.,.674,.255),smoothstep(.01,.68,flux));
        surface=mix(surface,vec3(1.,.943,.769),smoothstep(.62,1.04,flux));
        gl_FragColor=vec4(surface,gain);
      }`,
  });
  const body = new THREE.Mesh(new THREE.SphereGeometry(1,compact?48:80,compact?32:56),material);
  body.name = "Solar photosphere";
  body.visible = false;
  body.renderOrder = -10.5;
  body.raycast = () => {};
  return {body, texture, observed};
}

// The same quad is the S1 sunrise disc during the intro and a faint
// depth-tested corona in deep space. No fullscreen glow or second renderer.
export const coronaShader = `
  float prominence(vec2 p,vec2 axis,float width,float height,float aa) {
    vec2 q=vec2(dot(p,vec2(-axis.y,axis.x)),dot(p,axis)-.985);
    q.x+=.33*q.y;
    vec2 uv=q/vec2(width,height);
    float a=atan(uv.y,uv.x);
    float ring=length(uv)+.055*sin(8.*a)+.028*sin(17.*a);
    float soft=clamp(aa/width,.035,.65);
    float strands=.65*(1.-smoothstep(.015,soft+.065,abs(ring-1.)))
                 +.32*(1.-smoothstep(.012,soft+.08,abs(ring-.76)));
    return strands*smoothstep(0.,.025,q.y)*(.70+.25*sin(a*4.2));
  }
  vec4 coronaAt(vec2 p,float r,float aa,float phase) {
    float d=max(0.,r-1.);
    vec2 dir=p/max(.01,r);
    float stream=.90+.055*sin(dot(dir,vec2(13.,8.))+phase)
                      +.035*sin(dot(dir,vec2(-31.,23.))-phase);
    float arc=prominence(p,vec2(.8,.6),.125,.165+.013*sin(phase),aa)
             +.68*prominence(p,vec2(-.6,-.8),.09,.114+.008*cos(phase),aa)
             +.42*prominence(p,vec2(-.96,.28),.075,.085,aa);
    float glow=(.54*exp(-d*12.)+.135*exp(-d*2.65))*stream;
    float alpha=min(.84,glow+.60*arc)*smoothstep(1.-2.*aa,1.,r)
                *(1.-smoothstep(2.1,3.45,r));
    return vec4(mix(vec3(1.,.655,.295),vec3(1.,.26,.054),min(1.,arc+.44*d)),alpha);
  }`;
