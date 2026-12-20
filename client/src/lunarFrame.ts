import { Matrix4, Quaternion, Vector3 } from "three";
import type { Ephemeris } from "./astronomy";

export const lunarKm = 1737.4;
export const dayMs = 86_400_000;
const rad = Math.PI / 180;
const x = new Vector3(1, 0, 0), y = new Vector3(0, 1, 0);
// North ecliptic pole: RA 18 h, so its equatorial projection is along −X.
const eclipticPole = new Vector3(-Math.sin(23.439 * rad), Math.cos(23.439 * rad), 0);

// NASA/JPL NAIF pck00011.tpc, BODY3_NUT_PREC_ANGLES and BODY301.
// E at J2000 (deg), rate (deg/day), pole RA/Dec and prime-meridian
// amplitudes (deg). Periodic terms describe the physical libration.
const terms = [
  [125.045, -.0529921, -3.8787, 1.5419, 3.5610],
  [250.089, -.1059842, -.1204, .0239, .1208],
  [260.008, 13.0120009, .0700, -.0278, -.0642],
  [176.625, 13.3407154, -.0172, .0068, .0158],
  [357.529, .9856003, 0, 0, .0252],
  [311.589, 26.4057084, .0072, -.0029, -.0066],
  [134.963, 13.0649930, 0, .0009, -.0047],
  [276.617, .3287146, 0, 0, -.0046],
  [34.226, 1.7484877, 0, 0, .0028],
  [15.134, -.1589763, -.0052, .0008, .0052],
  [119.743, .0036096, 0, 0, .0040],
  [239.961, .1643573, 0, 0, .0019],
  [25.053, 12.9590088, .0043, -.0009, -.0044],
];

// Local axes are east at 0°, north, and the 0° meridian. The texture
// therefore uses the same handedness and 1/4-turn UV offset as Earth.
export class LunarFrame {
  readonly attitude = new Quaternion();
  readonly earth = new Vector3();
  readonly sun = new Vector3();
  readonly pole = new Vector3();
  private readonly meridian = new Vector3();
  private readonly east = new Vector3();
  private readonly work = new Vector3();
  private readonly basis = new Matrix4();
  private readonly q = new Quaternion();
  illumination = 0;
  elongation = 0;

  update(utc: number, frame: Ephemeris) {
    // Approximate TDB by TT and use the contemporary TT−UTC offset.
    const d = (utc + 69184) / dayMs - 10957.5, t = d/36525;
    let a = 269.9949 + .0031*t, b = 66.5392 + .013*t;
    let w = 38.3213 + 13.17635815*d - 1.4e-12*d*d;
    for (const row of terms) {
      const e = (row[0] + row[1]*d)*rad, s = Math.sin(e);
      a += row[2]*s;
      b += row[3]*Math.cos(e);
      w += row[4]*s;
    }
    a *= rad;
    b *= rad;
    this.pole.set(Math.sin(a)*Math.cos(b), Math.sin(b), Math.cos(a)*Math.cos(b));
    this.meridian.set(Math.cos(a), 0, -Math.sin(a)).applyAxisAngle(this.pole,w*rad);
    this.east.crossVectors(this.pole,this.meridian);
    this.attitude.setFromRotationMatrix(this.basis.makeBasis(this.east,this.pole,this.meridian));
    // J2000 -> mean equator/equinox of date (IAU 1976 precession).
    const f = t*rad/3600;
    const zeta = (2306.2181 + (.30188 + .017998*t)*t)*f;
    const z = (2306.2181 + (1.09468 + .018203*t)*t)*f;
    const theta = (2004.3109 - (.42665 + .041833*t)*t)*f;
    this.attitude.premultiply(this.q.setFromAxisAngle(y,zeta))
      .premultiply(this.q.setFromAxisAngle(x,-theta))
      .premultiply(this.q.setFromAxisAngle(y,z)).normalize();
    return this.orient(frame,this.attitude);
  }

  // A return from demonstration time can transport the attitude together
  // with the Earth–Moon axis. Rebuild both lighting vectors in that frame.
  orient(frame: Ephemeris, attitude: Quaternion) {
    this.attitude.copy(attitude);
    this.pole.copy(y).applyQuaternion(this.attitude);
    this.q.copy(this.attitude).invert();
    this.earth.copy(frame.moon).normalize().negate().applyQuaternion(this.q);
    this.sun.copy(frame.moonToSun).applyQuaternion(this.q);
    this.illumination = Math.max(0,Math.min(1,(1+this.sun.dot(this.earth))*.5));
    // Signed ecliptic longitude difference gives the waxing/waning branch
    // even very close to a node. It is not the illuminated fraction.
    const sin = this.work.crossVectors(frame.sun,frame.moon).dot(eclipticPole);
    const cos = frame.sun.dot(frame.moon)-frame.sun.dot(eclipticPole)*frame.moon.dot(eclipticPole);
    this.elongation = (Math.atan2(sin,cos)/rad+360)%360;
    return this;
  }
}

export function phaseName(angle: number) {
  const names = ["新月","蛾眉月","上弦月","盈凸月","满月","亏凸月","下弦月","残月"];
  const quadrant = Math.floor(angle/90);
  const offset = angle - 90*quadrant;
  return names[(2*quadrant + (offset < 5 ? 0 : offset > 85 ? 2 : 1)) % 8];
}
