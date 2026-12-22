import { useLayoutEffect, useState } from "react";
import { UiIcon } from "./components/UiIcon";
import type { LunarTour } from "./lunarTour";
import type { SolarSource } from "./sunDisc";

export type SkyProps = {
  tour: LunarTour; source: SolarSource;
  sun: boolean; moon: boolean; aurora?: string;
};

export function visibleBodies({sun,moon}:SkyProps) {
  return sun && moon ? "日月" : sun ? "太阳" : moon ? "月球" : "";
}

export function EarthConsole(props:SkyProps & {openGuide:()=>void}) {
  const {tour,aurora,openGuide}=props;
  const [real,setReal] = useState(tour.homeTarget === 1);
  const [time,setTime] = useState(() => Date.now());
  const [above,setAbove] = useState(false);
  const bodies=visibleBodies(props);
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
  return <aside className="space-view-caption" data-above={above || undefined} aria-label="地球观景">
      <div className="sky-home-title"><strong>地球</strong><span>当前</span></div>
      <time dateTime={iso}>{iso.slice(0,16).replace("T"," ")} UTC</time>
      {aurora && <span role="status" className="polar-status">{aurora}</span>}
      <div className="sky-home-actions">
        {bodies && <button className="earth-scale" type="button" aria-pressed={real}
          title={real ? "切换到放大展示" : "切换到真实比例"}
          onClick={() => {tour.setHomeRadius(real ? 5 : 1);setReal(!real);}}>
          <UiIcon name="refresh"/>{real ? "真实比例" : bodies+"半径 ×5"}
        </button>}
        <button className="sky-about" type="button" aria-haspopup="dialog" onClick={openGuide}>
          观测资料<UiIcon name="right"/>
        </button>
      </div>
      <span className="space-view-hint">点天体直飞 · 拖动环绕 · 滚轮或双指缩放</span>
    </aside>;
}
