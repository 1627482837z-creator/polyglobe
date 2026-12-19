import { expect, test } from "bun:test";
import { Vector3 } from "three";
import { curtainGeometry, traceOval } from "../client/src/auroraCurtain";

// Synthetic grids are used only to verify coordinate mapping and buffer reuse.
function belt(lat:number) {
  const image=new Uint8Array(360*181);
  image.fill(180,(lat+90)*360,(lat+91)*360);
  return image;
}

test("separate hemispheres track a moving forecast instead of a fixed oval",()=>{
  const mean=(a:Float32Array)=>a.reduce((s,n)=>s+n,0)/a.length;
  for(const sign of [-1,1]){
    const high=traceOval(belt(sign*71),sign,192);
    const low=traceOval(belt(sign*61),sign,192);
    expect(mean(low)-mean(high)).toBeGreaterThan(.12);
    expect(mean(traceOval(belt(-sign*61),sign,192))).toBeCloseTo(22*Math.PI/180,5);
    expect(Math.abs(high[0]-high[191])).toBeLessThan(.015);
  }
});

test("one indexed mesh closes every curtain, reuses buffers and restores the simulated path",()=>{
  for(const compact of [true,false]){
    const {geometry,setGrid,pole}=curtainGeometry(compact);
    const vertices=geometry.getAttribute("position"), coord=geometry.getAttribute("curtain");
    const base=vertices.array.slice(), stride=vertices.count/8;
    const v=new Vector3();
    expect(geometry.index?.count).toBe((compact?192:384)*8*5*6);
    expect(geometry.groups.length).toBe(0);
    setGrid(belt(63));
    expect(geometry.getAttribute("position")).toBe(vertices);
    expect(vertices.array).not.toEqual(base);
    for(let i=0;i<8;i++){
      const k=i*stride;
      expect(v.fromBufferAttribute(vertices,k).length()).toBeCloseTo(1,5);
      expect(Math.sign(v.dot(pole))).toBe(i<4?-1:1);
      expect(v.distanceTo(new Vector3().fromBufferAttribute(vertices,k+stride-6))).toBeLessThan(1e-6);
      expect(coord.getY(k)).toBe(0);
      expect(coord.getY(k+5)).toBe(1);
      expect(coord.getX(k+stride-6)).toBeCloseTo(Math.PI*2,5);
    }
    setGrid();
    expect(vertices.array).toEqual(base);
    geometry.dispose();
  }
});
