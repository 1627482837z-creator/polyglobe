import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  fetchGlobeData,
  fetchIssPosition,
  markChannelRead,
  normalizeUrl,
  refreshNews,
  translateTitles,
  type Channel,
  type GlobeData,
  type IssPosition,
  type NewsItem,
} from "./api";
import Globe, { type GlobeLayers } from "./Globe";
import { GlassButton, GlassCard } from "./components/liquid-glass/index";

// ---------- localStorage 键名（必须与原项目一致）----------
const LS_THEME = "pg-theme";
const LS_PREFS = "pg-prefs";
const LS_SEARCH_HISTORY = "pg-search-history";
const LS_SCROLL = "pg-scroll";

const LANGS: { code: string; name: string }[] = [
  { code: "orig", name: "原文" },
  { code: "zh-Hans", name: "简体中文" },
  { code: "en", name: "English" },
  { code: "ja", name: "日本語" },
  { code: "ko", name: "한국어" },
  { code: "es", name: "Español" },
  { code: "fr", name: "Français" },
  { code: "de", name: "Deutsch" },
  { code: "it", name: "Italiano" },
  { code: "pt", name: "Português" },
  { code: "ru", name: "Русский" },
  { code: "ar", name: "العربية" },
  { code: "tr", name: "Türkçe" },
  { code: "th", name: "ไทย" },
  { code: "vi", name: "Tiếng Việt" },
  { code: "id", name: "Bahasa Indonesia" },
  { code: "pl", name: "Polski" },
  { code: "uk", name: "Українська" },
];

// ---------- 语言 → 该语言国家的频道 ----------
// 选翻译语言时，页面同步切换到该语言国家的头条（详情卡）。
// 一对多时取最具代表性的一个：en→美国，pt→巴西（无葡萄牙频道），ar→沙特。
const LANG_TO_CHANNEL: Record<string, string> = {
  "zh-Hans": "cn",
  en: "us",
  ja: "jp",
  ko: "kr",
  es: "es",
  fr: "fr",
  de: "de",
  it: "it",
  pt: "br",
  ru: "ru",
  ar: "sa",
  tr: "tr",
  th: "th",
  vi: "vn",
  id: "id",
  pl: "pl",
  uk: "ua",
};

type Prefs = {
  layers: GlobeLayers;
  rotationSpeed: number;
  autoBroadcast: boolean;
  targetLang: string;
  selectedId: string | null;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
};

const DEFAULT_PREFS: Prefs = {
  layers: { markers: true, labels: true, arcs: true, iss: true, autoRotate: true },
  rotationSpeed: 1,
  autoBroadcast: true,
  targetLang: "orig",
  selectedId: "global",
  leftCollapsed: false,
  rightCollapsed: false,
};

function loadPrefs(): Prefs {
  try {
    const raw = localStorage.getItem(LS_PREFS);
    if (!raw) return DEFAULT_PREFS;
    return { ...DEFAULT_PREFS, ...JSON.parse(raw), layers: { ...DEFAULT_PREFS.layers, ...(JSON.parse(raw).layers ?? {}) } };
  } catch {
    return DEFAULT_PREFS;
  }
}

