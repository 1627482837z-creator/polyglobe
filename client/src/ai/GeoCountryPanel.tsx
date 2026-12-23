/**
 * POLYGLOBE AI — 未覆盖频道国家的信息面板（点击陆地识别国家后显示）
 */
import { useEffect, useState } from "react";
import type { Admin1Payload } from "../geo";
import { loadAdmin1 } from "../geo";
import { AiBriefingBlock } from "./AiBriefing";

export type GeoCountryInfo = {
  code: string;
  name: string;
  nameEn: string;
  continent: string;
  area: number;
  lat: number;
  lon: number;
};

const CONTINENT_ZH: Record<string, string> = {
  Asia: "亚洲", Europe: "欧洲", Africa: "非洲", "North America": "北美洲",
  "South America": "南美洲", Oceania: "大洋洲", Antarctica: "南极洲",
  "Seven seas (open ocean)": "公海",
};

function fmtArea(km2: number): string {
  if (km2 >= 10000) return `${(km2 / 10000).toFixed(km2 >= 100000 ? 0 : 1)} 万 km²`;
  return `${Math.round(km2).toLocaleString("zh-CN")} km²`;
}

export function GeoCountryPanel({ info, onClose, onAskAI, onReset }: {
  info: GeoCountryInfo;
  onClose: () => void;
  onAskAI?: (prompt: string) => void;
  onReset?: () => void;
}) {
  const [admin1, setAdmin1] = useState<Admin1Payload | null>(null);
  useEffect(() => {
    let alive = true;
    setAdmin1(null);
    void loadAdmin1(info.code).then((p) => { if (alive) setAdmin1(p); });
    return () => { alive = false; };
  }, [info.code]);

  const provinces = admin1?.provinces ?? [];
  const sample = provinces.slice(0, 6).map((p) => p.name).join("、");

  return (
    <aside className="geo-card" role="dialog" aria-label={`${info.name} 地理信息`}>
      <header className="geo-card-head">
        <div>
          <h2>{info.name}</h2>
          <p className="geo-card-en">{info.nameEn} · {info.code}</p>
        </div>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭国家面板">✕</button>
      </header>
      <dl className="geo-card-stats">
        <div><dt>所属大洲</dt><dd>{CONTINENT_ZH[info.continent] ?? (info.continent || "—")}</dd></div>
        <div><dt>面积</dt><dd>{fmtArea(info.area)}</dd></div>
        <div><dt>中心坐标</dt><dd>{info.lat.toFixed(2)}°, {info.lon.toFixed(2)}°</dd></div>
        <div><dt>一级行政区</dt><dd>{admin1 ? (provinces.length ? `${provinces.length} 个` : "暂无数据") : "加载中…"}</dd></div>
      </dl>
      {provinces.length > 0 && (
        <p className="geo-card-provinces" title={provinces.map((p) => p.name).join("、")}>
          {sample}{provinces.length > 6 ? " 等" : ""}
        </p>
      )}
      <p className="geo-card-note">
        {info.code === "SGP" ? "新加坡频道位于东南亚频道聚合内，暂无独立频道。" : "该国家/地区暂无独立新闻频道。"}
        {" "}放大后可查看一级行政区边界与主要城市（Natural Earth 公共领域数据，仅作新闻地理示意）。
      </p>
      <AiBriefingBlock iso={info.code} compact />
      <div className="geo-card-actions">
        {onAskAI && (
          <button type="button" className="ai-btn ai-btn-primary" onClick={() => onAskAI(`检索与${info.name}相关的重要新闻，并说明对我们的影响`)}>
            让 AI 检索相关新闻
          </button>
        )}
        <button type="button" className="ai-btn" onClick={onReset}>返回全球视角</button>
      </div>
    </aside>
  );
}