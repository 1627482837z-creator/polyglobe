import { useLayoutEffect, useState } from "react";
import { UiIcon } from "./components/UiIcon";
import { phaseName } from "./lunarFrame";
import { phaseStops, span, speeds } from "./lunarTime";
import type { LunarReadout, LunarTour, LunarView } from "./lunarTour";
import "./lunar.css";

const views: [LunarView,string][] = [
  ["near","月球正面"], ["far","月球背面"], ["orbit","地月全景"], ["earth","回望地球"],
];
const sources = {
  loading:"正在加载月面", mapped:"NASA LRO · LROC / LOLA",
  "no-relief":"LROC 月面 · 地形不可用", preview:"LRO 低清月面 · 高清不可用",
  model:"月面影像不可用 · 模拟球体",
};
const pct = (n: number) => (n*100).toFixed(1)+"%";
const distance = new Intl.NumberFormat("zh-CN",{maximumFractionDigits:0});

export function LunarConsole({tour,onExit}: {tour:LunarTour; onExit?:()=>void}) {
  const [s,set] = useState<LunarReadout>();
  useLayoutEffect(()=>{
    tour.report = set;
    tour.invalidate();
    return ()=>{ tour.report = undefined; };
  },[tour]);
  if (!s) return null;
  const near = s.view === "near" || s.view === "far";
  const free = s.free && near;
  const stamp = new Date(s.utc).toISOString();
  const clock = tour.time;
  const act = (run:()=>void) => { run(); tour.invalidate(); };
  return <section className="lunar-ui" aria-label="月球探索">
    <button type="button" className="lunar-return" onClick={onExit}>
      <UiIcon name="left"/>返回地球
    </button>
    <nav className="lunar-views" aria-label="地月视角">
      {views.map(([id,label])=><button type="button" key={id} aria-pressed={s.view===id && !free}
        onClick={()=>tour.select(id,performance.now())}>{label}</button>)}
    </nav>
    <div className="lunar-heading">
      <span className="lunar-kicker">{near ? "月球" : s.view === "orbit" ? "地月系统" : "地球"} · {distance.format(s.distance)} km</span>
      <strong>{free ? "自由环绕" : s.view === "earth" ? (s.free ? "地球环绕" : "从月球看地球") :
        s.view === "orbit" ? "月球公转" : s.view === "far" ? "月球背面" : phaseName(s.elongation)}</strong>
      <span>{s.view==="near" && !free ? "地心照明率 " : "地心月相 · "+phaseName(s.elongation)+" "}{pct(s.illumination)}</span>
      {near && (free || s.view==="far") && <span>此视角受光 {pct(s.visibleFraction)}</span>}
      {s.view==="orbit" && <button type="button" className="lunar-scale" aria-pressed={s.realScale}
        onClick={()=>act(()=>{tour.realScale=!s.realScale;})}>
        {s.realScale ? "真实比例" : "地月半径 ×12"} <UiIcon name="refresh"/>
      </button>}
      <details className="lunar-info" onKeyDown={e=>{
        if (e.key==="Escape" && e.currentTarget.open) {
          e.preventDefault();
          e.currentTarget.open=false;
          e.currentTarget.querySelector("summary")?.focus();
        }
      }}>
        <summary>{s.view==="earth" ? "NASA · 历史云图与夜灯" :
          s.view==="orbit" && s.source==="mapped" ? "NASA LRO · 轨道推算" : sources[s.source]}</summary>
        <div>
          <b>观测说明</b>
          <p>按 UTC 近似计算地月位置和月相。地心照明率描述从地球看到的月面，不随镜头改变。未模拟月食。</p>
          <p>月面朝地点为经度 {s.longitude.toFixed(2)}°、纬度 {s.latitude.toFixed(2)}°。同步自转与轨道速度差形成天平动。</p>
          <p>月面来自 <a href="https://science.nasa.gov/svs/cgi-moon-kit/" target="_blank" rel="noreferrer">NASA CGI Moon Kit</a>。地球使用 2002 年云图和 2016 年夜灯。日面采用历史影像或程序模拟。</p>
          <p>轨迹显示过去约一个恒星月的位置。全景可切换真实比例。回望地球使用月球方向的长焦视角。</p>
        </div>
      </details>
    </div>
    <div className="lunar-transport" role="group" aria-label="公转时间">
      <div className="lunar-clock">
        <span data-live={s.live}>{s.live ? "当前" : s.playing ? "演示" : "演示已暂停"}</span>
        <time dateTime={stamp}>{stamp.slice(0,10)} {stamp.slice(11,19)} UTC</time>
        <button type="button" className="lunar-now" disabled={s.live} onClick={()=>act(()=>clock.reset(Date.now()))}>回到现在</button>
      </div>
      <div className="lunar-playback">
        <button type="button" className="lunar-play" aria-label={s.playing ? "暂停公转" : "播放公转"}
          onClick={()=>act(()=>clock.toggle(Date.now(),performance.now()))}>
          <svg viewBox="0 0 20 20" width="17" height="17" fill="currentColor" aria-hidden="true">
            <path d={s.playing ? "M4 3h4v14H4zm8 0h4v14h-4z" : "M5 2.8v14.4L17 10z"}/>
          </svg>
        </button>
        <input aria-label="模拟日期" type="range" min="0" max={span} step=".001"
          value={s.live ? 0 : s.offset} aria-valuetext={stamp.slice(0,16).replace("T"," ")+" UTC"}
          onChange={e=>{clock.seek(e.currentTarget.valueAsNumber,performance.now());tour.invalidate();}} />
        <select aria-label="公转演示速度" value={s.speed}
          onChange={e=>{clock.rate(+e.currentTarget.value,Date.now(),performance.now());tour.invalidate();}}>
          {speeds.map(v=><option key={v} value={v}>{v<24 ? v+" 小时" : v/24+" 天"} / 秒</option>)}
        </select>
      </div>
      <div className="lunar-phases" role="group" aria-label="跳到月相">
        {phaseStops.map((name,i)=><button type="button" key={name}
          onClick={()=>act(()=>clock.phase(i,performance.now()))}>
          <i aria-hidden="true"/>{name}
        </button>)}
      </div>
    </div>
    <small className="lunar-help">拖动环绕 · 滚轮或捏合缩放 · 选择视角复位</small>
  </section>;
}