function loadTheme(): "dark" | "light" {
  const saved = localStorage.getItem(LS_THEME);
  if (saved === "light" || saved === "dark") return saved;
  return window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

// ---------- globe 数据：带 since 增量轮询 ----------
let cachedVersion = "";
let cachedData: Extract<GlobeData, { unchanged: false }> | null = null;

async function fetchGlobeCached(): Promise<Extract<GlobeData, { unchanged: false }>> {
  const data = await fetchGlobeData(cachedVersion || undefined);
  if (data.unchanged) {
    if (!cachedData) throw new Error("无缓存数据");
    return cachedData;
  }
  cachedData = data;
  cachedVersion = data.version;
  return data;
}

function fmtTime(iso: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleString("zh-CN", { hour12: false });
}

export default function App() {
  const queryClient = useQueryClient();
  const [theme, setTheme] = useState<"dark" | "light">(loadTheme);
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs);
  const [focus, setFocus] = useState<{ id: string; nonce: number } | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  // 打开详情卡瞬间拍下的未读新内容快照：逐条“新”标记按它渲染，
  // 这样打开卡片清除频道级标记后，本次阅读仍能看到是哪几条是新的。
  const [detailNewUrls, setDetailNewUrls] = useState<Set<string>>(new Set());
  const [broadcastIdx, setBroadcastIdx] = useState(0);
  const [query, setQuery] = useState("");
  const [searchHistory, setSearchHistory] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(LS_SEARCH_HISTORY) ?? "[]");
    } catch {
      return [];
    }
  });
  const [clearedNew, setClearedNew] = useState<Set<string>>(new Set());
  const [toast, setToast] = useState("");
  const [mobileLeftOpen, setMobileLeftOpen] = useState(false);
  const [mobileRightOpen, setMobileRightOpen] = useState(false);
  const leftListRef = useRef<HTMLDivElement>(null);
  const rightStreamRef = useRef<HTMLDivElement>(null);
  const toastTimer = useRef<number | undefined>(undefined);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(""), 3500);
  }, []);

  // ---------- 主题 ----------
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem(LS_THEME, theme);
    // 主题切换后通知液态玻璃重测：引擎按最近的不透明背景色（回落到
    // color-scheme）决定玻璃明暗，只改 data-theme 不会触发它重采样；
    // glass-measure 是引擎留给宿主的公开钩子（见 glass-layer.tsx 注释）。
    document.querySelectorAll("[data-glass-host]").forEach((el) => {
      el.dispatchEvent(new Event("glass-measure"));
    });
  }, [theme]);

  // ---------- 个人设置自动保存 ----------
  useEffect(() => {
    localStorage.setItem(LS_PREFS, JSON.stringify(prefs));
  }, [prefs]);

  const updatePrefs = useCallback((patch: Partial<Prefs>) => {
    setPrefs((p) => ({ ...p, ...patch }));
  }, []);
  const updateLayers = useCallback((patch: Partial<GlobeLayers>) => {
    setPrefs((p) => ({ ...p, layers: { ...p.layers, ...patch } }));
  }, []);

  // ---------- 数据 ----------
  const globeQuery = useQuery({
    queryKey: ["globe"],
    queryFn: fetchGlobeCached,
    refetchInterval: 5 * 60 * 1000, // 5 分钟增量轮询
  });
  const data = globeQuery.data;
  const channels: Channel[] = data?.channels ?? [];

  const issQuery = useQuery({
    queryKey: ["iss"],
    queryFn: fetchIssPosition,
    refetchInterval: 10_000, // ISS 每 10 秒
    retry: 1,
  });
  const iss: IssPosition | undefined = issQuery.data;

  // ---------- 滚动位置记忆 ----------
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(LS_SCROLL) ?? "{}") as {
        left?: number;
        right?: number;
      };
      if (leftListRef.current && saved.left) leftListRef.current.scrollTop = saved.left;
      if (rightStreamRef.current && saved.right) rightStreamRef.current.scrollTop = saved.right;
    } catch {
      /* ignore */
    }
  }, [data?.version]);

  const saveScroll = useCallback(() => {
    localStorage.setItem(
      LS_SCROLL,
      JSON.stringify({
        left: leftListRef.current?.scrollTop ?? 0,
        right: rightStreamRef.current?.scrollTop ?? 0,
        selectedId: prefs.selectedId,
        detailOpen: detailId !== null,
      }),
    );
  }, [prefs.selectedId, detailId]);

  // ---------- 播报轮换（9 秒一切换国家） ----------
  useEffect(() => {
    if (!prefs.autoBroadcast || channels.length === 0) return;
    const t = window.setInterval(() => {
      setBroadcastIdx((i) => (i + 1) % channels.length);
    }, 9000);
    return () => window.clearInterval(t);
  }, [prefs.autoBroadcast, channels.length]);
  const broadcastChannel = channels[broadcastIdx % Math.max(channels.length, 1)];

  // ---------- 选择国家：只选中 + 转过去，不开详情卡 ----------
  const selectChannel = useCallback((id: string) => {
    updatePrefs({ selectedId: id });
    setFocus({ id, nonce: Date.now() });
  }, [updatePrefs]);

  // ---------- 打开详情卡：阅读后清除 NEW 标记 ----------
  const openDetail = useCallback(
    async (id: string) => {
      // 先拍下打开瞬间的未读新内容快照，供详情卡逐条标“新”
      const ch = channels.find((c) => c.id === id);
      setDetailNewUrls(new Set(ch?.newUrls ?? []));
      setDetailId(id);
      updatePrefs({ selectedId: id });
      setFocus({ id, nonce: Date.now() });
      try {
        await markChannelRead(id);
        setClearedNew((s) => new Set(s).add(id));
      } catch {
        /* 标记清除失败不阻塞阅读 */
      }
    },
    [channels, updatePrefs],
  );

  // 关闭详情卡（同时丢弃本次阅读的新内容快照）
  const closeDetail = useCallback(() => {
    setDetailId(null);
    setDetailNewUrls(new Set());
  }, []);

  // ---------- 切换翻译语言：同步切到该语言国家的头条 ----------
  const handleLanguageChange = useCallback(
    (lang: string) => {
      updatePrefs({ targetLang: lang });
      if (lang === "orig") return;
      const channelId = LANG_TO_CHANNEL[lang];
      if (!channelId) return;
      if (!channels.some((c) => c.id === channelId)) return;
      void openDetail(channelId);
    },
    [channels, openDetail, updatePrefs],
  );

  // Esc 关闭详情卡
  useEffect(() => {
    if (!detailId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeDetail();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [detailId, closeDetail]);

  // ---------- 立即刷新 ----------
  const handleRefresh = useCallback(async () => {
    showToast("正在刷新新闻…");
    try {
      const r = await refreshNews();
      cachedVersion = "";
      await queryClient.invalidateQueries({ queryKey: ["globe"] });
      showToast(
        r.failed.length > 0
          ? `刷新完成：${r.updated.length} 个频道成功，${r.failed.length} 个失败（${r.failed.map((f) => f.id).join(", ")}）`
          : `刷新完成：${r.updated.length} 个频道已更新`,
      );
    } catch (err) {
      showToast(`刷新失败：${(err as Error).message}`);
    }
  }, [queryClient, showToast]);

  // ---------- 搜索 ----------
  const commitSearch = useCallback(() => {
    const q = query.trim();
    if (!q) return;
    setSearchHistory((h) => {
      const next = [q, ...h.filter((x) => x !== q)].slice(0, 12);
      localStorage.setItem(LS_SEARCH_HISTORY, JSON.stringify(next));
      return next;
    });
  }, [query]);

  const filteredChannels = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return channels;
    return channels.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.en.toLowerCase().includes(q) ||
        c.items.some((it) => it.title.toLowerCase().includes(q)),
    );
  }, [channels, query]);

  const selectedChannel = channels.find((c) => c.id === prefs.selectedId) ?? channels[0];
  const detailChannel = channels.find((c) => c.id === detailId) ?? null;
  const globalChannel = channels.find((c) => c.id === "global");

  // ---------- 翻译 ----------
  const targetLang = prefs.targetLang;
  const translateItems = useCallback(
    (items: NewsItem[], channelId: string, lang: string) =>
      items.map((it) => ({
        channelId,
        url: it.url,
        title: it.title,
        sourceLang: lang,
      })),
    [],
  );
  const [translations, setTranslations] = useState<Record<string, string>>({});
  const [translateFailed, setTranslateFailed] = useState(false);

  // 翻译当前可见的三个区域：全球流 + 播报频道 + 详情卡
  const visibleForTranslate = useMemo(() => {
    if (targetLang === "orig") return [];
    const list: { channelId: string; url: string; title: string; sourceLang: string }[] = [];
    if (globalChannel) list.push(...translateItems(globalChannel.items, "global", globalChannel.lang));
    if (broadcastChannel && broadcastChannel.id !== "global")
      list.push(...translateItems(broadcastChannel.items, broadcastChannel.id, broadcastChannel.lang));
    if (detailChannel)
      list.push(...translateItems(detailChannel.items, detailChannel.id, detailChannel.lang));
    const seen = new Set<string>();
    return list.filter((it) => (seen.has(it.url) ? false : (seen.add(it.url), true)));
  }, [targetLang, globalChannel, broadcastChannel, detailChannel, translateItems]);

  useEffect(() => {
    if (targetLang === "orig" || visibleForTranslate.length === 0) {
      setTranslations({});
      setTranslateFailed(false);
      return;
    }
    let cancelled = false;
    translateTitles(visibleForTranslate, targetLang)
      .then((r) => {
        if (cancelled) return;
        const m: Record<string, string> = {};
        for (const res of r.results) m[res.url] = res.translated;
        setTranslations(m);
        setTranslateFailed(r.results.some((x) => !x.ok));
      })
      .catch(() => {
        if (!cancelled) {
          setTranslations({});
          setTranslateFailed(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [targetLang, visibleForTranslate]);

  const showTitle = useCallback(
    (it: NewsItem) => (targetLang === "orig" ? it.title : (translations[it.url] ?? it.title)),
    [targetLang, translations],
  );

  // ---------- 全球流点击：定位国家并直接打开详情卡 ----------
  const openGlobalItem = useCallback(
    (item: NewsItem) => {
      // 同一条新闻若出现在某国频道里，就定位到那个国家；否则打开全球综合
      const owner = channels.find(
        (c) => c.id !== "global" && c.items.some((i) => i.url === item.url),
      );
      openDetail(owner ? owner.id : "global");
    },
    [channels, openDetail],
  );

  // ---------- 清除记忆 ----------
  const clearMemory = useCallback(() => {
    localStorage.removeItem(LS_PREFS);
    localStorage.removeItem(LS_SEARCH_HISTORY);
    localStorage.removeItem(LS_SCROLL);
    setPrefs(DEFAULT_PREFS);
    setSearchHistory([]);
    setClearedNew(new Set());
    showToast("已清除记忆并恢复默认设置（主题保留）");
  }, [showToast]);

  const effectiveHasNew = useCallback(
    (c: Channel) => c.hasNew && !clearedNew.has(c.id),
    [clearedNew],
  );

  // 频道级 NEW 徽章：多条未读时显示条数（NEW ×3），1 条时仍只显示 NEW
  const newBadge = useCallback(
    (c: Channel) =>
      effectiveHasNew(c) ? (
        <span className="badge-new">
          NEW{c.newCount > 1 ? ` ×${c.newCount}` : ""}
        </span>
      ) : null,
    [effectiveHasNew],
  );

  const globeChannels = useMemo(
    () =>
      channels.map((c) => ({
        id: c.id,
        name: c.name,
        lat: c.lat,
        lon: c.lon,
        hasNew: effectiveHasNew(c),
      })),
    [channels, effectiveHasNew],
  );

  const issPos =
    iss && iss.available ? { lat: iss.lat, lon: iss.lon } : null;

  const totalItems = channels.reduce((n, c) => n + c.items.length, 0);

  return (
    <div className="app">
      {/* ---------- 顶栏（液态玻璃） ---------- */}
      <GlassCard className="topbar rounded-[14px]" role="banner">
        <div className="brand">
          <button className="icon-btn mobile-only" onClick={() => setMobileLeftOpen((v) => !v)} aria-label="频道栏">
            ☰
          </button>
          <span className="brand-title">POLYGLOBE 3D <span className="brand-sub">· 情报图层</span></span>
          <span className="brand-meta">
            {data ? `${channels.length} 个频道 · ${totalItems} 条头条` : "加载中…"}
            {data?.asOf ? ` · 更新于 ${fmtTime(data.asOf)}` : ""}
          </span>
        </div>
        <div className="topbar-actions">
          <span className="iss-chip" title={iss && iss.available ? `高度 ${iss.altKm} km · 速度 ${iss.velKmS} km/s` : iss && !iss.available ? iss.reason : ""}>
            🛰 ISS{" "}
            {iss && iss.available
              ? `${iss.lat.toFixed(2)}°, ${iss.lon.toFixed(2)}° · ${iss.altKm} km`
              : "位置暂不可用"}
          </span>
          <select
            className="control"
            value={targetLang}
            onChange={(e) => handleLanguageChange(e.target.value)}
            aria-label="翻译语言"
            title="翻译标题语言，同时切换到该语言国家的头条"
          >
            {LANGS.map((l) => (
              <option key={l.code} value={l.code}>
                {l.code === "orig" ? "原文" : `译：${l.name}`}
              </option>
            ))}
          </select>
          <GlassButton onClick={handleRefresh}>↻ 立即刷新</GlassButton>
          <GlassButton
            onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
            aria-label="切换主题"
          >
            {theme === "dark" ? "☀ 浅色" : "🌙 深色"}
          </GlassButton>
          <button className="icon-btn mobile-only" onClick={() => setMobileRightOpen((v) => !v)} aria-label="头条流">
            ☰
          </button>
        </div>
      </GlassCard>

      {translateFailed && targetLang !== "orig" && (
        <div className="notice">翻译服务暂不可用（免费额度不足或接口失败），当前显示原文。可配置 TRANSLATION_API_KEY 走 LLM 翻译。</div>
      )}

      <div className="main">
        {/* ---------- 左栏：图层 + 频道（液态玻璃） ---------- */}
        <GlassCard className={`sidebar left rounded-[14px] ${prefs.leftCollapsed ? "collapsed" : ""} ${mobileLeftOpen ? "mobile-open" : ""}`} role="complementary" aria-label="频道与图层">
          <div className="sidebar-head">
            <span>频道与图层</span>
            <button className="icon-btn" onClick={() => updatePrefs({ leftCollapsed: !prefs.leftCollapsed })} aria-label="收起侧栏">
              {prefs.leftCollapsed ? "›" : "‹"}
            </button>
          </div>
          {!prefs.leftCollapsed && (
            <>
              <div className="search-box">
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") commitSearch();
                  }}
                  placeholder="搜索国家或头条…"
                  aria-label="搜索"
                />
                <button className="btn small" onClick={commitSearch}>搜索</button>
              </div>
              {searchHistory.length > 0 && (
                <div className="history">
                  {searchHistory.map((h) => (
                    <button key={h} className="chip" onClick={() => setQuery(h)}>
                      {h}
                    </button>
                  ))}
                  <button
                    className="chip danger"
                    onClick={() => {
                      setSearchHistory([]);
                      localStorage.removeItem(LS_SEARCH_HISTORY);
                    }}
                  >
                    清除历史
                  </button>
                </div>
              )}
              <div className="layers">
                {(
                  [
                    ["markers", "国家标记"],
                    ["labels", "国家标签"],
                    ["arcs", "弧线"],
                    ["iss", "ISS 标记"],
                    ["autoRotate", "自动旋转"],
                  ] as [keyof GlobeLayers, string][]
                ).map(([key, label]) => (
                  <label key={key} className="toggle">
                    <input
                      type="checkbox"
                      checked={prefs.layers[key]}
                      onChange={(e) => updateLayers({ [key]: e.target.checked })}
                    />
                    {label}
                  </label>
                ))}
                <label className="toggle">
                  <input
                    type="checkbox"
                    checked={prefs.autoBroadcast}
                    onChange={(e) => updatePrefs({ autoBroadcast: e.target.checked })}
                  />
                  自动播报（9 秒）
                </label>
                <label className="toggle">
                  <span>转速</span>
                  <select
                    value={prefs.rotationSpeed}
                    onChange={(e) => updatePrefs({ rotationSpeed: Number(e.target.value) })}
                  >
                    <option value={0.5}>0.5×</option>
                    <option value={1}>1×</option>
                    <option value={2}>2×</option>
                  </select>
                </label>
              </div>
              <div className="channel-list" ref={leftListRef} onScroll={saveScroll}>
                {globeQuery.isLoading && <div className="empty">正在拉取新闻…</div>}
                {globeQuery.isError && (
                  <div className="empty">
                    新闻加载失败：{(globeQuery.error as Error).message}
                    <button className="btn small" onClick={() => queryClient.invalidateQueries({ queryKey: ["globe"] })}>
                      重试
                    </button>
                  </div>
                )}
                {filteredChannels.map((c) => (
                  <div
                    key={c.id}
                    className={`channel-row ${prefs.selectedId === c.id ? "selected" : ""}`}
                    onClick={() => selectChannel(c.id)}
                  >
                    <span className="channel-name">{c.name}</span>
                    {newBadge(c)}
                    <span className="channel-count">{c.items.length}</span>
                    <button
                      className="btn small"
                      onClick={(e) => {
                        e.stopPropagation();
                        openDetail(c.id);
                      }}
                    >
                      查看头条
                    </button>
                  </div>
                ))}
                {filteredChannels.length === 0 && !globeQuery.isLoading && (
                  <div className="empty">没有匹配的频道</div>
                )}
              </div>
              <div className="sidebar-foot">
                <span>记忆与恢复</span>
                <button className="btn small" onClick={clearMemory}>
                  清除记忆并恢复默认设置
                </button>
              </div>
            </>
          )}
        </GlassCard>

        {/* ---------- 舞台：3D 地球 ---------- */}
        <main className="stage">
          <Globe
            channels={globeChannels}
            selectedId={prefs.selectedId}
            focus={focus}
            layers={prefs.layers}
            iss={issPos}
            rotationSpeed={prefs.rotationSpeed}
            detailOpen={detailId !== null}
            // 点地球上的国家（标记或标签）：选中 + 转到居中 + 直接打开头条详情卡
            onSelect={openDetail}
            // 点中空白球面：回到全球综合总览，空闲后恢复自动旋转
            onEmptyClick={() => selectChannel("global")}
          />
          <div className="hud">
            {selectedChannel ? (
              <>
                <strong>{selectedChannel.name}</strong>
                <span> · {selectedChannel.items.length} 条头条</span>
                {effectiveHasNew(selectedChannel) && <span className="badge-new">NEW</span>}
                <span className="hud-hint">拖动旋转 · 滚轮/捏合缩放 · 点击国家打开头条</span>
              </>
            ) : (
              <span>拖动地球查看各国头条</span>
            )}
          </div>
        </main>

        {/* ---------- 右栏：全球头条流（液态玻璃） ---------- */}
        <GlassCard className={`sidebar right rounded-[14px] ${prefs.rightCollapsed ? "collapsed" : ""} ${mobileRightOpen ? "mobile-open" : ""}`} role="complementary" aria-label="全球头条流">
          <div className="sidebar-head">
            <span>全球头条流</span>
            <button className="icon-btn" onClick={() => updatePrefs({ rightCollapsed: !prefs.rightCollapsed })} aria-label="收起侧栏">
              {prefs.rightCollapsed ? "‹" : "›"}
            </button>
          </div>
          {!prefs.rightCollapsed && (
            <div className="stream" ref={rightStreamRef} onScroll={saveScroll}>
              {globalChannel?.items.map((it) => (
                <article key={it.url} className="stream-item" onClick={() => openGlobalItem(it)}>
                  <div className="stream-rank">{it.rank}</div>
                  <div className="stream-body">
                    <div className="stream-title">{showTitle(it)}</div>
                    <div className="stream-meta">
                      {it.source} · {fmtTime(it.publishedAt)}
                    </div>
                  </div>
                </article>
              ))}
              {!globalChannel && <div className="empty">暂无数据</div>}
            </div>
          )}
        </GlassCard>
      </div>

      {/* ---------- 底部播报区（液态玻璃） ---------- */}
      <GlassCard className="broadcast rounded-[14px]" role="contentinfo">
        <div className="broadcast-chips">
          {channels.map((c, i) => (
            <button
              key={c.id}
              className={`chip ${broadcastChannel?.id === c.id ? "active" : ""}`}
              onClick={() => {
                setBroadcastIdx(i);
                selectChannel(c.id);
              }}
            >
              {c.name}
              {effectiveHasNew(c) && <span className="dot-new">新</span>}
            </button>
          ))}
        </div>
        <div className="broadcast-list">
          {broadcastChannel && (
            <>
              <span className="broadcast-title">
                {broadcastChannel.name} Top 10
                {newBadge(broadcastChannel)}
              </span>
              {broadcastChannel.items.slice(0, 5).map((it) => (
                <button key={it.url} className="broadcast-item" onClick={() => openDetail(broadcastChannel.id)}>
                  {it.rank}. {showTitle(it)}
                </button>
              ))}
              <button className="btn small" onClick={() => broadcastChannel && openDetail(broadcastChannel.id)}>
                查看 {broadcastChannel.name} 头条
              </button>
            </>
          )}
        </div>
      </GlassCard>

      {/* ---------- 详情卡（液态玻璃，live：地球在遮罩后仍在转动） ---------- */}
      {detailChannel && (
        <div className="modal-backdrop" onClick={closeDetail}>
          <GlassCard
            live
            className="detail-card rounded-[14px]"
            role="dialog"
            aria-label={`${detailChannel.name} 头条`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="detail-head">
              <div>
                <h2>
                  {detailChannel.name} 头条 <span className="detail-sub">TOP 10</span>
                </h2>
                <div className="detail-meta">
                  更新于 {fmtTime(detailChannel.fetchedAt)} · {detailChannel.en}
                </div>
              </div>
              <button className="icon-btn" onClick={closeDetail} aria-label="关闭">
                ✕
              </button>
            </div>
            <ol className="detail-list">
              {detailChannel.items.map((it) => (
                <li key={it.url}>
                  <a href={it.url} target="_blank" rel="noreferrer">
                    <span className="detail-rank">{it.rank}</span>
                    {detailNewUrls.has(normalizeUrl(it.url)) && (
                      <span className="badge-item-new">新</span>
                    )}
                    <span className="detail-title">{showTitle(it)}</span>
                    <span className="detail-source">
                      {it.source} · {fmtTime(it.publishedAt)}
                    </span>
                  </a>
                </li>
              ))}
            </ol>
          </GlassCard>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
