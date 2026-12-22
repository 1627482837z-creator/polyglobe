import { useLayoutEffect, useRef, useState } from "react";
import { Ephemeris } from "./astronomy";
import { UiIcon } from "./components/UiIcon";
import { LunarFrame, phaseName } from "./lunarFrame";
import type { LunarReadout } from "./lunarTour";
import type { Body } from "./spaceFlight";
import { SolarArchive } from "./SolarArchive";
import type { SolarSource } from "./sunDisc";

const names = {earth:"地球",moon:"月球",sun:"太阳"};
const keys = ["earth","moon","sun"] as const;
const icon = {earth:"globe",moon:"moon",sun:"sun"} as const;
const km = new Intl.NumberFormat("zh-CN",{maximumFractionDigits:0});
type Props = {
  initial: Body; readout?: LunarReadout; source: SolarSource;
  visible: string; close: () => void; visit: (body: Body) => void;
};

// Freeze the reading at the displayed UTC, including a paused or accelerated
// demonstration. The card never advances the simulation or starts a timer.
function snapshot(s?: LunarReadout) {
  const utc=s?.utc ?? Date.now();
  const frame=new Ephemeris().update(utc);
  const lunar=new LunarFrame().update(utc,frame);
  return {
    utc:new Date(utc).toISOString(),live:s?.live ?? true,
    solar:frame.sun.length(),moon:frame.moon.length(),
    latitude:Math.asin(frame.sunEarthFixed.y)*180/Math.PI,
    fraction:lunar.illumination, angle:lunar.elongation,
    longitude:Math.atan2(lunar.earth.x,lunar.earth.z)*180/Math.PI,
    subEarthLat:Math.asin(lunar.earth.y)*180/Math.PI,
  };
}

