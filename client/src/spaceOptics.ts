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
  vec2 earthMaskUv(vec3 v) {
    vec3 n = normalize(v);
    return vec2(fract(atan(n.z,-n.x)/6.28318530718),
                .5+asin(clamp(n.y,-1.,1.))/3.14159265359);
  }

  float modelCloudShadow(vec3 n, vec3 sun, float mu) {
    const float dh = ${CLOUD_SHELL_RATIO.toFixed(8)} * ${CLOUD_SHELL_RATIO.toFixed(8)} - 1.;
    float t = dh / (sqrt(mu*mu+dh)+mu);
    vec2 uv = earthMaskUv(n+t*sun)+vec2(uCloudOffset,0.);
    float cover = texture2D(uCloudMask, uv).r;
    return .35*smoothstep(.18,.81,cover)*smoothstep(.055,.24,mu);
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
