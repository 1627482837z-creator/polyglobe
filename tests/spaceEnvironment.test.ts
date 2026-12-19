import { expect, test } from "bun:test";
import { sublunarPoint, parseOvation } from "../client/src/celestial";
import { subsolarPoint, wrapLongitude } from "../client/src/solar";
import { readLayers, viewLink } from "../client/src/globeV3";
import { starField } from "../client/src/starField";

test("lunar and solar vectors align at new moon and oppose at full moon", () => {
  const alignment=(time:string)=>{
    const sun=subsolarPoint(new Date(time)), moon=sublunarPoint(Date.parse(time));
    const r=Math.PI/180;
    expect(moon.km).toBeGreaterThan(350000);
    expect(moon.km).toBeLessThan(410000);
    return Math.sin(sun.lat*r)*Math.sin(moon.lat*r)+Math.cos(sun.lat*r)*Math.cos(moon.lat*r)*Math.cos((sun.lon-moon.lon)*r);
  };
  expect(alignment("2024-04-08T18:00Z")).toBeGreaterThan(.999);
  expect(alignment("2024-03-25T07:00Z")).toBeLessThan(-.999);
});

test("lunar position stays continuous through UTC midnight and longitude wrap",()=>{
  const t=Date.parse("2026-12-19T00:00Z");
  for(let i=-1;i<1600;i++){
    const a=sublunarPoint(t+i*60000), b=sublunarPoint(t+(i+1)*60000);
    expect(Math.abs(wrapLongitude(a.lon-b.lon))).toBeLessThan(.26);
    expect(Math.abs(a.lat-b.lat)).toBeLessThan(.02);
  }
});

test("OVATION validates timestamps, grid completeness, range and orientation",()=>{
  const now=Date.parse("2026-12-19T08:40:00Z");
  const coordinates=Array.from({length:360*181},(_,i)=>[Math.floor(i/181),i%181-90,0]);
  coordinates[229*181+154][2]=50;
  const data={"Observation Time":"2026-12-19T07:43:00Z","Forecast Time":"2026-12-19T09:04:00Z",coordinates};
  const grid=parseOvation(data,now)!;
  expect(grid.pixels[154*360+229]).toBe(128);
  expect(grid.pixels[26*360+229]).toBe(0);
  expect(parseOvation(data,grid.expires)).toBeNull();
  expect(parseOvation(data,now-3600000*2)).toBeNull();
  expect(parseOvation({...data,"Forecast Time":"09:04"},now)).toBeNull();
  expect(parseOvation({...data,coordinates:coordinates.slice(1)},now)).toBeNull();
  coordinates[0]=[0,-90,101];
  expect(parseOvation(data,now)).toBeNull();
  coordinates[0]=coordinates[1];
  expect(parseOvation(data,now)).toBeNull();
});

test("legacy eight-bit links retain optional layers and new links round trip",()=>{
  const layers={sun:false,moon:false,aurora:true,markers:true,labels:true,arcs:false,daylight:true,particles:false,iss:false,autoRotate:true,rates:false};
  const url=new URL(viewLink(new URL("https://example.org/"),{lat:1,lon:2,z:6,cluster:false},layers,"global","all"));
  const bits=url.searchParams.get("layers");
  expect(bits).toBe("11010010");
  const defaults={...layers,sun:true,moon:true,aurora:false};
  expect(readLayers(bits,defaults)).toEqual(defaults);
  expect(readLayers(bits,defaults,url.searchParams)).toEqual(layers);
});

test("one fixed star field per viewport with a smaller mobile buffer",()=>{
  const a=starField(false),b=starField(false),small=starField(true);
  const xyz=a.points.geometry.getAttribute("position");
  expect(xyz.array).toEqual(b.points.geometry.getAttribute("position").array);
  expect(xyz.count).toBeGreaterThan(small.points.geometry.getAttribute("position").count);
  expect(a.points.geometry.groups.length).toBe(0);
  for(const field of [a,b,small]){field.points.geometry.dispose();field.points.material.dispose();}
});
