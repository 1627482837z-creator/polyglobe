import { useState } from "react";
import type { SolarSource } from "./sunDisc";
import aia from "./sdo-aia171-2012.webp?url";

export function SolarArchive({source}: {source: SolarSource}) {
  const [opened, setOpened] = useState(false);
  const [failed, setFailed] = useState(false);
  return <details className="solar-archive" onToggle={e=>{if (e.currentTarget.open) setOpened(true);}}>
    <summary>{source==="hmi" ? "日面 · SDO/HMI 历史影像" : source==="unavailable"
      ? "日面 · 影像不可用，当前为模拟" : "太阳观测档案"} · 日珥模拟</summary>
    <div>
      <strong>太阳观测档案</strong>
      <p><a href="https://science.nasa.gov/svs/a-big-sunspot-from-solar-cycle-24/" target="_blank" rel="noreferrer">SDO/HMI 可见光</a> · 2014-10-20 至 26 日（UTC）历史序列，单帧时刻未核实。{source==="hmi" ? "朝地一面采用历史影像，背面为模拟。" : source==="unavailable" ? "影像加载失败，日面为模拟。" : "日面进入视野后按需加载。"}日冕与日珥为模拟。</p>
      {opened && !failed && <img src={aia} width="640" height="640" alt="SDO 极紫外伪彩日冕观测" onError={()=>setFailed(true)}/>}
      {failed && <p role="status">极紫外影像暂不可用</p>}
      <a href="https://svs.gsfc.nasa.gov/11072/" target="_blank" rel="noreferrer">SDO/AIA 171 Å · 极紫外伪彩</a>
      <span>2012-10-20 13:31 UTC · 非实时</span>
      <small>NASA’s Goddard Space Flight Center / SDO</small>
    </div>
  </details>;
}
