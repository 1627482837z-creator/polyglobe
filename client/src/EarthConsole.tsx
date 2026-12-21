import { useLayoutEffect, useRef, useState } from "react";
import { UiIcon } from "./components/UiIcon";
import type { LunarTour } from "./lunarTour";
import { SolarArchive } from "./SolarArchive";
import type { SolarSource } from "./sunDisc";

export type SkyProps = {
  tour: LunarTour; source: SolarSource;
  sun: boolean; moon: boolean; aurora?: string;
};

export function EarthConsole({tour,source,sun,moon,aurora}:SkyProps) {
  const notes = useRef<HTMLDialogElement>(null);
  const [real,setReal] = useState(tour.homeTarget === 1);
  const [time,setTime] = useState(() => Date.now());
  const [above,setAbove] = useState(false);
  const bodies = sun && moon ? "日月" : sun ? "太阳" : moon ? "月球" : "";
  useLayoutEffect(() => {
    let minute = -1, top = false;
    // Share the scene's UTC sample. A stationary sky needs no separate UI clock.
    tour.reportHome = (wall, next) => {
      if (Math.floor(wall/60000)!==minute) {
        minute = Math.floor(wall/60000);
        setTime(wall);
      }
      if (next!==top) { top=next; setAbove(next); }
    };
    tour.invalidate();
    return () => { tour.reportHome=undefined; };
  },[tour]);
  const iso = new Date(time).toISOString();
  return <>
    <aside className="space-view-caption" data-above={above || undefined} aria-label="地球观景">
      <div className="sky-home-title"><strong>地球</strong><span>当前</span></div>
      <time dateTime={iso}>{iso.slice(0,16).replace("T"," ")} UTC</time>
      {aurora && <span role="status" className="polar-status">{aurora}</span>}
      <div className="sky-home-actions">
        {bodies && <button className="earth-scale" type="button" aria-pressed={real}
          title={real ? "切换到放大展示" : "切换到真实比例"}
          onClick={() => {tour.setHomeRadius(real ? 5 : 1);setReal(!real);}}>
          <UiIcon name="refresh"/>{real ? "真实比例" : bodies+"半径 ×5"}
        </button>}
        <button className="sky-about" type="button" aria-haspopup="dialog" onClick={()=>notes.current?.showModal()}>
          观测资料<UiIcon name="right"/>
        </button>
      </div>
      <span className="space-view-hint">拖动环绕 · 滚轮或双指缩放 · Esc 退出</span>
    </aside>
    <dialog ref={notes} className="sky-notes" aria-labelledby="sky-notes-title"
      onKeyDown={e=>{if(e.key==="Escape")e.stopPropagation();}}
      onClick={e=>{if(e.target===e.currentTarget)e.currentTarget.close();}}>
      <article>
        <header>
          <h2 id="sky-notes-title">观测资料</h2>
          <button type="button" aria-label="关闭观测资料" onClick={()=>notes.current?.close()}><UiIcon name="close"/></button>
        </header>
        <h3>地球与天空</h3>
        <p>地球采用 NASA Blue Marble、2002 年历史云图和 2016 年夜灯。日照与日月方位按设备的 UTC 时间推算。拖动可环绕地球，画面外的天体可从顶部直接前往。</p>
        <p>{bodies ? "展示模式将"+bodies+"半径放大 5 倍，便于辨认。切换到真实比例后，天体位置不变。"
          : "日月环境图层均已关闭。仍可从顶部前往月球或太阳。"}飞行时间为镜头演示，不用于预测日食或月食。</p>
        <h3>恒星</h3>
        <p>星位、视星等和色指数来自 <a href="https://www.astronexus.com/projects/hyg" target="_blank" rel="noreferrer">HYG 4.2 星表</a>。按亮度筛选并压缩，已校正岁差。亮度和颜色经过显示调整。</p>
        <p className="sky-credit">David Nash / Astronomy Nexus · <a href="https://creativecommons.org/licenses/by-sa/4.0/" target="_blank" rel="noreferrer">CC BY-SA 4.0</a></p>
        <h3>月球与太阳</h3>
        <p>月面与地形来自 <a href="https://science.nasa.gov/svs/cgi-moon-kit/" target="_blank" rel="noreferrer">NASA LRO</a>。进入月球视角可演示公转或回望地球。日面影像采自历史观测，太阳背面、日冕与日珥为模拟。</p>
        <SolarArchive source={source}/>
      </article>
    </dialog>
  </>;
}
