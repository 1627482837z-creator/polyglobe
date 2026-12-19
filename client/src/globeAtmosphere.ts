/**
 * Network-free, approximate thin atmosphere.
 * See docs/E1-SOLAR-ATMOSPHERE.md; ?atmosphere=legacy is the reference.
 */
export function atmosphereMode(query: string): "legacy" | "thin" {
  return new URLSearchParams(query).get("atmosphere") === "legacy" ? "legacy" : "thin";
}

export const atmosphereShellRatio = 1.023;

export const atmosphereVertex = /* glsl */ `
  varying vec3 localN, eyeN, eye;
  varying vec3 localEye;
  void main() {
    vec4 p = modelViewMatrix * vec4(position, 1.);
    eye = -p.xyz;
    localN = normal;
    eyeN = normalMatrix * normal;
    // The globe group rotates but has no non-uniform scale. Project the
    // view-space ray back onto its local axes before comparing with local sun.
    localEye = vec3(
      dot(eye, modelViewMatrix[0].xyz),
      dot(eye, modelViewMatrix[1].xyz),
      dot(eye, modelViewMatrix[2].xyz)
    );
    gl_Position = projectionMatrix * p;
  }
`;

export const thinAtmosphere = /* glsl */ `
  vec4 thinAtmosphereAt(vec3 n, vec3 eyeDirection, vec3 sunDirection, float enabled) {
    float rayCos = dot(n, eyeDirection);
    float impact = ${atmosphereShellRatio.toFixed(3)} * sqrt(max(0., (1. - rayCos) * (1. + rayCos)));
    float height = max(impact - 1., 0.);
    // Tangent column of an exponential density: path grows near the limb
    // while density decays with altitude. Separate molecular/aerosol scales
    // are deliberately widened slightly for a legible screen-space rim.
    float rayleighColumn = exp(-height / .0024);
    float mieColumn = exp(-height / .00082);
    vec3 tangent = n - rayCos * eyeDirection;
    tangent *= inversesqrt(max(dot(tangent, tangent), 1e-5));
    float solarElevation = dot(tangent, sunDirection);
    float sunlit = smoothstep(-.06, .16, solarElevation);
    float twilight = smoothstep(-.14, -.014, solarElevation)
                   * (1. - smoothstep(.035, .24, solarElevation));
    float nu = clamp(dot(-eyeDirection, sunDirection), -1., 1.);
    float phaseR = .75 * (1. + nu * nu);
    const float g = .71;
    float m = max(1. + g * g - 2. * g * nu, .12);
    float phaseM = min((1. - g * g) / (m * sqrt(m)), 4.);
    vec3 day = vec3(.15, .43, .95) * rayleighColumn * (phaseR * .54 + phaseM * .04) * sunlit;
    vec3 warm = vec3(.94, .35, .11) * twilight
              * (rayleighColumn * .17 + mieColumn * .063 * phaseM);
    vec3 night = vec3(.11, .22, .46) * rayleighColumn * .050 * (1. - sunlit);
    // Opaque Earth depth-occludes the backside shader. The canvas itself is
    // transparent over the page: zero radiance must also write zero coverage.
    // Keep premultiplied RGB bounded by alpha, including in the cutoff band.
    float outerFade = 1. - smoothstep(.007, .014, height);
    vec3 radiance = (day + warm + night) * outerFade * enabled;
    float coverage = clamp(max(radiance.r, max(radiance.g, radiance.b)), 0., 1.);
    return vec4(min(radiance, vec3(coverage)), coverage);
  }
`;
