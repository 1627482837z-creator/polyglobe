// Offline audit. Download the NASA Dial-A-Moon 2026 table separately.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { Vector3 } from "three";
import { Ephemeris } from "../client/src/astronomy";
import { dayMs, LunarFrame } from "../client/src/lunarFrame";
import { nextPhases } from "../client/src/lunarTime";

const bytes = readFileSync(process.argv[2]);
const hash = createHash("sha256").update(bytes).digest("hex");
if (hash !== "098ec6434ba4fecb84e66485385816d465b7969f142864bcfc9ffc68311b4a86")
  throw new Error("Unexpected SVS 5587 release, check fields and timestamps before comparing.");
type Point = {lon:number;lat:number};
type Row = {time:string; phase:number; subearth:Point; subsolar:Point; posangle:number; distance:number};
const rows: Row[] = JSON.parse(bytes.toString("utf8"));
if (rows.length !== 8760) throw new Error("Incomplete year");
const frame = new Ephemeris(), moon = new LunarFrame();
const north = new Vector3(0,1,0), east = new Vector3(), up = new Vector3();
const deg = 180/Math.PI;
const delta = (a:number,b:number) => Math.abs((a-b+540)%360-180);
const errors = rows.map((row,i)=>{
  const utc = Date.parse(row.time.replace(" UT"," UTC"));
  if (utc !== Date.UTC(2026,0,1)+i*3600000) throw new Error("Hour mismatch at "+i);
  moon.update(utc,frame.update(utc));
  east.crossVectors(north,frame.moon).normalize();
  up.crossVectors(frame.moon,east).normalize();
  const pa = Math.atan2(moon.pole.dot(east),moon.pole.dot(up))*deg;
  return {
    phasePP: Math.abs(moon.illumination*100-row.phase),
    subEarthLonDeg: delta(Math.atan2(moon.earth.x,moon.earth.z)*deg,row.subearth.lon),
    subEarthLatDeg: Math.abs(Math.asin(moon.earth.y)*deg-row.subearth.lat),
    subSolarLonDeg: delta(Math.atan2(moon.sun.x,moon.sun.z)*deg,row.subsolar.lon),
    subSolarLatDeg: Math.abs(Math.asin(moon.sun.y)*deg-row.subsolar.lat),
    poleAngleDeg: delta(pa,row.posangle),
    distancePercent: 100*Math.abs(frame.moon.length()/row.distance-1),
  };
});
const fields = Object.keys(errors[0]) as (keyof typeof errors[number])[];
const stats = Object.fromEntries(fields.map(key=>{
  const data = errors.map(e=>e[key]).sort((a,b)=>a-b);
  if (!data.every(Number.isFinite)) throw new Error("Invalid "+key);
  return [key,{max:data[data.length-1],p95:data[Math.ceil(.95*data.length)-1],mean:data.reduce((s,x)=>s+x,0)/data.length}];
}));
// USNO: https://aa.usno.navy.mil/calculated/moon/phases?year=2026
const nodes = nextPhases(Date.parse("2026-11-06T08:40Z"));
const phases = ["2026-11-09T07:02Z","2026-11-17T11:48Z","2026-11-24T14:53Z","2026-12-01T06:08Z"]
  .map((date,i)=>{
    const utc = Date.parse(date);
    moon.update(utc,frame.update(utc));
    const index = (utc-Date.UTC(2026,0,1))/dayMs*24;
    const a = Math.floor(index);
    const nasa = rows[a].phase+(rows[a+1].phase-rows[a].phase)*(index-a);
    return {date,predicted:new Date(nodes[i]).toISOString(),seconds:(nodes[i]-utc)/1000,
      illumination:moon.illumination*100,nasaInterpolated:nasa,errorPP:Math.abs(moon.illumination*100-nasa)};
  });
console.log(JSON.stringify({hash,hours:rows.length,stats,phases},null,2));
if (phases.some(p=>p.errorPP>2) || stats.phasePP.max > 2) process.exitCode=1;
