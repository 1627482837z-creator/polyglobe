// Visual approximations, not measured cloud heights, wind, or radiance.
export const EARTH_RADIUS_KM = 6371;
export const CLOUD_SHELL_KM = 12;
export const CLOUD_SHELL_RATIO = 1 + CLOUD_SHELL_KM / EARTH_RADIUS_KM;
export const LIMB_FALLOFF_KM = 8.5;
export const LIMB_FADE_KM = 75;

export const fullGlobeLimb = /* glsl */ `
  vec4 fullGlobeLimbAt(vec3 p, vec3 view, vec3 sun, float enabled) {
    // p is the actual interpolated point on the shell, not a normalized vertex normal.
    vec3 tangent = p - dot(p, view) * view;
    float b = length(tangent);
    float km = max(b - 1., 0.) * ${EARTH_RADIUS_KM}.;
    float mu = dot(tangent, sun) / max(b, .001);
    float day = smoothstep(-.065,.16,mu);
    float twilight = smoothstep(-.15,-.018,mu)*(1.-smoothstep(.018,.19,mu));
    float nu = dot(view,sun);
    float phase = .75*(1.+nu*nu);
    float density = exp(-km / ${LIMB_FALLOFF_KM});
    float softEdge = 1.-smoothstep(38.,${LIMB_FADE_KM}.,km);
    vec3 light = vec3(.145,.40,.91)*(.04+.77*day)*phase
               + vec3(.92,.29,.105)*(.47*twilight);
    // Tangential sunlight through a shallow aerosol column, no screen bloom.
    float forward = pow(max(0.,-nu),12.);
    light += vec3(.16,.104,.062)*forward*twilight;
    vec3 rgb = clamp(light*density*softEdge*enabled, 0., 1.);
    return vec4(rgb, max(rgb.b,max(rgb.r,rgb.g)));
  }
`;

export const spaceSurface = /* glsl */ `
  // VIIRS is a historical composite, not a map of live electricity use.
  vec3 cityRadiance(float power, float cover, float mu, float facing, float ocean) {
    float night = 1. - smoothstep(-.245, -.018, mu);
    float haze = uCloudGain * smoothstep(.16,.88,cover);
    float transmission = (1.-.59*haze) * mix(.32,1.,smoothstep(.015,.49,facing));
    // Retain bright ports where the coarse land mask misses the shoreline.
    float coast = 1.-smoothstep(.24,.535,ocean) * mix(.98,.52,smoothstep(.10,.44,power));
    float signal = power * smoothstep(.012,.084,power);
    float core = signal * (1.04+.44*signal) / (1.+.64*signal);
    vec3 tint = mix(vec3(1.,.445,.139),vec3(1.,.798,.539),smoothstep(.19,.94,signal));
    return tint * (core * night * coast * transmission * uNightGain * uDaylight);
  }

  vec2 earthMaskUv(vec3 v) {
    vec3 n = normalize(v);
    return vec2(fract(atan(n.z,-n.x)/6.28318530718),
                .5+asin(clamp(n.y,-1.,1.))/3.14159265359);
  }

  // Daytime shadows follow the solar ray. At night the lamp is below the
  // local cloud column. Only one cover lookup is needed on either side.
  float cloudColumn(vec2 uv, vec3 n, vec3 sun, float mu) {
    const float dh = ${CLOUD_SHELL_RATIO.toFixed(8)} * ${CLOUD_SHELL_RATIO.toFixed(8)} - 1.;
    if (mu > .055) {
      float t = dh / (sqrt(mu*mu+dh)+mu);
      uv = earthMaskUv(n+t*sun);
    }
    return texture2D(uCloudMask,uv+vec2(uCloudOffset,0.)).r;
  }

  float modeledOceanGlint(vec3 n, vec3 eye, vec3 sun, float water) {
    float incoming = max(dot(n,sun),0.);
    float observer = max(dot(n,eye),0.);
    vec3 halfVector = sun+eye;
    halfVector *= inversesqrt(max(dot(halfVector,halfVector),1e-5));
    float alignment = max(dot(n,halfVector),0.);
    float fresnel = .028 + .972*pow(1.-clamp(dot(eye,halfVector),0.,1.),5.);
    // Slope variance of a gently rippled sea. Clamp grazing reflectance to avoid clipping.
    const float roughness = .066;
    float core = exp((alignment-1.)*2./(roughness*roughness));
    float skirt = pow(alignment,81.);
    return water * smoothstep(.02,.24,incoming) * smoothstep(.06,.30,observer) *
           (.155*core+.028*skirt)*clamp(fresnel/.028,1.,1.6);
  }
`;
