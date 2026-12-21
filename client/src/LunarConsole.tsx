import { useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef } from "react";
import { SolarArchive } from "./SolarArchive";
import type { SolarSource } from "./sunDisc";
import { EarthConsole, type SkyProps } from "./EarthConsole";
import type { Destination } from "./spaceFlight";
import { UiIcon } from "./components/UiIcon";
import { phaseName } from "./lunarFrame";
import { phaseStops, span, speeds } from "./lunarTime";
import type { LunarReadout, LunarTour, LunarView } from "./lunarTour";
import "./lunar.css";
import "./spaceConsole.css";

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

const names:Record<Destination,string> = {
  home:"地球", sun:"太阳", near:"月球", far:"月球背面", orbit:"地月全景", earth:"回望地球",
};
function Time({s}:{s:LunarReadout}) {
  const stamp=new Date(s.utc).toISOString();
  return <span className="sky-time">{s.restoring ? "正在恢复当前时间" : <>
    <span data-live={s.live}>{s.live?"当前":"演示已暂停"}</span> <time dateTime={stamp}>{stamp.slice(0,10)} {stamp.slice(11,19)} UTC</time>
  </>}</span>;
}
// Chromium can omit click on the first tap after a long canvas
// drag. Accept one primary release inside the same control. The compatibility
// click must not toggle it back. Keyboard and assistive clicks have detail 0.
function FlightButton({onClick, ...props}: Omit<ComponentPropsWithoutRef<"button">,"onClick"> & {onClick:()=>void}) {
  const touch=useRef<{id:number; x:number; y:number} | null>(null);
  return <button {...props}
    onPointerDown={e=>{
      touch.current=e.pointerType==="touch" && e.isPrimary ?
        {id:e.pointerId,x:e.clientX,y:e.clientY} : null;
    }}
    onPointerCancel={()=>{touch.current=null;}}
    onPointerUp={e=>{
      const p=touch.current;
      if(!p || p.id!==e.pointerId || Math.hypot(e.clientX-p.x,e.clientY-p.y)>12) return;
      const b=e.currentTarget.getBoundingClientRect();
      if(e.clientX>=b.left && e.clientX<=b.right && e.clientY>=b.top && e.clientY<=b.bottom) onClick();
    }}
    onClick={e=>{
      if(!touch.current || e.detail===0) onClick();
      touch.current=null;
    }}
  />;
}
function Journey({s,tour}:{s:LunarReadout;tour:LunarTour}) {
  const stopped=s.flight==="held";
  const subject=s.view==="orbit"||s.view==="earth"?"地心":s.view==="sun"?"日心":s.view==="home"?"地心":"月心";
  const label=stopped?"继续飞行":"暂停飞行";
  return <section className="sky-flight" data-state={s.flight} aria-label="镜头飞行">
    <div className="sky-route">
      <div>
        <strong>{stopped?"已暂停":s.view==="home"?"返回地球":s.view==="earth"?"飞往回望视角":"飞向"+names[s.view]}</strong>
        <span>距{subject} {distance.format(s.range)} km</span>
      </div>
      <FlightButton type="button" className="sky-pause" aria-label={label}
        onClick={()=>stopped?tour.fly(s.view):tour.interrupt()}>
        <svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
          <path d={stopped ? "M5 2.8v14.4L17 10z":"M4 3h4v14H4zm8 0h4v14h-4z"}/>
        </svg>{stopped?"继续":"暂停"}
      </FlightButton>
    </div>
    <div className="sky-track" role="progressbar" aria-label="镜头过渡" aria-valuenow={Math.round(s.progress*100)}>
      <i style={{transform:"scaleX("+s.progress+")"}}/>
    </div>
    <div className="sky-foot"><Time s={s}/><span>{stopped?"拖动环顾":"镜头演示"}</span></div>
  </section>;
}
function SunView({s,tour,source}:{s:LunarReadout;tour:LunarTour;source:SolarSource}) {
  const back=s.solarFacing<-.995, front=s.solarFacing>.995;
  return <section className="sun-observer" aria-label="太阳观察">
    <aside className="sun-heading">
      <div className="sun-kicker">距日心 {distance.format(s.range)} km</div>
      <strong>太阳</strong>
      <span>{back?"背面 · 程序模拟":front?(source==="hmi"?"朝向地球 · 历史影像":"朝向地球 · 程序模拟"):"自由环绕 · 背面为模拟"}</span>
      <SolarArchive source={source}/>
      <Time s={s}/>
      {!s.live && <button type="button" className="sun-now" onClick={()=>{tour.time.reset(Date.now());tour.invalidate()}}>回到现在</button>}
    </aside>
    <div className="sun-look">
      <div role="group" aria-label="太阳视角">
        <button type="button" aria-pressed={front} onClick={()=>tour.rotateTo(0,performance.now())}>面向地球</button>
        <button type="button" aria-pressed={back} onClick={()=>tour.rotateTo(Math.PI,performance.now())}>背面模拟</button>
      </div>
      <small>拖动环绕 · 滚轮或捏合缩放</small>
    </div>
  </section>;
}

