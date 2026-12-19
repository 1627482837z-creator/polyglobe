import { Euler, Quaternion, Vector3 } from "three";
import { siderealDegrees, sublunarPoint } from "./celestial";
import { subsolarPoint } from "./solar";

const rad = Math.PI / 180;
const north = new Vector3(0, 1, 0);
const minute = 60_000;
export const earthKm = 6371;

// Equatorial of date, geocentric km. +Y north, +Z RA 0, +X RA 6h.
// At this visual precision we neglect nutation and use UTC for UT1.
function equatorial(p: { lat: number; lon: number; km: number }, angle: number, out: Vector3) {
  const ra = p.lon * rad + angle, dec = p.lat * rad;
  const r = p.km * Math.cos(dec);
  out.set(r * Math.sin(ra), p.km * Math.sin(dec), r * Math.cos(ra));
}

function sample(utc: number, sun: Vector3, moon: Vector3) {
  const angle = siderealDegrees(utc) * rad;
  equatorial(subsolarPoint(new Date(utc)), angle, sun);
  equatorial(sublunarPoint(utc), angle, moon);
}

// No shared mutable clock with news, ISS, weather or camera transitions.
export class AstronomyClock {
  private epoch = 0;
  private anchor = 0;
  private speed: number | null = null;
  get live() { return this.speed === null; }
  get playing() { return this.speed !== null && this.speed !== 0; }
  read(wall: number, monotonic: number) {
    return this.speed === null ? wall : this.epoch + (monotonic - this.anchor) * this.speed;
  }
  setDemo(utc: number, monotonic: number, speed: number) {
    if (![utc, monotonic, speed].every(Number.isFinite)) throw new RangeError("Invalid simulation time");
    this.epoch = utc;
    this.anchor = monotonic;
    this.speed = speed;
  }
  resumeLive() { this.speed = null; }
}

export class Ephemeris {
  private start = NaN;
  private readonly a = new Vector3();
  private readonly b = new Vector3();
  private readonly c = new Vector3();
  private readonly d = new Vector3();
  readonly sun = new Vector3();
  readonly moon = new Vector3();
  readonly sunEarthFixed = new Vector3();
  readonly moonToSun = new Vector3();
  angle = 0;

  update(utc: number) {
    // Interpolate Cartesian positions, never wrapped longitude or RA.
    const start = Math.floor(utc / minute) * minute;
    if (this.start !== start) {
      if (start === this.start + minute) {
        this.a.copy(this.b);
        this.c.copy(this.d);
      } else sample(start, this.a, this.c);
      sample(start + minute, this.b, this.d);
      this.start = start;
    }
    const t = (utc - start) / minute;
    this.angle = siderealDegrees(utc) * rad;
    this.sun.lerpVectors(this.a, this.b, t);
    this.moon.lerpVectors(this.c, this.d, t);
    this.sunEarthFixed.copy(this.sun).normalize().applyAxisAngle(north, -this.angle);
    this.moonToSun.subVectors(this.sun, this.moon).normalize();
    return this;
  }
}

// The legacy renderer keeps the camera on +Z. This is its equivalent orbit
// view transform. Only entry and user navigation set the observer attitude.
export class SkyObserver {
  private readonly orbit = new Euler();
  readonly view = new Quaternion();
  readonly sun = new Vector3();
  readonly moon = new Vector3();
  readonly moonLight = new Vector3();
  orient(pitch: number, longitudeRotation: number, angle: number) {
    this.orbit.set(pitch, longitudeRotation - angle, 0);
    this.view.setFromEuler(this.orbit);
  }
  earthYaw(angle: number, previous = this.orbit.y + angle) {
    const yaw = this.orbit.y + angle;
    // Keep the Euler value continuous as sidereal longitude crosses ±180°.
    const turn = 2 * Math.PI;
    return yaw + turn * Math.round((previous - yaw) / turn);
  }
  update(frame: Ephemeris, eyeKm: number) {
    this.sun.copy(frame.sun).applyQuaternion(this.view);
    this.moon.copy(frame.moon).applyQuaternion(this.view);
    this.sun.z -= eyeKm;
    this.moon.z -= eyeKm;
    this.moonLight.copy(frame.moonToSun).applyQuaternion(this.view);
  }
}
