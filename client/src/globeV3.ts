import type { GlobeLayers } from "./Globe";

export const layerKeys = ["markers","labels","arcs","daylight","particles","iss","autoRotate","rates"] as const;
export type View = { lat: number; lon: number; z: number; cluster: boolean };
export type Controls = {
  read: () => View;
  reset: () => void;
  disk: () => import("./spaceView").Disk | undefined;
  present: () => void;
};

export function readView(params: URLSearchParams) {
  const fields = params.get("view")?.split(",");
  if (!fields || fields.length !== 4 || fields.some(v => !v.trim() || !Number.isFinite(Number(v)))) return;
  const [lat,lon,z,cluster] = fields.map(Number);
  if (Math.abs(lat)>66 || Math.abs(lon)>180 || z<2 || z>12 || ![0,1].includes(cluster)) return;
  return {lat,lon,z,cluster: !!cluster};
}

export function viewLink(url: URL, view: View, layers: GlobeLayers, id: string | null, time: string) {
  url.searchParams.delete("perf");
  url.searchParams.set("view",[view.lat.toFixed(4),view.lon.toFixed(4),view.z.toFixed(4),+view.cluster].join(","));
  url.searchParams.set("layers",layerKeys.map(k=>+layers[k]).join(""));
  for (const key of ["sun","moon","aurora"] as const) {
    if (layers[key] !== undefined) url.searchParams.set(key,String(+layers[key]));
  }
  url.searchParams.set("country",id || "global");
  url.searchParams.set("time",time);
  return url.href;
}

export function readLayers(value: string | null, fallback: GlobeLayers, params?:URLSearchParams) {
  const layers = {...fallback};
  if (value && /^[01]+$/.test(value) && value.length===layerKeys.length)
    layerKeys.forEach((k,i)=>{ layers[k]=value[i]==="1"; });
  for (const key of ["sun","moon","aurora"] as const) {
    const bit=params?.get(key);
    if (bit==="0" || bit==="1") layers[key]=bit==="1";
  }
  return layers;
}

export const bands = [
  ["≥90%", "#61e6bb"], ["70%–<90%", "#73bcff"], ["<70%", "#ffaf69"],
  ["无数据", "#91a0b6"], ["供给受限", "#686d79"],
] as const;
export function rateBand(ok: number, total: number, limited: boolean) {
  return limited ? 4 : !total ? 3 : ok/total>=.9 ? 0 : ok/total>=.7 ? 1 : 2;
}

export function particleCounts(heat: number[], mobile: boolean) {
  const weights = heat.map(n=>Math.min(64,Math.round(18*Math.log1p(Math.max(n,0)))));
  const scale = Math.min(1,(mobile?600:1500)/Math.max(1,weights.reduce((a,b)=>a+b,0)));
  return weights.map(w=>Math.floor(w*scale));
}