function Facts({rows}:{rows:[string,string][]}) {
  return <dl className="guide-facts">{rows.map(([label,value])=>
    <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

function Link({url,label}:{url:string;label:string}) {
  return <a href={url} target="_blank" rel="noreferrer">{label} ↗</a>;
}

// Conventional waxing-right diagram. The illuminated area of an orthographic
// disk is the difference (or sum) of one semicircle and one semiellipse.
function Phase({angle,fraction}:{angle:number;fraction:number}) {
  const radius=32, rx=Math.abs(1-2*fraction)*radius;
  const edge=fraction>.5?1:0;
  return <svg viewBox="-40 -40 80 80" className="guide-phase" aria-hidden="true">
    <circle r="32" fill="#253140" stroke="#8599ae" strokeWidth=".6"/>
    <path transform={angle>180?"scale(-1 1)":undefined} fill="#dfe9f3"
      d={`M0 -32 A32 32 0 0 1 0 32 A${rx} 32 0 0 ${edge} 0 -32 Z`}/>
  </svg>;
}

export function SkyGuide({initial,readout,source,visible,close,visit}:Props) {
  const ref=useRef<HTMLDialogElement>(null);
  const [page,setPage]=useState(initial);
  const [at]=useState(()=>snapshot(readout));
  useLayoutEffect(()=>{
    const dialog=ref.current!;
    dialog.showModal();
    return ()=>dialog.close();
  },[]);
  useLayoutEffect(()=>{if(ref.current) ref.current.scrollTop=0;},[page]);
  const here=!readout ? "earth" : readout.view==="sun" ? "sun" :
    readout.view==="near" || readout.view==="far" ? "moon" : undefined;
  const lightSeconds=Math.round(at.solar/299792.458);
  const title=page==="earth" ? "太阳系 · 行星" : page==="moon" ? "地球的天然卫星" : "太阳系的中心恒星";
  const dismiss=()=>ref.current?.close();
  return <dialog ref={ref} className="sky-notes" aria-labelledby="sky-notes-title" data-body={page}
    onClose={e=>{if(!e.currentTarget.open)close();}} onKeyDown={e=>{if(e.key==="Escape")e.stopPropagation();}}
    onClick={e=>{if(e.target===e.currentTarget)dismiss();}}>
    <article>
      <header>
        <h2 id="sky-notes-title">观测资料</h2>
        <button type="button" aria-label="关闭观测资料" onClick={dismiss}><UiIcon name="close"/></button>
      </header>
      <div className="guide-tabs" role="group" aria-label="选择天体资料">
        {keys.map(k=><button key={k} type="button" data-guide={k} aria-pressed={page===k} onClick={()=>setPage(k)}>
          <UiIcon name={icon[k]}/>{names[k]}
        </button>)}
      </div>
      <div className="guide-heading">
        <div><span>{title}</span><strong>{names[page]}</strong></div>
        {page==="moon" ? <div className="guide-moon"><Phase angle={at.angle} fraction={at.fraction}/>
          <span>{phaseName(at.angle)} · {(at.fraction*100).toFixed(1)}%</span></div>
          : <UiIcon name={icon[page]}/>}
      </div>
      <p className="guide-stamp">{at.live?"观测时刻":"演示时刻"} · <time dateTime={at.utc}>{at.utc.slice(0,19).replace("T"," ")} UTC</time></p>
      {page==="earth" ? <>
        <Facts rows={[["自转周期","约 23.9 小时"],["公转周期","约 365.25 天"],
          ["太阳直射纬度",Math.abs(at.latitude).toFixed(2)+"° "+(at.latitude<0?"S":"N")],["地月距离",km.format(at.moon)+" km"]]}/>
        <h3>轻点天体即可出发</h3>
        <p>点月球或太阳飞往近景，点地球返航。飞行中点一下暂停，再点另一颗天体改飞。点当前天体可拉近，再点拉远。画面外的目标可从顶部选择。</p>
        <p>{visible ? "展示比例将"+visible+"半径放大 5 倍，切换到真实比例时位置不变。" : "日月环境图层均已关闭，仍可从顶部前往月球或太阳。"}飞行用时为视觉演示。</p>
        <h3>地球与星空</h3>
        <p>地表采用 NASA Blue Marble，云图来自 2002 年，夜灯来自 2016 年。日照和天体方位按 UTC 推算。</p>
        <p className="sky-credit"><Link url="https://science.nasa.gov/earth/facts/" label="NASA 地球资料"/> · 按亮度筛选的 <Link url="https://www.astronexus.com/projects/hyg" label="HYG 4.2 星表"/> 已校正岁差。亮度和颜色经过显示调整。<br/>David Nash / Astronomy Nexus · <Link url="https://creativecommons.org/licenses/by-sa/4.0/" label="CC BY-SA 4.0"/></p>
      </> : page==="moon" ? <>
        <Facts rows={[["地月距离",km.format(at.moon)+" km"],["平均半径","约 1,740 km"],["绕地公转","约 27.3 天"],["月相周期","约 29.5 天"]]}/>
        <h3>为什么总是同一面朝向地球？</h3>
        <p>月球绕地球一周，也恰好自转一周。月球背面同样会迎来日出。新月时，太阳主要照亮背面。</p>
        <h3>看懂月面</h3>
        <p>暗色的月海是古老熔岩填平的盆地，明亮的高地遍布撞击坑。上方月相图表示从地心看到的受光比例，亮面方向为示意，未模拟月食。</p>
        <p className="sky-credit">月面朝地点约为经度 {at.longitude.toFixed(2)}°、纬度 {at.subEarthLat.toFixed(2)}°。全景轨迹覆盖过去约一个恒星月。月色与高程分别取自 LROC 和 LOLA。</p>
        <p className="sky-credit"><Link url="https://science.nasa.gov/moon/facts/" label="NASA 月球资料"/> · <Link url="https://science.nasa.gov/moon/moon-phases/" label="月相"/> · <Link url="https://science.nasa.gov/svs/cgi-moon-kit/" label="LRO 月面与高程"/></p>
      </> : <>
        <Facts rows={[["日地距离",(at.solar/1e8).toFixed(4)+" 亿 km"],["日光到达地球",Math.floor(lightSeconds/60)+" 分 "+lightSeconds%60+" 秒"],["直径","约 140 万 km"],["光球温度","约 5,500 °C"]]}/>
        <h3>我们看到的是哪一层？</h3>
        <p>可见光中的日面叫光球。太阳没有固体表面，主要由氢和氦组成。核心温度约 1,500 万摄氏度，氢核聚变为太阳供能。</p>
        <h3>日面与日冕</h3>
        <p>{source==="unavailable"?"日面影像暂不可用，当前使用模拟日面。":"朝地一面参考 2014 年的日面影像。"}背面、日冕与日珥为模拟。展开下方档案可查看极紫外观测。</p>
        <SolarArchive source={source}/>
        <p className="sky-credit"><Link url="https://science.nasa.gov/sun/facts/" label="NASA 太阳资料"/> · 日地距离与光行时根据所示 UTC 近似推算。</p>
      </>}
      <footer>
        <button className="guide-visit" type="button" data-visit={page} onClick={()=>{
          dismiss();
          if (here!==page) visit(page);
        }}>{here===page?"继续观察"+names[page]:page==="earth"?"返回地球":"飞往"+names[page]}<UiIcon name="right"/></button>
      </footer>
    </article>
  </dialog>;
}