export default function SpaceConsole(props:SkyProps) {
  const {tour,source} = props;
  const [s,set] = useState<LunarReadout>();
  useLayoutEffect(()=>{
    tour.report = set;
    tour.invalidate();
    const escape=(e:KeyboardEvent)=>{
      if(e.key!=="Escape"||e.defaultPrevented||!tour.active)return;
      e.preventDefault();
      const info=document.querySelector<HTMLDetailsElement>(".globe-mount ~ .sky-tools details[open]");
      if(info){info.open=false;info.querySelector("summary")?.focus();return;}
      tour.fly("home");
    };
    document.addEventListener("keydown",escape);
    return ()=>{tour.report=undefined;document.removeEventListener("keydown",escape)};
  },[tour]);
  const here=!s||s.view==="home"?"home":s.view==="sun"?"sun":"near";
  const go=(mode:"home"|"near"|"sun")=>{
    if(mode===here&&s?.flight==="settled"){
      if(mode==="sun")tour.rotateTo(0,performance.now());
      else if(mode==="near")tour.select("near",performance.now());
      return;
    }
    tour.fly(mode);
  };
  return <div className="sky-tools" data-target={here}>
    <nav className="sky-destinations" aria-label="天体探索">
      <FlightButton type="button" data-flight="home" aria-pressed={here==="home"}
        aria-label={s?"返回地球":"地球"} onClick={()=>go("home")}>
        <UiIcon name={s?"left":"globe"}/><span>{s&&<span className="sky-back">返回</span>}地球</span>
      </FlightButton>
      <FlightButton type="button" data-flight="near" aria-label="探索月球" aria-pressed={here==="near"}
        onClick={()=>go("near")}><UiIcon name="moon"/>月球</FlightButton>
      <FlightButton type="button" data-flight="sun" aria-label="探索太阳" aria-pressed={here==="sun"}
        onClick={()=>go("sun")}><UiIcon name="sun"/>太阳</FlightButton>
    </nav>
    {!s && <EarthConsole {...props}/>}
    {s && (s.flight!=="settled" ? <Journey s={s} tour={tour}/> :
      s.view==="sun" ? <SunView s={s} tour={tour} source={source}/> :
      s.view!=="home" ? <LunarConsole s={s} tour={tour}/> : null)}
  </div>;
}

function LunarConsole({s,tour}:{s:LunarReadout;tour:LunarTour}) {
  const near = s.view === "near" || s.view === "far";
  const free = s.free && near;
  const stamp = new Date(s.utc).toISOString();
  const clock = tour.time;
  const act = (run:()=>void) => { run(); tour.invalidate(); };
  return <section className="lunar-ui" aria-label="月球探索">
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
