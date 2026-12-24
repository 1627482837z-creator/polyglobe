import { useQuery, useQueryClient } from "@tanstack/react-query";
import { regions } from "./channelRegions";
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  fetchAiHot,
  fetchAiSelection,
  fetchArticle,
  fetchGlobeData,
  fetchHotTopics,
  fetchIssPosition,
  markChannelRead,
  normalizeUrl,
  refreshNews,
  trackView,
  translateArticle,
  translateTitles,
  type AiHotItem,
  type AiSelectionItem,
  type Article,
  type Channel,
  type GlobeData,
  type HotTopic,
  type IssPosition,
  type NewsItem,
  type TranslateStats,
} from "./api";
import type { GlobeLayers, QualityTier } from "./Globe";
import { spaceViewLayers } from "./spaceView";
import { useSpaceView } from "./useSpaceView";
import type { SolarSource } from "./sunDisc";
import { bands, rateBand, readLayers, readView, viewLink, type Controls } from "./globeV3";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { ReaderBody } from "./ReaderBody";
import {
  ReaderMemory, readerDocumentKey, readWithOneReconnect, canKeepReaderSnapshot, type ReaderFetchError,
} from "./readerContinuity";
import { usePublished, useExposures } from "./usePublished";
import {
  DEFAULT_NEWS_FILTER,
  filterNews,
  isFilterActive,
  relativeTime,
  sanitizeNewsFilter,
  sourceCounts,
  type NewsFilter,
  type TimeFilter,
} from "./newsFilter";
import { UiIcon } from "./components/UiIcon";
import {
  missingTranslationItems,
  pruneFailedTranslations,
  readerTranslationKey,
  rememberReaderTranslation,
  type TransState,
} from "./translationState";
import { FeedTabs, type Feed } from "./components/FeedTabs";
import { LayerPanel, SnapshotStatus, useDesktopLayout } from "./components/ObservationBar";
import { GlassCard } from "./components/liquid-glass/index";
import { CHANNEL_TO_ISO, ISO_TO_CHANNEL, getCountry, shortCountryName } from "./geo";
import {
  INITIAL_MAP_ENGINE,
  reduceMapEngine,
  type MapEngineEvent,
  type MapEngineSnapshot,
} from "./map-engine/state";
import type { MapTarget } from "./map-engine/MapEngine";
import { GeoCountryPanel, type GeoCountryInfo } from "./ai/GeoCountryPanel";
import { AiSelectionPanel } from "./ai/AiInsightCard";
import { AiHotBoard } from "./ai/AiHotBoard";
import { AiBriefingBlock } from "./ai/AiBriefing";
import "./ai/ai.css";

// R-15：Three.js 打包 839kB 单包，首屏必须全量下载。Globe 动态加载，
// 首屏先出列表与头条，地球加载完成后再出现；弱网移动端首屏更快。
const Globe = lazy(() => import("./Globe"));
// X 实时动态面板独立懒加载：不增加新闻首屏主包体积
const XFeedPanel = lazy(() => import("./x/XFeedPanel"));
const MapEngine = lazy(() => import("./map-engine/MapEngine"));
import CountUp from "./components/CountUp";
import { ExplanationBlock } from "./explanation";
import { useDelayedUnmount } from "./hooks/useMotion";
import { useFocusTrap } from "./hooks/useFocusTrap";

// ---------- localStorage 键名（必须与原项目一致）----------
const LS_THEME = "pg-theme";
const LS_PREFS = "pg-prefs";
const LS_SEARCH_HISTORY = "pg-search-history";
const LS_SCROLL = "pg-scroll";
const LS_REFRESH_COOLDOWN = "pg-refresh-cooldown-until";
// 手动刷新降级为兜底（2026-12-19 Ethan 拍板）：首访自动刷新已覆盖日常更新，
// 手动按钮只在快照满 30 分钟时真触发，触发后冷却 5 分钟，防连点冲击采集/翻译。
const REFRESH_MIN_SNAPSHOT_AGE_MS = 30 * 60_000;
const REFRESH_COOLDOWN_MS = 5 * 60_000;

// 玻璃只在面板边缘保留少量折射。底色由主题的 --glass-tint 统一提供。
const panelGlass = {
  tint: 0.96,
  blur: 2,
  optics: { saturation: 1, refraction: 0.12, borderAlpha: 0, outlineAlpha: 0 },
} as const;

// 2026-12-11 收窄：首页翻译语言只剩中文和英语（+ 原文）。
const LANGS: { code: string; name: string }[] = [
  { code: "orig", name: "原文" },
  { code: "zh-Hans", name: "简体中文" },
  { code: "en", name: "English" },
];

// ---------- 语言 → 该语言国家的频道 ----------
// 选翻译语言时，页面同步切换到该语言国家的头条（详情卡）。
// zh-Hans→中国，en→美国。
const LANG_TO_CHANNEL: Record<string, string> = {
  "zh-Hans": "cn",
  en: "us",
};

type Prefs = {
  layers: GlobeLayers;
  rotationSpeed: number;
  targetLang: string;
  selectedId: string | null;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  /** 阶段3.1 筛选偏好（加法字段，旧偏好无此字段落回默认） */
  filter: NewsFilter;
};

const DEFAULT_PREFS: Prefs = {
  layers: { sun:true, moon:true, aurora:false, markers:true, labels:true, daylight:true, arcs:false, iss:false, particles:false, rates:false, autoRotate:true },
  rotationSpeed: 1,
  targetLang: "orig",
  selectedId: "global",
  leftCollapsed: false,
  rightCollapsed: false,
  filter: DEFAULT_NEWS_FILTER,
};

function loadPrefs(): Prefs {
  try {
    const raw = localStorage.getItem(LS_PREFS);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw);
    const prefs = { ...DEFAULT_PREFS, ...parsed, layers: { ...DEFAULT_PREFS.layers, ...(parsed.layers ?? {}) }, filter: sanitizeNewsFilter(parsed.filter) };
    // 2026-12-11 收窄：旧偏好里可能还存着已下线的语言（如 ja），
    // 下拉框里已没有它，留着会导致 select 值对不上、翻译请求被 400，
    // 统一落回“原文”。
    if (!["orig", "zh-Hans", "en"].includes(prefs.targetLang)) {
      prefs.targetLang = "orig";
    }
    return prefs;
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
  const receivedAt=Date.now();
  const data = await fetchGlobeData(cachedVersion || undefined);
  if (data.unchanged) {
    if (!cachedData) throw new Error("无缓存数据");
    if (data.refreshing !== undefined && data.refreshing !== cachedData.refreshing)
      cachedData = {...cachedData,refreshing:data.refreshing};
    return cachedData;
  }
  Object.assign(data,{receivedAt});
  cachedData = data;
  cachedVersion = data.version;
  return data;
}

function fmtTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString("zh-CN", { hour12: false });
}

/** 阶段1.2 按时间可信度展示：date-only 只到日，seen 标收录，estimated 标估算，
 * unknown/存量无 kind 不展示虚假时分。 */
function fmtItemTime(it: {
  publishedAt: string | null;
  publishedAtKind?: string;
  publishedAtPrecision?: string;
}): string {
  if (!it.publishedAt || it.publishedAtKind === "unknown") return "时间未提供";
  const d = new Date(it.publishedAt);
  if (Number.isNaN(d.getTime())) return "时间未提供";
  if (it.publishedAtKind === "date-only")
    return d.toLocaleDateString("zh-CN");
  const base = it.publishedAtPrecision === "hour"
    ? d.toLocaleString("zh-CN", { hour12: false, year: "numeric", month: "numeric", day: "numeric", hour: "numeric" }) + "时许"
    : fmtTime(it.publishedAt);
  if (it.publishedAtKind === "seen") return `${base} 被收录`;
  if (it.publishedAtKind === "estimated") return `约 ${base}（估算）`;
  if (!it.publishedAtKind) return `约 ${base}（未验证）`;
  return base;
}

/** R-06：TLE 年龄文案（前端在 ISS 悬浮提示里显示缓存有多旧）。 */
function fmtTleAge(ms?: number): string {
  if (ms === undefined || ms < 0) return "";
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `TLE ${mins} 分钟前更新`;
  return `TLE 约 ${Math.round(ms / 3600000)} 小时前更新`;
}

function fullReadHint(item: NewsItem) {
  if (!item.publicationId) return item.readerState==="unverified" ? "点击站内阅读（未验证全文，可能不完整）" : "点击站内阅读（未验证）或前往原文";
  return "正文已验证并缓存 · " + fmtTime(item.articleCheckedAt);
}
function ReaderStateBadge({item}: {item:NewsItem}) {
  if (item.historical) return <span className="badge-summary">历史原文 · 上次采集 {fmtTime(item.lastSeenAt)}</span>;
  if (!item.publicationId) return <span className={item.readerState==="unverified" ? "badge-pending" : "badge-summary"} title={fullReadHint(item)}>
    {item.readerState==="unverified" ? "待验证" : item.summary ? "摘要与原文" : "原文阅读"}
  </span>;
  return <span className="badge-readable" title={fullReadHint(item)}>已验证全文</span>;
}

/** 阶段1.4：同事件聚合徽章。只标注不隐藏独立报道；悬停看参与媒体与聚类依据。 */
function EventBadge({ item }: { item: NewsItem }) {
  if (!item.eventId || !item.eventSize || item.eventSize < 2) return null;
  const tip = [
    `参与媒体：${(item.eventSources ?? []).join("、")}`,
    item.eventBasis ? `聚类依据：${item.eventBasis}` : "",
  ].filter(Boolean).join("\n");
  return (
    <span className="badge-external" title={tip}>
      同一事件 · {item.eventSize} 家媒体
    </span>
  );
}

export default function App() {
  const queryClient = useQueryClient();
  const [theme, setTheme] = useState<"dark" | "light">(loadTheme);
  const [params] = useState(()=>new URLSearchParams(location.search));
  const [initialView]=useState(()=>readView(params));
  const controls=useRef<Controls|null>(null);
  const [prefs,setPrefs]=useState<Prefs>(()=>{
    const p=loadPrefs();
    if(!initialView) return p;
    return {...p, selectedId:params.get("country")||"global", layers:readLayers(params.get("layers"),p.layers,params),
      filter:sanitizeNewsFilter({...DEFAULT_NEWS_FILTER,time:params.get("time")})};
  });
  const [nearOnly,setNearOnly]=useState(false);
  const [near,setNear]=useState<string[]>([]);
  const [topicIds,setTopicIds]=useState<string[]>();
  const [linkFallback,setLinkFallback]=useState("");
  const [focus, setFocus] = useState<{
    id: string; nonce: number;
    lat?: number; lon?: number; distance?: number; fit?: boolean; span?: number; area?: number; hold?: boolean;
  } | null>(null);
  /** POLYGLOBE AI：点击陆地识别出的国家（无独立新闻频道时展示地理信息面板并高亮边界） */
  const [geoFocus, setGeoFocus] = useState<GeoCountryInfo | null>(null);
  // 双引擎地图：独立状态机快照 + 当前目标 + 是否已完成交叉淡入 + 是否已挂载 MapLibre 引擎
  const [mapSnapshot, setMapSnapshot] = useState<MapEngineSnapshot>(INITIAL_MAP_ENGINE);
  const [mapTarget, setMapTarget] = useState<MapTarget | null>(null);
  const [mapRevealed, setMapRevealed] = useState(false);
  const [mapEngineMounted, setMapEngineMounted] = useState(false);
  const mapSnapshotRef = useRef(mapSnapshot);
  const mapReqRef = useRef(0);
  const mapRevealTimerRef = useRef<number | null>(null);
  const mapGlobeTimerRef = useRef<number | null>(null);
  const mapTargetRef = useRef<MapTarget | null>(null);
  mapTargetRef.current = mapTarget;
  /** AI 助手：外部请求（点击国家面板按钮 / 热点项）投递到对话输入 */
  const [aiAsk, setAiAsk] = useState<{ prompt: string; nonce: number } | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  // 站内阅读（2026-12-10 加）：详情卡标题不再直接跳外链，点开后由服务端
  // 抓原文正文、在站内弹窗里读，解决“没代理打不开 Google News 原文”问题。
  const [reader, setReader] = useState<{
    item: NewsItem;
    channelId?: string;
    status: "loading" | "ready" | "error" | "preview";
    queued?: boolean;
    article?: Article;
    error?: string;
    failureCode?: string;
    continuity?: "reconnecting" | "retained" | "interrupted";
  } | null>(null);
  // 打开详情卡瞬间拍下的未读新内容快照：逐条“新”标记按它渲染，
  // 这样打开卡片清除频道级标记后，本次阅读仍能看到是哪几条是新的。
  const [detailNewUrls, setDetailNewUrls] = useState<Set<string>>(new Set());
  // 阶段3.3 返回定位：从阅读弹窗回频道详情时滚动高亮原条目。
  const [highlight, setHighlight] = useState<{ channelId: string; url: string } | null>(null);
  // 退出动画兜底（2026-12-10 动效验收修）：closeDetail/closeReader 会立刻把
  // detailId/reader 置 null；若弹窗渲染条件直接依赖它们，useDelayedUnmount
  // 的 180ms 保留挂载会被立即卸载抵消，出场动画永远播不出来。ref 留住
  // 最后一次的内容，退出动画期间仍按它渲染。
  const lastDetailChannelRef = useRef<Channel | null>(null);
  const lastReaderRef = useRef<typeof reader>(null);
  // 手机返回键/浏览器后退逐层关闭（2026-12-18 续修）：抽屉、频道详情、
  // 阅读器共用一个历史层栈，每打开一层 pushState 一条；popstate 只关
  // 栈顶层（阅读→详情→地球→退出）；UI 关闭时 history.back() 同步并
  // 抑制自己触发的那次 popstate；层间直达（如抽屉进详情、阅读进频道）
  // 用 replaceState 换栈顶，不多压历史。重复打开同层不重复 push。
  type HistoryLayer = "drawer" | "detail" | "reader" | "space";
  const layerStackRef = useRef<HistoryLayer[]>([]);
  const suppressPopRef = useRef(0);
  const readerOpenRef = useRef(false);
  const [query, setQuery] = useState("");
  const [folded, setFolded] = useState<Record<string, boolean>>({});
  const [searchHistory, setSearchHistory] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(LS_SEARCH_HISTORY) ?? "[]");
    } catch {
      return [];
    }
  });
  // Toast：带成功/失败态（kind）与退出动画（先播 180ms 出场再卸载）
  const [toast, setToast] = useState<{ msg: string; kind: "info" | "success" | "error" } | null>(null);
  const [toastLeaving, setToastLeaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshCooldownUntil, setRefreshCooldownUntil] = useState<number>(() => {
    const saved = Number(localStorage.getItem(LS_REFRESH_COOLDOWN));
    return Number.isFinite(saved) && saved > Date.now() ? saved : 0;
  });
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (refreshCooldownUntil <= Date.now()) return;
    const timer = window.setInterval(() => setNowTick(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [refreshCooldownUntil]);
  const [mobileLeftOpen, setMobileLeftOpen] = useState(false);
  const [mobileRightOpen, setMobileRightOpen] = useState(false);
  // 移动端详情筛选默认折叠（2026-12-18 续修）：三排按钮太占屏，
  // 点“筛选”展开；桌面端 CSS 始终展开、按钮隐藏。
  const [detailFiltersOpen, setDetailFiltersOpen] = useState(false);
  const desktop = useDesktopLayout();
  const [feed, setFeed] = useState<Feed>("headlines");
  const showRightPanel = !prefs.rightCollapsed || mobileRightOpen;
  // Transient viewing mode: news filters, drawers, theme and saved layer
  // preferences are not written when entering or leaving.
  const [auroraStatus, setAuroraStatus] = useState("");
  const [solarSource, setSolarSource] = useState<SolarSource>("model");
  const {spaceView,change:changeSpace,toggle:spaceToggle} = useSpaceView(controls);
  const renderedLayers = useMemo(() => spaceViewLayers(prefs.layers, spaceView), [prefs.layers, spaceView]);
  // 抽屉遮罩延迟卸载（2026-12-11 修）：之前遮罩随抽屉状态条件渲染，
  // 关抽屉瞬间卸载、遮罩突然消失，而抽屉本身滑出要 240ms，视觉脱节。
  // 保留挂载 180ms 播 pg-fade-out 再卸载，与抽屉滑出对齐。
  const drawerBackdrop = useDelayedUnmount(mobileLeftOpen || mobileRightOpen, 180);
  // 历史层栈操作（见上方注释）：push/replace/pop 三件套统一管理。
  const pushLayer = useCallback((layer: HistoryLayer) => {
    const stack = layerStackRef.current;
    if (stack[stack.length - 1] === layer) return;
    try {
      window.history.pushState({ polyglobeLayer: layer }, "", window.location.href);
      stack.push(layer);
    } catch { /* 历史不可用时不阻塞界面 */ }
  }, []);
  const replaceTopLayer = useCallback((layer: HistoryLayer) => {
    const stack = layerStackRef.current;
    if (stack.length === 0) { pushLayer(layer); return; }
    if (stack[stack.length - 1] === layer) return;
    try {
      window.history.replaceState({ polyglobeLayer: layer }, "", window.location.href);
      stack[stack.length - 1] = layer;
    } catch { /* 同上 */ }
  }, [pushLayer]);
  // UI 主动关闭栈顶层：同步退一条历史并抑制随之而来的 popstate。
  const popLayerFromUi = useCallback((layer: HistoryLayer) => {
    const stack = layerStackRef.current;
    if (stack[stack.length - 1] !== layer) return;
    stack.pop();
    suppressPopRef.current += 1;
    try { window.history.back(); } catch { suppressPopRef.current -= 1; }
  }, []);
  const exitSpace = useCallback(() => {
    changeSpace(false);
    popLayerFromUi("space");
  }, [changeSpace,popLayerFromUi]);
  useEffect(() => {
    if (!spaceView) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.repeat ||
          document.querySelector(".sky-notes[open]")) return;
      exitSpace();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [spaceView,exitSpace]);

  // 桌面悬停迷你对照：国家 id + 标记屏幕坐标（Globe 节流上报，移开传 null）
  const [hover, setHover] = useState<{ id: string; x: number; y: number } | null>(null);
  // 屏闪阶段 A：详情卡/阅读弹窗玻璃改为 frozen（首帧快照冻结复用），不再随
  // Globe 质量档位翻转 live——档位切换不 teardown、不丢冻结状态。
  // 打开详情卡/站内阅读时清掉悬停态，关卡后不残留旧位置的悬停卡
  useEffect(() => {
    if (detailId !== null) setHover(null);
  }, [detailId]);
  const leftListRef = useRef<HTMLDivElement>(null);
  const rightStreamRef = useRef<HTMLDivElement>(null);
  const hotListRef = useRef<HTMLDivElement>(null);
  // 弹窗焦点陷阱的容器（P0-1）：GlassCard 不转发 ref，挂在外层包裹 div 上
  const detailWrapRef = useRef<HTMLDivElement>(null);
  const readerWrapRef = useRef<HTMLDivElement>(null);
  // 注意顺序：useDelayedUnmount 必须在 useFocusTrap 之前调用，陷阱要等
  // mounted 翻 true 后再取 ref，否则打开瞬间容器还是 null、陷阱挂不上。
  const detailModal = useDelayedUnmount(detailId !== null);
  const readerModal = useDelayedUnmount(reader !== null);
  useFocusTrap(detailId !== null, detailWrapRef, reader === null, detailModal.mounted);
  useFocusTrap(reader !== null, readerWrapRef, true, readerModal.mounted);
  const toastTimer = useRef<number | undefined>(undefined);
  // Toast 序号（2026-12-11 修）：连续两次 Toast 共用同一个 DOM 节点时，
  // 内容换了但 .toast 的进入动画不重播——第二次 Toast 看起来是“突然换字”。
  // key 随每次 showToast 递增，强制重新挂载、重播进入动画。
  const toastIdRef = useRef(0);
  const [toastId, setToastId] = useState(0);

  const showToast = useCallback((msg: string, kind: "info" | "success" | "error" = "info") => {
    window.clearTimeout(toastTimer.current);
    setToastLeaving(false);
    toastIdRef.current += 1;
    setToastId(toastIdRef.current);
    setToast({ msg, kind });
    toastTimer.current = window.setTimeout(() => {
      setToastLeaving(true);
      toastTimer.current = window.setTimeout(() => {
        setToast(null);
        setToastLeaving(false);
      }, 180);
    }, 3500);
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
    if(!initialView) localStorage.setItem(LS_PREFS, JSON.stringify(prefs));
  }, [prefs,initialView]);

  const updatePrefs = useCallback((patch: Partial<Prefs>) => {
    setPrefs((p) => ({ ...p, ...patch }));
  }, []);
  const updateLayers = useCallback((patch: Partial<GlobeLayers>) => {
    setPrefs((p) => ({ ...p, layers: { ...p.layers, ...patch } }));
  }, []);
  // Globe 质量档位回调：弹窗玻璃已 frozen，档位变化不影响其快照与冻结状态。
  const handleQualityTier = useCallback((_tier: QualityTier) => {}, []);

  // ---------- 数据 ----------
  const globeQuery = useQuery({
    queryKey: ["globe"],
    queryFn: fetchGlobeCached,
    refetchInterval: query => !reader && query.state.data?.refreshing ? 5_000 : false,
  });
  const data = usePublished(globeQuery.data, reader !== null);
  useExposures(data?.version);
  const shells = useMemo(()=>globeQuery.data?.channels.map(c=>({...c,items:[],hasNew:false,newUrls:[],newCount:0})) ?? [],[globeQuery.data]);
  const channels: Channel[] = data?.channels ?? shells;

  const issQuery = useQuery({
    queryKey: ["iss"],
    enabled:prefs.layers.iss,
    queryFn: fetchIssPosition,
    refetchInterval: 10_000, // ISS 每 10 秒
    retry: 1,
  });
  const iss: IssPosition | undefined = issQuery.data;

  // ---------- 热点发现：随发布版本更新；无数据时返回 []，显示空态不编榜单 ----------
  const hotQuery = useQuery({
    queryKey: ["hot-topics",data?.version],
    queryFn: () => fetchHotTopics(data!.version),
    enabled:!!data,
    refetchInterval: () => data?.refreshing ? 5_000 : false,
    retry: 1,
  });
  const hotTopics: HotTopic[] = hotQuery.data ?? [];

  // ---------- AI 精选（B2）：只读接口，服务端不在此路径调用模型；不可用时诚实展示原因并回退原列表 ----------
  const aiSelectionQuery = useQuery({
    queryKey: ["ai-selection", data?.version],
    queryFn: () => fetchAiSelection({ limit: 30 }),
    enabled: !!data,
    // 生成是刷新后的后台任务：不可用时轮询等结果，可用时低频刷新即可
    refetchInterval: (q) => (q.state.data && !q.state.data.available ? 20_000 : 120_000),
    retry: 1,
  });

  // ---------- AI 热点（B3）：只读 48h 事件聚合 + 热度榜，服务端不在请求路径调用模型 ----------
  const aiHotQuery = useQuery({
    queryKey: ["ai-hot", data?.version],
    queryFn: () => fetchAiHot({ limit: 10 }),
    enabled: !!data,
    refetchInterval: (q) => (q.state.data && !q.state.data.available ? 20_000 : 120_000),
    retry: 1,
  });

  // 两个页签分别恢复位置。写入时只更新滚动的那一栏，隐藏页签的 scrollTop 可能为零。
  const scroll = useRef({ left: 0, right: 0, topics: 0 });
  useLayoutEffect(() => {
    const positions = scroll.current;
    try {
      const saved = JSON.parse(localStorage.getItem(LS_SCROLL) ?? "{}");
      for (const key of Object.keys(positions) as (keyof typeof positions)[]) {
        if (Number.isFinite(saved?.[key])) positions[key] = saved[key];
      }
    } catch { /* 旧偏好损坏时从顶部开始 */ }
  }, []);
  useLayoutEffect(() => {
    if (spaceView) return;
    if (leftListRef.current) leftListRef.current.scrollTop = scroll.current.left;
    if (rightStreamRef.current && feed === "headlines") rightStreamRef.current.scrollTop = scroll.current.right;
    if (hotListRef.current && feed === "topics") hotListRef.current.scrollTop = scroll.current.topics;
  }, [data?.version, hotQuery.data, feed, showRightPanel, prefs.leftCollapsed, mobileLeftOpen, spaceView]);

  const saveScroll = (key: keyof typeof scroll.current, element: HTMLDivElement) => {
    if (!element.clientHeight) return;
    scroll.current[key] = element.scrollTop;
    try {
      localStorage.setItem(LS_SCROLL, JSON.stringify({
        ...scroll.current, selectedId: prefs.selectedId, detailOpen: detailId !== null,
      }));
    } catch { /* 浏览器禁用存储时仍可在本次会话切换 */ }
  };

  // ---------- 选择国家：只选中 + 转过去，不开详情卡 ----------
  // 2026-12-11 播报功能已删除：不再有 9 秒自动轮换，选台只改 selectedId，
  // 地球聚焦到该国，12 秒后自动旋转恢复（Globe.tsx 的聚焦后保持逻辑，2.0 第四阶段由 20 秒改为 12 秒）。
  // POLYGLOBE AI：把选中的频道映射到真实国界（Natural Earth ADM0_A3），带上中心/角半径/面积，
  // Globe 据此自适应相机距离并高亮国界、叠加行政区与高清细节层。
  const geoPayloadForChannel = useCallback((id: string) => {
    const iso = CHANNEL_TO_ISO[id];
    const c = iso ? getCountry(iso) : null;
    if (!c) return {};
    return { lat: c.label[1], lon: c.label[0], span: c.span, area: c.area };
  }, []);
  // 选台入口在双引擎地图回调之后定义：地图已接管时要把选中的国家同步飞过去，
  // 而不是只改 Three.js 的 focus（后者在地图模式下被暂停，会导致左栏与地图错位）。
  const focusGlobeOnChannel = useCallback(
    (id: string) => {
      // 回到全球：经纬度归零 + fit 距离，平滑退回整球视角
      if (id === "global") setFocus({ id, nonce: Date.now(), lat: 0, lon: 0, fit: true, hold: false });
      else setFocus({ id, nonce: Date.now(), ...geoPayloadForChannel(id) });
    },
    [geoPayloadForChannel],
  );
  const mapEnterRef = useRef<(hit: { code: string; name?: string; nameEn?: string; lat?: number; lon?: number }) => void>(
    () => {},
  );
  // 刷新/带 country 参数回到页面时，本地仍保存着上次选中的国家频道：
  // 等开场动画结束（或用户跳过开场）后把地球平滑转到该国，避免左栏/HUD 已选中 A 而地球停在默认朝向。
  const restoredInitialFocusRef = useRef(false);
  useEffect(() => {
    const apply = () => {
      if (restoredInitialFocusRef.current) return;
      restoredInitialFocusRef.current = true;
      const id = prefs.selectedId;
      if (!id || id === "global" || !CHANNEL_TO_ISO[id]) return;
      setGeoFocus(null);
      setFocus({ id, nonce: Date.now(), ...geoPayloadForChannel(id) });
    };
    if (typeof document === "undefined" || !document.documentElement.dataset.arrival) {
      apply();
      return;
    }
    window.addEventListener("arrivalend", apply, { once: true });
    return () => window.removeEventListener("arrivalend", apply);
  }, [geoPayloadForChannel, prefs.selectedId]);

  // 点击未覆盖频道国家：高亮边界 + 聚焦并按面积缩放 + 显示国家地理面板
  const selectGeoCountry = useCallback(
    (hit: { code: string; name: string; lat: number; lon: number }) => {
      const c = getCountry(hit.code);
      if (!c) return;
      updatePrefs({ selectedId: "global" });
      setDetailId(null);
      setGeoFocus({
        code: c.id, name: shortCountryName(c), nameEn: c.nameEn, continent: c.continent,
        area: c.area, lat: hit.lat, lon: hit.lon,
      });
      setFocus({ id: `geo:${c.id}`, nonce: Date.now(), lat: c.label[1], lon: c.label[0], span: c.span, area: c.area, hold: true });
    },
    [updatePrefs],
  );

  // 移动端抽屉的“收起”：应关闭抽屉，而不是把抽屉折成桌面版 44px 窄条
  // （窄条在移动端仍占 fixed 位置，内容被条件渲染隐藏，搜索框等
  // 在抽屉里看不见、点不到——此前浏览器检测报 covered 的根因之一）。
  const closeMobileDrawers = useCallback(() => {
    setMobileLeftOpen(false);
    setMobileRightOpen(false);
    popLayerFromUi("drawer");
  }, [popLayerFromUi]);
  // 顶栏抽屉开关：打开压一层历史（返回键先关抽屉），关闭同步退历史；
  // 左右抽屉互斥切换不重复 push（栈顶已是 drawer）。
  const toggleMobileDrawer = useCallback((side: "left" | "right") => {
    const open = side === "left" ? mobileLeftOpen : mobileRightOpen;
    if (open) { closeMobileDrawers(); return; }
    setMobileLeftOpen(side === "left");
    setMobileRightOpen(side === "right");
    pushLayer("drawer");
  }, [mobileLeftOpen, mobileRightOpen, closeMobileDrawers, pushLayer]);
  const isMobileViewport = () =>
    typeof window !== "undefined" && window.innerWidth <= 960;

  // ---------- 打开详情卡：阅读后清除 NEW 标记 ----------
  // R-03：前端不再维护 clearedNew——服务端 newUrls 是唯一事实来源；
  // markChannelRead 成功后立即刷新 globe 查询，不等 5 分钟轮询，
  // 这样刷新后出新内容时 NEW 会重新出现（不再会话内永久消失）。
  const openDetail = useCallback(
    async (id: string) => {
      // 先拍下打开瞬间的未读新内容快照，供详情卡逐条标“新”
      // NEW 只给全球新闻：非 global 频道打开时不拍快照，详情里不标“新”
      const ch = channels.find((c) => c.id === id);
      setDetailNewUrls(new Set(id === "global" ? ch?.newUrls ?? [] : []));
      // 历史层：从抽屉直达详情换栈顶（返回关详情回地球，不回抽屉）；
      // 已在详情层（切换频道/阅读进频道预换）不重复 push；其余压一层。
      const stack = layerStackRef.current;
      if (stack[stack.length - 1] === "drawer") replaceTopLayer("detail");
      else pushLayer("detail");
      setDetailId(id);
      // 移动端卡死修复：打开详情自动关抽屉，不让抽屉留在详情卡下面堆叠；
      // 例外：抽屉是历史层栈中详情的下一层（阅读进频道）时保留抽屉，
      // 返回关详情后逐层回到抽屉，不留一层看不见的历史。
      if (!layerStackRef.current.includes("drawer")) {
        setMobileLeftOpen(false);
        setMobileRightOpen(false);
      }
      // 打开详情卡也是手动选台：只改选中频道与聚焦，不再有播报轮换打断阅读。
      updatePrefs({ selectedId: id });
      setGeoFocus(null);
      setFocus({ id, nonce: Date.now(), ...geoPayloadForChannel(id) });
      // 地图模式里点“查看头条”：让背后的地图同步飞到该国家，关闭详情后不留下旧国家。
      if (mapSnapshotRef.current.state !== "GLOBAL" && id !== "global") {
        const iso = CHANNEL_TO_ISO[id];
        const c = iso ? getCountry(iso) : null;
        if (c) mapEnterRef.current({ code: c.id, name: shortCountryName(c), nameEn: c.nameEn, lat: c.label[1], lon: c.label[0] });
      }
      try {
        await markChannelRead(id);
        // 立即拉新数据：服务端已清 NEW，界面马上同步
        await queryClient.invalidateQueries({ queryKey: ["globe"] });
      } catch {
        /* 标记清除失败不阻塞阅读 */
      }
    },
    [channels, queryClient, updatePrefs, pushLayer, replaceTopLayer, geoPayloadForChannel],
  );

  // 关闭详情卡（同时丢弃本次阅读的新内容快照）；UI 关闭同步退历史层，
  // 返回键关闭走 popstate，不经这里。
  const closeDetail = useCallback(() => {
    setDetailId(null);
    setDetailNewUrls(new Set());
    popLayerFromUi("detail");
  }, [popLayerFromUi]);

  // ---------- 站内阅读 ----------
  const articleRequest = useRef(0);
  const readerAbort = useRef<AbortController | null>(null);
  const readerMemory = useRef(new ReaderMemory<Article>());
  const readerScrollNode = useRef<HTMLDivElement | null>(null);
  const readerRestore = useRef<{key:string;top:number} | null>(null);
  useLayoutEffect(() => {
    if (!reader?.article || !readerRestore.current || !readerScrollNode.current) return;
    const key = readerDocumentKey(reader.item);
    if (readerRestore.current.key !== key) return;
    readerScrollNode.current.scrollTop = readerRestore.current.top;
    readerRestore.current = null;
  },[readerModal.mounted,reader?.item,reader?.article]);
  useEffect(() => () => {readerAbort.current?.abort();},[]);
  // 打开文章的徽章回写失效合并延后（2026-12-19 阅读钉住）：阅读中不
  // invalidate globe 触发快照切换；多次打开只记一次，关阅读后补拉，
  // 或 30 秒合并兜底（列表停旧快照、阅读层已钉住，不打断阅读）。
  const pendingGlobeInvalidate = useRef(false);
  const pendingGlobeTimer = useRef<number | undefined>(undefined);
  const scheduleGlobeInvalidate = useCallback(() => {
    if (!readerOpenRef.current) {
      void queryClient.invalidateQueries({ queryKey: ["globe"] });
      return;
    }
    pendingGlobeInvalidate.current = true;
    window.clearTimeout(pendingGlobeTimer.current);
    pendingGlobeTimer.current = window.setTimeout(() => {
      if (!pendingGlobeInvalidate.current) return;
      pendingGlobeInvalidate.current = false;
      void queryClient.invalidateQueries({ queryKey: ["globe"] });
    }, 30_000);
  }, [queryClient]);
  useEffect(() => {
    if (reader || !pendingGlobeInvalidate.current) return;
    pendingGlobeInvalidate.current = false;
    window.clearTimeout(pendingGlobeTimer.current);
    void queryClient.invalidateQueries({ queryKey: ["globe"] });
  }, [reader, queryClient]);
  const openArticle = useCallback(
    (item: NewsItem, opts?: { force?: boolean; channelId?: string; track?: boolean }) => {
      // 浏览上报粒度：点单篇标题/阅读时记一次（fire-and-forget，
      // 同一 URL 5 分钟内服务端只记一次）；只打开频道详情不记。
      const channelId =
        opts?.channelId ??
        channels.find((c) => c.items.some((i) => i.url === item.url))?.id ??
        "global";
      if (opts?.track !== false) {
        // 上报成功后刷新热点统计，前端展示与后端聚合一致（3.3-HF1）；
        // 5 分钟去重命中 recorded=false 时不刷新、不重复计数。
        void trackView(item, channelId).then((recorded) => {
          if (recorded) void queryClient.invalidateQueries({ queryKey: ["hot-topics"] });
        });
      }
      const request = ++articleRequest.current;
      readerAbort.current?.abort();
      const controller = new AbortController();
      readerAbort.current = controller;
      const key = readerDocumentKey(item);
      const memory = readerMemory.current;
      const cached = memory.get(key);
      readerRestore.current = cached ? {key,top:cached.top} : null;
      const active = () => request === articleRequest.current && !controller.signal.aborted;
      // 折中方案：未验证条目不再锁在预览态，点开实时抓取；同时仍报
      // 优先验证，让后台队列尽快把它验完升级为已验证。
      if (opts?.track !== false && !item.publicationId && item.storyId && item.readerState==="unverified") {
        void fetch("/api/reading-priority?story="+encodeURIComponent(item.storyId),{method:"POST"}).catch(()=>{});
      }
      // 阅读层压在详情/抽屉之上；已在阅读层内切换文章不重复 push。
      // 从抽屉（全球流）直达阅读同样压层，返回先关阅读回抽屉。
      if (!readerOpenRef.current) pushLayer("reader");
      readerOpenRef.current = true;
      if (item.readerState === "publisher-only") {
        memory.forget(key);
        readerRestore.current=null;
        setReader({item,channelId,status:"preview"});
        return;
      }
      if (opts?.track === false && cached) {
        setReader({item,channelId,status:"ready",article:cached.article,continuity:"reconnecting"});
      } else {
        setReader({item,channelId,status:"loading"});
      }
      const showReconnect = () => {
        if (!active()) return;
        setReader(cached
          ? {item,channelId,status:"ready",article:cached.article,continuity:"reconnecting"}
          : {item,channelId,status:"loading",continuity:"reconnecting"});
      };
      readWithOneReconnect(() => fetchArticle(item,{...opts,signal:controller.signal}),{
        active,online:() => navigator.onLine !== false,onReconnect:showReconnect,
      })
        .then((article) => {
          if (!active()) return;
          memory.save(key,article,cached?.top ?? 0);
          if (cached) readerRestore.current = {key,top:cached.top};
          setReader({item,channelId,status:"ready",article});
          scheduleGlobeInvalidate();
        })
        .catch((err: ReaderFetchError) => {
          if (!active()) return;
          const interrupted = canKeepReaderSnapshot(err);
          if (!interrupted) memory.forget(key);
          setReader(interrupted && cached
            ? {item,channelId,status:"ready",article:cached.article,continuity:"retained"}
            : {item,channelId,status:"error",continuity:interrupted?"interrupted":undefined,
                error:err.message || "抓取原文失败",failureCode:err.code});
          scheduleGlobeInvalidate();
        });
    },
    [channels, queryClient, pushLayer, scheduleGlobeInvalidate],
  );

  // ---------- 双引擎地图：Three.js GLOBAL ↔ MapLibre 国家/省/城市地图 ----------
  const clearMapTimers = useCallback(() => {
    if (mapRevealTimerRef.current !== null) {
      window.clearTimeout(mapRevealTimerRef.current);
      mapRevealTimerRef.current = null;
    }
    if (mapGlobeTimerRef.current !== null) {
      window.clearTimeout(mapGlobeTimerRef.current);
      mapGlobeTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => {
    if (mapRevealTimerRef.current !== null) window.clearTimeout(mapRevealTimerRef.current);
    if (mapGlobeTimerRef.current !== null) window.clearTimeout(mapGlobeTimerRef.current);
  }, []);

  const applyMapSnapshot = useCallback((ev: MapEngineEvent): MapEngineSnapshot => {
    const next = reduceMapEngine(mapSnapshotRef.current, ev);
    mapSnapshotRef.current = next;
    setMapSnapshot(next);
    return next;
  }, []);

  const syncSelectionForMap = useCallback(
    (target: MapTarget) => {
      const c = getCountry(target.code);
      const cid = target.channelId ?? ISO_TO_CHANNEL[target.code] ?? null;
      if (cid && channels.some((ch) => ch.id === cid)) {
        updatePrefs({ selectedId: cid });
        setGeoFocus(null);
        setFocus({ id: cid, nonce: Date.now(), ...geoPayloadForChannel(cid) });
      } else if (c) {
        updatePrefs({ selectedId: "global" });
        setDetailId(null);
        // 进入双引擎地图后不再启用 Three.js 旧版 GIBS 局部贴片；由 MapLibre 接管高清底图
        setGeoFocus(null);
        setFocus({ id: `geo:${c.id}`, nonce: Date.now(), lat: c.label[1], lon: c.label[0], span: c.span, area: c.area, hold: true });
      }
      if (typeof window !== "undefined" && window.innerWidth <= 960) {
        setMobileLeftOpen(false);
        setMobileRightOpen(false);
        popLayerFromUi("drawer");
      }
    },
    [channels, updatePrefs, geoPayloadForChannel, popLayerFromUi],
  );

  const enterCountryMap = useCallback(
    (hit: { code: string; name?: string; nameEn?: string; lat?: number; lon?: number }) => {
      const c = getCountry(hit.code);
      const code = c?.id ?? hit.code;
      if (!code) return;
      const channelId = ISO_TO_CHANNEL[code] ?? null;
      const target: MapTarget = {
        code,
        name: c ? shortCountryName(c) : hit.name || code,
        nameEn: c?.nameEn ?? hit.nameEn ?? "",
        lat: hit.lat ?? c?.label[1] ?? 0,
        lon: hit.lon ?? c?.label[0] ?? 0,
        channelId,
      };
      syncSelectionForMap(target);
      const snap = mapSnapshotRef.current;
      const leaving = snap.state === "TRANSITION_TO_GLOBE";
      const wasActive = snap.state === "MAP_ACTIVE";
      // 退场过渡中改点另一个国家：不要清掉 GLOBE_READY 计时器（否则状态机会卡在
      // TRANSITION_TO_GLOBE）。把 ENTER 记为 pending，由退场计时器兑现后再进入。
      if (!leaving) clearMapTimers();
      const req = ++mapReqRef.current;
      setMapEngineMounted(true);
      setMapTarget(target);
      setMapRevealed(wasActive);
      applyMapSnapshot({ type: "ENTER", requestId: req });
    },
    [applyMapSnapshot, clearMapTimers, syncSelectionForMap],
  );
  mapEnterRef.current = enterCountryMap;

  const handleMapReveal = useCallback(() => {
    const snap = mapSnapshotRef.current;
    if (snap.state !== "TRANSITION_TO_MAP") return;
    setMapRevealed(true);
    if (mapRevealTimerRef.current !== null) window.clearTimeout(mapRevealTimerRef.current);
    const req = snap.requestId;
    mapRevealTimerRef.current = window.setTimeout(() => {
      mapRevealTimerRef.current = null;
      const cur = mapSnapshotRef.current;
      if (cur.state !== "TRANSITION_TO_MAP" || cur.requestId !== req) return;
      applyMapSnapshot({ type: "MAP_READY", requestId: req });
    }, 840);
  }, [applyMapSnapshot]);

  const resetGlobeAfterLeave = useCallback(() => {
    // 返回全球视角：重置 Three.js 到整球视角并清掉国家详情/面板
    setDetailId(null);
    setGeoFocus(null);
    updatePrefs({ selectedId: "global" });
    focusGlobeOnChannel("global");
  }, [updatePrefs, focusGlobeOnChannel]);

  const leaveMap = useCallback(
    (_opts?: { toGlobal?: boolean }) => {
      const snap = mapSnapshotRef.current;
      if (snap.state === "GLOBAL") return;
      clearMapTimers();
      setMapRevealed(false);
      const next = applyMapSnapshot({ type: "LEAVE", requestId: snap.requestId });
      if (next.state !== "TRANSITION_TO_GLOBE") return;
      mapGlobeTimerRef.current = window.setTimeout(() => {
        mapGlobeTimerRef.current = null;
        const cur = mapSnapshotRef.current;
        if (cur.state !== "TRANSITION_TO_GLOBE") return;
        const after = applyMapSnapshot({ type: "GLOBE_READY", requestId: cur.requestId });
        if (after.state === "TRANSITION_TO_MAP") {
          // 退场动画期间用户又请求进入：兑现挂起的 ENTER（target 已是最后请求的国家）
          const req = ++mapReqRef.current;
          applyMapSnapshot({ type: "ENTER", requestId: req });
          return;
        }
        resetGlobeAfterLeave();
      }, 760);
    },
    [applyMapSnapshot, clearMapTimers, resetGlobeAfterLeave],
  );

  // 国家频道列表 / 同题报道 / 地球空白处的统一选台入口：
  // - 地图已接管（MAP_ACTIVE / 进入中）：把 MapLibre 目标同步飞到所选国家，避免左栏与地图错位；
  // - 退场中：交给状态机 pending 逻辑，退场结束后直接进入新国家；
  // - GLOBAL：保持原有行为，只驱动 Three.js 地球平滑旋转 + 自适应缩放；
  // - 在地图里选“全球综合”：退出地图回到整球视角。
  const selectChannel = useCallback(
    (id: string) => {
      // 移动端选完频道就收起抽屉，避免抽屉继续盖住地球/地图。
      if (typeof window !== "undefined" && window.innerWidth <= 960) {
        setMobileLeftOpen(false);
        setMobileRightOpen(false);
        popLayerFromUi("drawer");
      }
      const snap = mapSnapshotRef.current;
      if (id === "global") {
        updatePrefs({ selectedId: "global" });
        setGeoFocus(null);
        if (snap.state !== "GLOBAL") leaveMap();
        else focusGlobeOnChannel("global");
        return;
      }
      if (snap.state !== "GLOBAL") {
        const iso = CHANNEL_TO_ISO[id];
        const c = iso ? getCountry(iso) : null;
        if (c) {
          enterCountryMap({ code: c.id, name: shortCountryName(c), nameEn: c.nameEn, lat: c.label[1], lon: c.label[0] });
          return;
        }
      }
      updatePrefs({ selectedId: id });
      setGeoFocus(null);
      focusGlobeOnChannel(id);
    },
    [updatePrefs, popLayerFromUi, leaveMap, enterCountryMap, focusGlobeOnChannel],
  );

  const handleCountryActivateMap = useCallback(
    (hit: { code: string; name: string; lat: number; lon: number }) => {
      enterCountryMap(hit);
    },
    [enterCountryMap],
  );

  const handleZoomNearMap = useCallback(
    (hit: { code: string; name: string; lat: number; lon: number }) => {
      enterCountryMap(hit);
    },
    [enterCountryMap],
  );

  const handleMapSwitchCountry = useCallback(
    (target: MapTarget) => {
      enterCountryMap({
        code: target.code, name: target.name, nameEn: target.nameEn, lat: target.lat, lon: target.lon,
      });
    },
    [enterCountryMap],
  );

  const handleMapOpenHotSource = useCallback(
    (ev: AiHotItem) => {
      const sources = ev.sources ?? [];
      for (const src of sources) {
        for (const ch of channels) {
          const item = ch.items.find((it) => it.url === src.url);
          if (item) {
            openArticle(item, { channelId: ch.id });
            return;
          }
        }
      }
      const first = sources[0];
      if (first?.channelId) void openDetail(first.channelId);
    },
    [channels, openArticle, openDetail],
  );

  // 仅开发环境暴露验收入口：直接定位国家/离开地图，并聚合状态机与地图引擎快照
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const api = {
      enterCountry: (code: string) => {
        const c = getCountry(code);
        if (!c) return false;
        enterCountryMap({ code: c.id, name: shortCountryName(c), nameEn: c.nameEn, lat: c.label[1], lon: c.label[0] });
        return true;
      },
      leave: () => leaveMap(),
      getState: () => {
        const engine = (window as unknown as {
          __POLYGLOBE_MAP_ENGINE__?: { getSnapshot?: () => unknown };
        }).__POLYGLOBE_MAP_ENGINE__;
        return {
          machine: mapSnapshotRef.current,
          target: mapTargetRef.current,
          engine: engine?.getSnapshot?.() ?? null,
        };
      },
    };
    (window as unknown as { __POLYGLOBE_MAP__?: unknown }).__POLYGLOBE_MAP__ = api;
    return () => {
      const w = window as unknown as { __POLYGLOBE_MAP__?: unknown };
      if (w.__POLYGLOBE_MAP__ === api) delete w.__POLYGLOBE_MAP__;
    };
  }, [enterCountryMap, leaveMap]);

  const rememberReaderPosition = useCallback(() => {
    if (reader?.article && readerScrollNode.current) {
      readerMemory.current.move(readerDocumentKey(reader.item),readerScrollNode.current.scrollTop);
    }
  },[reader]);
  const closeReader = useCallback(() => {
    rememberReaderPosition();
    articleRequest.current++;
    readerAbort.current?.abort();
    readerOpenRef.current = false;
    setReader(null);
    popLayerFromUi("reader");
  }, [popLayerFromUi, rememberReaderPosition]);
  // 返回键/浏览器后退：只关栈顶一层。阅读→（详情/抽屉）→地球→退出；
  // UI 主动关闭触发的 popstate 由 suppressPopRef 抑制，不重复关层。
  useEffect(() => {
    const onPop = () => {
      if (suppressPopRef.current > 0) { suppressPopRef.current -= 1; return; }
      const layer = layerStackRef.current.pop();
      if (!layer) return;
      if (layer === "space") {
        changeSpace(false);
      } else if (layer === "reader") {
        rememberReaderPosition();
        readerOpenRef.current = false;
        articleRequest.current++;
        readerAbort.current?.abort();
        setReader(null);
      } else if (layer === "detail") {
        setDetailId(null);
        setDetailNewUrls(new Set());
      } else {
        setMobileLeftOpen(false);
        setMobileRightOpen(false);
      }
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [rememberReaderPosition,changeSpace]);
  // 阶段3.3：详情打开后滚动定位并临时高亮原条目（全量渲染无虚拟滚动）。
  useEffect(() => {
    if (!highlight || detailId !== highlight.channelId) return;
    const t = window.setTimeout(() => {
      document.querySelector(`[data-detail-url="${CSS.escape(highlight.url)}"]`)
        ?.scrollIntoView({ block: "center", behavior: "smooth" });
    }, 60);
    const clear = window.setTimeout(() => setHighlight(null), 2800);
    return () => { window.clearTimeout(t); window.clearTimeout(clear); };
  }, [highlight, detailId]);
  const viewInChannel = useCallback(() => {
    const r = reader ?? lastReaderRef.current;
    if (!r?.channelId) return;
    setHighlight({ channelId: r.channelId, url: r.item.url });
    if (layerStackRef.current.includes("detail")) {
      // 详情已在阅读下一层：关阅读即回详情，不多压历史。
      closeReader();
    } else {
      // 阅读直达详情：换栈顶 reader→detail，避免 back+push 竞态多一层。
      articleRequest.current++;
      readerAbort.current?.abort();
      readerOpenRef.current = false;
      setReader(null);
      replaceTopLayer("detail");
    }
    void openDetail(r.channelId);
  }, [reader, closeReader, openDetail, replaceTopLayer]);

  // ---------- 阅读弹窗正文翻译（2026-12-10 收窄新增） ----------
  // targetLang 在这里先声明：下面的 handleTranslateArticle 要用，
  // 而翻译 effect 在文件更靠后的位置。
  const targetLang = prefs.targetLang;
  // 点开文章默认显示原文；只有用户点了“翻译正文”才调 /api/translate-article
  // 翻当前这一篇（走缓存，译过的直接取缓存，不重复调接口）。翻译结果留在
  // readerTranslated 里，用 readerShowTranslated 在原文/译文之间切换，
  // 切换不调接口；译文进前端缓存，重开同一篇直接显示译文。
  const [readerTranslated, setReaderTranslated] = useState<string[] | null>(null);
  const [largeText, setLargeText] = useState(false);
  const [readerShowTranslated, setReaderShowTranslated] = useState(false);
  const [readerTranslating, setReaderTranslating] = useState(false);
  // 正文翻译失败时存服务端返回的真实 warning（质量校验/额度/服务不可用
  // 服务端已区分），前端不再写死“免费额度不足”误导排查
  const [readerTranslateWarning, setReaderTranslateWarning] = useState<string | null>(null);
  const readerRequest = useRef(0);
  // 译文前端缓存：重开已翻译文章直接显示译文，不重复请求（见 translationState.ts）
  const readerTranslationCache = useRef(new Map<string, string[]>());
  useEffect(() => {
    readerRequest.current++;
    const item = reader?.item;
    const hit = item && targetLang !== "orig"
      ? readerTranslationCache.current.get(readerTranslationKey(item, targetLang))
      : undefined;
    // 正文段数已变（如滚动直播更新）时不套旧译文，避免张冠李戴
    const cached = hit && (!reader?.article || hit.length === reader.article.paragraphs.length)
      ? hit : undefined;
    setReaderTranslated(cached ?? null);
    setReaderShowTranslated(!!cached);
    setReaderTranslating(false);
    setReaderTranslateWarning(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reader?.item.url, reader?.article, targetLang]);
  const channelLangOf = useCallback(
    (item: NewsItem, id?: string | null) =>
      channels.find(c => c.id === id && c.items.some(i => i.url === item.url))?.lang ??
      channels.find((c) => c.items.some((i) => i.url === item.url))?.lang ?? "en",
    [channels],
  );
  const handleTranslateArticle = useCallback(async () => {
    const r = reader ?? lastReaderRef.current;
    if (!r || r.status !== "ready" || !r.article || targetLang === "orig") return;
    // 已有译文时只切换显示，不调接口
    if (readerTranslated) {
      setReaderShowTranslated((v) => !v);
      return;
    }
    const request = ++readerRequest.current;
    setReaderTranslating(true);
    setReaderTranslateWarning(null);
    try {
      const res = await translateArticle(
        r.article.finalUrl,
        r.article.paragraphs,
        targetLang,
        channelLangOf(r.item, r.channelId),
        r.item.publicationId,
        [r.item.url, r.item.originalUrl, r.item.canonicalUrl].filter(Boolean) as string[],
        r.item.storyId,
      );
      if (request !== readerRequest.current) return;
      if (!res.ok) {
        // 诚实降级：失败留原文，显示服务端真实失败原因（不编译文）
        setReaderTranslateWarning(
          res.warning ?? "正文翻译失败，当前显示原文，未编造译文。",
        );
        return;
      }
      rememberReaderTranslation(
        readerTranslationCache.current,
        readerTranslationKey(r.item, targetLang),
        res.translated,
      );
      setReaderTranslated(res.translated);
      setReaderShowTranslated(true);
    } catch (err) {
      if (request !== readerRequest.current) return;
      // 服务端 400 等错误由 api.ts toJson 抛成 Error(message=服务端 error)，
      // 透传真实原因（如“正文过长”）；只有 fetch 本身失败（TypeError，
      // 断网/DNS）才显示网络异常，不再写死误导排查（2026-12-13）。
      const detail =
        err instanceof Error && err.message && !(err instanceof TypeError)
          ? err.message
          : "网络或服务异常";
      setReaderTranslateWarning(
        `正文翻译失败（${detail}），当前显示原文，未编造译文。`,
      );
    } finally {
      if (request === readerRequest.current) setReaderTranslating(false);
    }
  }, [reader, targetLang, readerTranslated, channelLangOf]);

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

  // Esc 关闭详情卡；阅读弹窗开着时先关阅读弹窗
  useEffect(() => {
    if (!detailId && !reader) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (reader) closeReader();
        else closeDetail();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [detailId, reader, closeDetail, closeReader]);

  // ---------- 立即刷新（兜底冷却，2026-12-19） ----------
  const snapshotAgeMs = data?.asOf ? Math.max(0, nowTick - Date.parse(data.asOf)) : null;
  const refreshCooling = refreshCooldownUntil > nowTick;
  const refreshFresh = snapshotAgeMs !== null && snapshotAgeMs < REFRESH_MIN_SNAPSHOT_AGE_MS;
  const handleRefresh = useCallback(async () => {
    const ageMs = data?.asOf ? Math.max(0, Date.now() - Date.parse(data.asOf)) : null;
    const ageMin = ageMs === null ? null : Math.floor(ageMs / 60_000);
    if (refreshCooldownUntil > Date.now() || (ageMs !== null && ageMs < REFRESH_MIN_SNAPSHOT_AGE_MS)) {
      showToast(ageMin === null ? "已是最新" : `已是最新，${ageMin} 分钟前更新`);
      return;
    }
    setRefreshing(true);
    showToast("正在刷新新闻…");
    try {
      await refreshNews();
      const until = Date.now() + REFRESH_COOLDOWN_MS;
      setRefreshCooldownUntil(until);
      setNowTick(Date.now());
      localStorage.setItem(LS_REFRESH_COOLDOWN, String(until));
      await Promise.all([
        queryClient.invalidateQueries({queryKey:["globe"]}),
        queryClient.invalidateQueries({queryKey:["hot-topics"]}),
      ]);
    } catch (err) {
      showToast(`刷新失败：${(err as Error).message}`, "error");
    } finally {
      setRefreshing(false);
    }
  }, [queryClient, showToast, data?.asOf, refreshCooldownUntil]);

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
  // 退出动画期间用 ref 里留住的最后一次内容渲染（见上面兜底注释）
  useEffect(() => {
    if (detailChannel) lastDetailChannelRef.current = detailChannel;
  }, [detailChannel]);
  useEffect(() => {
    if (reader) lastReaderRef.current = reader;
  }, [reader]);
  const renderDetailChannel = detailChannel ?? channels.find(c=>c.id===lastDetailChannelRef.current?.id);
  const current = reader ?? lastReaderRef.current;
  const liveItem = current && channels.find(c=>c.id===current.channelId)?.items.find(i=>
    current.item.publicationId ? i.publicationId===current.item.publicationId :
      !!current.item.storyId && i.storyId===current.item.storyId);
  // 阅读钉住（2026-12-19）：新快照里找不到该条目（轮换/去重/租约过滤）
  // 时回退打开时的条目继续渲染，不再自动关弹窗——此前自动关看起来像
  // 阅读中突然刷新。liveItem 在时仍用最新徽章/状态。
  const renderReader = current ? {...current,item:liveItem ?? current.item} : null;
  useEffect(()=>{
    if (reader?.status==="preview" && liveItem?.publicationId)
      openArticle(liveItem,{channelId:reader.channelId,track:false});
  },[liveItem,reader,openArticle]);
  // 阶段3.1 筛选：纯前端展示过滤，偏好持久化；不改变翻译队列
  // （翻译仍按频道全量可见标题）、未读与浏览上报。
  const newsFilter = useMemo(()=>({...prefs.filter,states:[],linkKind:"all" as const}),[prefs.filter]);
  const updateFilter = useCallback(
    (patch: Partial<NewsFilter>) =>
      setPrefs((p) => ({ ...p, filter: { ...p.filter, ...patch } })),
    [],
  );
  const detailFilterResult = useMemo(
    () => filterNews(renderDetailChannel?.items ?? [], newsFilter),
    [renderDetailChannel, newsFilter],
  );
  const detailItems = detailFilterResult.items;
  const detailSources = useMemo(
    () => sourceCounts(renderDetailChannel?.items ?? []),
    [renderDetailChannel],
  );
  const globalChannel = channels.find((c) => c.id === "global");
  // 全球流只同步时间筛选（简约不堆控件），来源/状态筛选仅详情卡。
  const globalItems = useMemo(
    () =>
      filterNews(globalChannel?.items ?? [], {
        ...DEFAULT_NEWS_FILTER,
        time: newsFilter.time,
        includeUncertain: newsFilter.includeUncertain,
        sort: "rank",
      }).items,
    [globalChannel, newsFilter.time, newsFilter.includeUncertain],
  );

  // ---------- 翻译（标题：只翻当前可见页面） ----------
  // 作用域（2026-12-10 收窄，2026-12-11 删播报后剩两处；2026-12-12 热点区
  // 加入成三处）：只翻当前可见的标题——全球流 + 打开的详情卡 + 热点区；
  // 不翻其他频道、不翻没打开的文章正文、不翻历史热点。
  // 触发点（2026-12-11 详情卡不翻译修复）：选语言 + 打开/切换详情卡。
  // 只跟 targetLang 时，选完语言再打开蒙古等频道详情卡不会再触发，详情
  // 标题一直显示原文（showTitle 回落到 it.title）——就是这次报的 bug。
  // 所以 effect 只跟 [targetLang, 详情频道 id]；开详情只补翻该详情卡里
  // 还没翻过的标题（按 translations 去重，已翻过的不重调），选语言时才全量
  // 翻当前可见两处。分批：单次上限 50 条，全球流 22 + 详情 22 = 44 条，
  // 一次调完；以前是 54 条一次调、直接 400 整批失败
  // （选中文跳中国详情时必现）。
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
  // 逐条翻译状态（远程交互优化，可见失败）：pending 翻译中 / ok 成功（双语对照）/
  // failed 失败（原文大字 + 灰色“翻译暂不可用”），不再悄悄回原文。
  // 本地增量触发保留：区分选语言（全量）vs 开/切详情卡（只补翻未翻过的标题），
  // ref 记上一次 effect 跑过的语言与详情频道。
  const [translations, setTranslations] = useState<Record<string, TransState>>({});
  const translationsRef = useRef<Record<string, TransState>>({});
  const lastTranslateLangRef = useRef<string>("orig");
  const lastTranslateDetailRef = useRef<string | null>(null);
  // 本小时翻译成功率（服务端计数，缓存命中不计分母，重启清零）
  const [translateStats, setTranslateStats] = useState<TranslateStats | null>(null);
  // 服务端标题翻译失败的真实 warning（质量校验/额度已在服务端区分），
  // 成功率提示里原样显示，不再前端写死归因
  const [translateWarning, setTranslateWarning] = useState<string | null>(null);
  const targetLangRef = useRef(targetLang);
  targetLangRef.current = targetLang;
  const mergeTranslations = useCallback((updates: Record<string, TransState>) => {
    translationsRef.current = { ...translationsRef.current, ...updates };
    setTranslations(translationsRef.current);
  }, []);
  // 一批翻译请求的结果合并：逐条 ok/failed + 成功率（多批并行时取样本最大的一份，
  // 服务端计数是累计值，样本最大的那份最新）。语言已切换则丢弃旧结果。
  const applyTranslateResults = useCallback(
    (
      lang: string,
      rs: {
        results: { url: string; translated: string; ok: boolean }[];
        stats?: TranslateStats;
        warning?: string;
      }[],
    ) => {
      if (targetLangRef.current !== lang) return;
      const updates: Record<string, TransState> = {};
      let stats: TranslateStats | undefined;
      let warning: string | undefined;
      for (const r of rs) {
        for (const res of r.results) {
          updates[res.url] = res.ok
            ? { status: "ok", text: res.translated }
            : { status: "failed" };
        }
        if (r.stats && (!stats || r.stats.attempted >= stats.attempted)) stats = r.stats;
        if (r.warning) warning = r.warning;
      }
      mergeTranslations(updates);
      if (stats) setTranslateStats(stats);
      setTranslateWarning(warning ?? null);
    },
    [mergeTranslations],
  );
  const applyTranslateFailure = useCallback(
    (lang: string, items: { url: string }[]) => {
      if (targetLangRef.current !== lang) return;
      const updates: Record<string, TransState> = {};
      for (const it of items) updates[it.url] = { status: "failed" };
      mergeTranslations(updates);
    },
    [mergeTranslations],
  );
  // 翻译降级提示可手动关闭，避免一直占位；切换语言时重新出现
  // （额度状态可能已变）。额度本身无法伪造修复（2026-12-10 移动端移植合入）。
  const [translateNoticeDismissed, setTranslateNoticeDismissed] = useState(false);
  useEffect(() => {
    setTranslateNoticeDismissed(false);
    setTranslateWarning(null);
    // 切换目标语言：旧语言译文全部作废，重新翻译。
    // 快照版本变化不清译文（2026-12-19 修复：曾把全球头条译文冲回英文）。
    translationsRef.current = {};
    setTranslations({});
  }, [targetLang]);
  // 新快照版本：只清 failed 让失败条目重试，ok/pending 保留。
  const lastVersionRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const v = data?.version;
    if (!v || lastVersionRef.current === v) return;
    const first = lastVersionRef.current === undefined;
    lastVersionRef.current = v;
    if (first) return;
    translationsRef.current = pruneFailedTranslations(translationsRef.current);
    setTranslations(translationsRef.current);
  }, [data?.version]);

  // 每次渲染记下当前可见的三处标题；翻译 effect 只在选语言 / 开详情时读它。
  // 注意详情区用 detailChannel（detailId 派生），不用 renderDetailChannel：
  // 后者在退出动画 180ms 内还留着上一次的内容，用它会在关卡时多翻一次。
  const visibleForTranslateRef = useRef<
    { channelId: string; url: string; title: string; sourceLang: string }[][]
  >([]);
  {
    const areas: {
      channelId: string;
      url: string;
      title: string;
      sourceLang: string;
    }[][] = [];
    if (globalChannel)
      areas.push(translateItems(globalChannel.items, "global", globalChannel.lang));
    if (detailChannel)
      areas.push(translateItems(detailChannel.items, detailChannel.id, detailChannel.lang));
    visibleForTranslateRef.current = areas;
  }

  // 详情频道 id（字符串，非 detailChannel 对象）：5 分钟轮询会替换 channels
  // 数组、对象身份变但 id 不变，用 id 做依赖才不会因数据刷新误触发。
  const detailChannelId = detailChannel?.id ?? null;
  useEffect(() => {
    if (targetLang === "orig") {
      lastTranslateLangRef.current = "orig";
      lastTranslateDetailRef.current = detailChannelId;
      return;
    }
    const langChanged = lastTranslateLangRef.current !== targetLang;
    const detailChanged = lastTranslateDetailRef.current !== detailChannelId;
    lastTranslateLangRef.current = targetLang;
    lastTranslateDetailRef.current = detailChannelId;
    if (!langChanged && !detailChanged) return;
    // 选语言：全量翻当前可见两处（全球流 + 详情卡）；
    // 只开/切详情：只翻该详情卡的标题，全球流不动。
    const areas = langChanged
      ? visibleForTranslateRef.current
      : detailChannel
        ? [translateItems(detailChannel.items, detailChannel.id, detailChannel.lang)]
        : [];
    // 增量去重：只翻还没翻过的 URL。选语言时旧映射是上一种语言的，作废、
    // 全量重翻；开详情时只补翻新标题，已翻过的不重调（服务端也有缓存兜底）。
    const known = langChanged ? {} : translationsRef.current;
    const missing = areas.flat().filter((it) => !(it.url in known));
    if (missing.length === 0) return;
    // 按区域打包成每批 ≤50 条的调用（同频道不拆批；单频道本身不会超 50）
    const batches: {
      channelId: string;
      url: string;
      title: string;
      sourceLang: string;
    }[][] = [];
    for (let i = 0; i < missing.length; i += 50) {
      batches.push(missing.slice(i, i + 50));
    }
    if (batches.length === 0) return;
    const lang = targetLang;
    const allItems = batches.flat();
    // 先标 pending，界面显示“翻译中…”而不是假装已译
    const pending: Record<string, TransState> = {};
    for (const it of allItems) pending[it.url] = { status: "pending" };
    mergeTranslations(pending);
    Promise.all(batches.map((items) => translateTitles(items, lang)))
      .then((rs) => applyTranslateResults(lang, rs))
      .catch(() => applyTranslateFailure(lang, allItems));
    // 只跟 [targetLang, 详情频道 id]：数据刷新、关详情都不触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetLang, detailChannelId]);

  // 打开详情卡时翻译该卡未译条目（用户主动打开的可见区域，含站内阅读入口）：
  // 已有状态（pending/ok/failed）的条目不重复请求，失败本轮不重试省额度。
  // 播报轮换仍不触发，远程收窄语义不变。
  useEffect(() => {
    if (targetLang === "orig" || !detailChannel) return;
    const lang = targetLang;
    const items = translateItems(detailChannel.items, detailChannel.id, detailChannel.lang).filter(
      (it) => !(it.url in translationsRef.current),
    );
    if (items.length === 0) return;
    const pending: Record<string, TransState> = {};
    for (const it of items) pending[it.url] = { status: "pending" };
    mergeTranslations(pending);
    translateTitles(items, lang)
      .then((r) => applyTranslateResults(lang, [r]))
      .catch(() => applyTranslateFailure(lang, items));
  }, [targetLang, detailChannel, translateItems, mergeTranslations, applyTranslateResults, applyTranslateFailure]);

  // 全球头条增量补翻：数据后到/新快照新条目/失败清掉后，只翻无状态条目。
  useEffect(() => {
    if (targetLang === "orig" || !globalChannel) return;
    const lang = targetLang;
    const items = missingTranslationItems(
      translateItems(globalChannel.items, "global", globalChannel.lang),
      translationsRef.current,
    );
    if (items.length === 0) return;
    const pending: Record<string, TransState> = {};
    for (const it of items) pending[it.url] = { status: "pending" };
    mergeTranslations(pending);
    translateTitles(items, lang)
      .then((r) => applyTranslateResults(lang, [r]))
      .catch(() => applyTranslateFailure(lang, items));
  }, [targetLang, globalChannel, data?.version, translateItems, mergeTranslations, applyTranslateResults, applyTranslateFailure]);

  // 桌面悬停迷你对照：本国第一条加入翻译队列（只加一条，不扩大范围）
  const hoverId = hover?.id ?? null;
  useEffect(() => {
    if (targetLang === "orig" || !hoverId || hoverId === "global") return;
    const ch = channels.find((c) => c.id === hoverId);
    const first = ch?.items[0];
    if (!ch || !first || first.url in translationsRef.current) return;
    const lang = targetLang;
    const items = translateItems([first], ch.id, ch.lang);
    mergeTranslations({ [first.url]: { status: "pending" } });
    translateTitles(items, lang)
      .then((r) => applyTranslateResults(lang, [r]))
      .catch(() => applyTranslateFailure(lang, items));
  }, [targetLang, hoverId, channels, translateItems, mergeTranslations, applyTranslateResults, applyTranslateFailure]);

  // ---------- 热点区翻译：关键词 + 代表标题 ----------
  // 热点是第三处标题（2026-12-12 加入）：关键词与代表标题都不走 URL 键——
  // 关键词没有独立 URL，代表标题的 URL 也可能对应另一条标题文本，
  // URL 键会串译文。所以两处都用文本键，与新闻条目互不撞车：
  //   关键词：hot-kw:<channelId>:<keyword 文本>
  //   代表标题：hot-title:<channelId>:<代表标题文本>
  // 服务端 itemKey 只是对字符串哈希、不解析 URL，合成键能全程走
  // /api/translate-titles（含缓存与复检）；键里含原文文本，缓存命中
  // 一定对应同一段原文。
  // 触发点：选语言时全量翻当前热点区；热点每 5 分钟轮询出新关键词时
  // 只补翻新增的（按 translationsRef 去重，已翻过的不重调）。
  // 源语言取该热点所属频道的 lang；同语言服务端直返原文，不烧额度。
  // 最多 8 条 × 2 处 = 16 条一次调完，不批量翻历史热点。
  const hotKwKey = (t: HotTopic) => `hot-kw:${t.channelId}:${t.keyword}`;
  const hotTitleKey = (t: HotTopic) => `hot-title:${t.channelId}:${t.representativeTitle}`;
  const hotItemsForTranslate = useCallback(
    (topics: HotTopic[]) => {
      const items: { channelId: string; url: string; title: string; sourceLang: string }[] = [];
      for (const t of topics) {
        const sl = channels.find((c) => c.id === t.channelId)?.lang ?? "en";
        if (t.keyword.trim())
          items.push({ channelId: t.channelId, url: hotKwKey(t), title: t.keyword, sourceLang: sl });
        if (t.representativeTitle.trim())
          items.push({
            channelId: t.channelId,
            url: hotTitleKey(t),
            title: t.representativeTitle,
            sourceLang: sl,
          });
      }
      return items;
    },
    [channels],
  );
  useEffect(() => {
    if (targetLang === "orig" || hotTopics.length === 0) return;
    const lang = targetLang;
    const missing = hotItemsForTranslate(hotTopics).filter(
      (it) => !(it.url in translationsRef.current),
    );
    if (missing.length === 0) return;
    const pending: Record<string, TransState> = {};
    for (const it of missing) pending[it.url] = { status: "pending" };
    mergeTranslations(pending);
    translateTitles(missing, lang)
      .then((r) => applyTranslateResults(lang, [r]))
      .catch(() => applyTranslateFailure(lang, missing));
    // 语言切换时清译文的 effect 在前面先跑，本 effect 随后全量重翻；
    // 5 分钟轮询数据更新（hotTopics 身份变）时只补翻新增关键词。
  }, [targetLang, hotTopics, hotItemsForTranslate, mergeTranslations, applyTranslateResults, applyTranslateFailure]);

  // 纯文本标题（aria-label 等）：译文优先，失败/未译回原文
  const showTitle = useCallback(
    (it: NewsItem) => {
      if (targetLang === "orig") return it.title;
      const st = translations[it.url];
      return st?.status === "ok" ? st.text : it.title;
    },
    [targetLang, translations],
  );

  // 标题渲染（可见失败）：full=译文大字+原文小字双语对照 / 失败原文大字+灰字；
  // inline=单行（播报区/悬停卡对照行），失败只加灰色标记，不撑高布局。
  const renderTitle = useCallback(
    (it: NewsItem, variant: "full" | "inline" = "full") => {
      if (targetLang === "orig") return <>{it.title}</>;
      const st = translations[it.url];
      if (!st) return <>{it.title}</>;
      if (st.status === "pending") {
        return (
          <>
            {it.title}
            <span className="title-pending">翻译中…</span>
          </>
        );
      }
      if (st.status === "failed") {
        return (
          <>
            {it.title}
            <span className="title-failed">翻译暂不可用</span>
          </>
        );
      }
      if (variant === "inline" || st.text === it.title) return <>{st.text}</>;
      return (
        <>
          <span className="title-main">{st.text}</span>
          <span className="title-orig">{it.title}</span>
        </>
      );
    },
    [targetLang, translations],
  );

  // 热点区标题渲染：与 renderTitle 同一套可见失败语义（ok 双语对照 /
  // failed 原文 + 灰字 / pending 原文 + 翻译中…），只改键——按文本键
  // 查 translations，不按 URL。关键词在同一行内显示（CSS 另有
  // .hot-keyword .title-main/.title-orig 行内规则）。
  const renderHotText = useCallback(
    (text: string, key: string) => {
      if (targetLang === "orig") return <>{text}</>;
      const st = translations[key];
      if (!st) return <>{text}</>;
      if (st.status === "pending") {
        return (
          <>
            {text}
            <span className="title-pending">翻译中…</span>
          </>
        );
      }
      if (st.status === "failed") {
        return (
          <>
            {text}
            <span className="title-failed">翻译暂不可用</span>
          </>
        );
      }
      if (st.text === text) return <>{st.text}</>;
      return (
        <>
          <span className="title-main">{st.text}</span>
          <span className="title-orig">{text}</span>
        </>
      );
    },
    [targetLang, translations],
  );

  // 热点区纯文本标题（aria-label 等）：译文优先，失败/未译回原文
  const showHotText = useCallback(
    (text: string, key: string) => {
      if (targetLang === "orig") return text;
      const st = translations[key];
      return st?.status === "ok" ? st.text : text;
    },
    [targetLang, translations],
  );

  // 本小时翻译成功率文案：样本 <10 不给假精确数字
  const translateRateText =
    translateStats && translateStats.attempted >= 10 && translateStats.rate !== null
      ? `本小时综合翻译成功率 ${Math.round(translateStats.rate * 100)}%`
      : "本小时翻译样本不足";
  // 全局提示只在成功率跌破 50% 且样本足够时出现，可手动关闭；
  // 逐条状态才是常驻的诚实信号。
  const showTranslateNotice =
    targetLang !== "orig" &&
    !translateNoticeDismissed &&
    translateStats !== null &&
    translateStats.attempted >= 10 &&
    translateStats.rate !== null &&
    translateStats.rate < 0.5;

  // ---------- 全球流点击：阶段3.3 一次点击直达文章 ----------
  const openGlobalItem = useCallback(
    (item: NewsItem) => {
      const owner = channels.find(
        (c) => c.id !== "global" && c.items.some((i) => i.url === item.url),
      );
      openArticle(item, { channelId: owner ? owner.id : "global" });
    },
    [channels, openArticle],
  );
  // ---------- AI 精选点击：按 channelId + 原文链接在当前快照定位原条目打开；找不到则回退打开该频道 ----------
  const openAiSelectionItem = useCallback(
    (it: AiSelectionItem) => {
      const ch = channels.find((c) => c.id === it.channelId) ?? channels.find((c) => c.id === "global");
      const target =
        ch?.items.find((x) => (x.canonicalUrl || x.originalUrl || x.url) === it.url) ??
        ch?.items.find((x) => normalizeUrl(x.url) === normalizeUrl(it.url));
      if (target) {
        openArticle(target, { channelId: ch!.id });
        return;
      }
      showToast("该条已不在当前列表中，已打开所属频道", "info");
      void openDetail(it.channelId);
    },
    [channels, openArticle, openDetail, showToast],
  );

  // ---------- 热点点击：直达代表文章，无法回连明确降级开频道 ----------
  const openHotTopic = useCallback(
    (t: HotTopic) => {
      const rep = t.representative;
      if (rep?.direct) {
        openArticle(rep.item, { channelId: rep.channelId });
        return;
      }
      showToast(rep?.degradeReason ?? "代表文章已不在当前列表，已打开所属频道", "info");
      if (rep) setHighlight({ channelId: rep.channelId, url: rep.item.url });
      void openDetail(rep?.channelId ?? t.channelId);
    },
    [openArticle, openDetail, showToast],
  );

  // ---------- 清除记忆 ----------
  const clearMemory = useCallback(() => {
    localStorage.removeItem(LS_PREFS);
    localStorage.removeItem(LS_SEARCH_HISTORY);
    localStorage.removeItem(LS_SCROLL);
    scroll.current = { left: 0, right: 0, topics: 0 };
    if (leftListRef.current) leftListRef.current.scrollTop = 0;
    if (rightStreamRef.current) rightStreamRef.current.scrollTop = 0;
    if (hotListRef.current) hotListRef.current.scrollTop = 0;
    setFeed("headlines");
    setFolded({});
    setPrefs(DEFAULT_PREFS);
    setSearchHistory([]);
    showToast("已清除记忆并恢复默认设置（主题保留）", "success");
  }, [showToast]);

  // R-03：NEW 标记只看服务端（c.hasNew 由服务端 newUrls 决定），
  // 前端不再用 clearedNew 覆盖——读后刷新出新内容，NEW 会重新出现。
  // 2026-12-10：NEW 只给全球新闻（id === "global"），其他频道即使
  // 服务端返回旧数据，前端也不显示。地球光晕、频道列表、HUD
  // 都走这个函数，所以一处设门就全站生效。
  const effectiveHasNew = useCallback(
    (c: Channel) => c.id === "global" && c.hasNew,
    [],
  );

  // 频道级新消息标记与条目使用一致的中文短标签。
  // （远程 clearedNewUrls 版已丢弃：本地以服务端 newUrls + NEW 只给 global 为准）
  const newBadge = useCallback(
    (c: Channel) =>
      effectiveHasNew(c) ? (
        <span className="badge-new">
          新{c.newCount > 1 ? ` ${c.newCount}` : ""}
        </span>
      ) : null,
    [effectiveHasNew],
  );

  // 文章搜索（2026-12-18 Ethan 拍板）：有搜索词时直接列命中文章，
  // 匹配标题/译文标题/来源/摘要/频道名；同文多频道去重（优先国家频道）；
  // 标题命中优先，其次按发布时间新→旧；上限 50 条并明示总命中数。
  const searchResults = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return { total: 0, rows: [] as { item: NewsItem; channel: Channel }[] };
    const byKey = new Map<string, { item: NewsItem; channel: Channel; titleHit: boolean }>();
    for (const c of channels) {
      const channelHit = c.name.toLowerCase().includes(q) || c.en.toLowerCase().includes(q);
      for (const it of c.items) {
        const tr = translations[it.url];
        const titleHit = it.title.toLowerCase().includes(q) ||
          (tr?.status === "ok" && tr.text.toLowerCase().includes(q));
        if (!titleHit && !channelHit &&
            !it.source.toLowerCase().includes(q) &&
            !(it.summary ?? "").toLowerCase().includes(q)) continue;
        const key = it.storyId || it.publicationId || it.url;
        const prev = byKey.get(key);
        if (!prev || (prev.channel.id === "global" && c.id !== "global"))
          byKey.set(key, { item: it, channel: c, titleHit: titleHit || !!prev?.titleHit });
      }
    }
    const all = [...byKey.values()].sort((a, b) =>
      Number(b.titleHit) - Number(a.titleHit) ||
      (Date.parse(b.item.publishedAt ?? "") || 0) - (Date.parse(a.item.publishedAt ?? "") || 0));
    return { total: all.length, rows: all.slice(0, 50) };
  }, [channels, query, translations]);

  const visibleChannels = nearOnly ? filteredChannels.filter(c=>near.includes(c.id)) : filteredChannels;
  const renderChannel = (c: Channel, idx: number) => (
    <div
      key={c.id}
      className={`channel-row pg-reveal ${hoverId === c.id || prefs.selectedId === c.id ? "selected" : ""}`}
      style={{ "--i": Math.min(idx, 10) } as CSSProperties}
    >
      {/* 语义化 button（P0-1）：主按钮选中频道，右侧“查看头条”是独立按钮，不嵌套 */}
      <button
        type="button"
        className="channel-row-main"
        onClick={() => selectChannel(c.id)}
        aria-current={prefs.selectedId === c.id ? "true" : undefined}
        aria-label={`${c.name}，${c.items.length} 条头条${effectiveHasNew(c) ? "，有新头条" : ""}`}
      >
        <span className="channel-name">{c.name}</span>
        {newBadge(c)}
        <span className="channel-count">{c.items.length}</span>
      </button>
      <button
        type="button"
        className="btn small"
        onClick={(e) => {
          e.stopPropagation();
          openDetail(c.id);
        }}
        disabled={!c.items.length} aria-label={`查看${c.name}头条`}
      >
        查看头条
      </button>
    </div>
  );

  const searching = !!query.trim();
  useLayoutEffect(() => {
    if (leftListRef.current) leftListRef.current.scrollTop = 0;
  }, [query]);
  const groups = new Map<string, Channel[]>();
  for (const c of visibleChannels) {
    const region = searching ? "搜索结果" : c.id === "global" ? "" : regions.get(c.id) ?? "其他";
    if (!groups.has(region)) groups.set(region, []);
    groups.get(region)!.push(c);
  }
  const timeline = useMemo(()=>channels.map(c=>({
    channel:c,items:filterNews(c.items,{...DEFAULT_NEWS_FILTER,time:newsFilter.time}).items,
  })),[channels,newsFilter.time]);
  const globeChannels = useMemo(()=>timeline.filter(t=>t.items.length>0).map(({channel:c,items})=>{
    let ok=0,total=0;
    if(prefs.layers.rates) for(const item of items){
      const status=translations[item.url]?.status;
      if(status==="ok") ok++;
      if(status==="ok"||status==="failed") total++;
    }
    return {id:c.id,name:c.name,lat:c.lat,lon:c.lon,hasNew:effectiveHasNew(c),heat:items.length,
      band:rateBand(ok,total,!!c.supplyLimited),ok,total};
  }),[timeline,effectiveHasNew,prefs.layers.rates,translations]);
  const hoveredCountry=globeChannels.find(c=>c.id===hoverId);
  const events=useMemo(()=>{
    const groups=new Map<string,{title:string,ids:Set<string>,sources:Set<string>,first:number}>();
    for(const {channel,items} of timeline) for(const it of items){
      if(!it.eventId || (it.eventSize??0)<2) continue;
      const g=groups.get(it.eventId)??{title:it.title,ids:new Set<string>(),sources:new Set<string>(),first:Infinity};
      if(channel.id!=="global") g.ids.add(channel.id);
      if(it.source) g.sources.add(it.source);
      if(it.publishedAtKind==="exact" && it.publishedAt){
        const ms=Date.parse(it.publishedAt);
        if(ms<g.first){g.first=ms;g.title=it.title;}
      }
      groups.set(it.eventId,g);
    }
    return [...groups].filter(([,g])=>g.ids.size && (!nearOnly || [...g.ids].some(id=>near.includes(id))));
  },[timeline,nearOnly,near]);
  const copyView=async()=>{
    if(!controls.current) return showToast("地球尚未就绪");
    const url=viewLink(new URL(location.href),controls.current.read(),prefs.layers,prefs.selectedId,newsFilter.time);
    try{await navigator.clipboard.writeText(url);setLinkFallback("");showToast("已复制当前地球视图","success");}
    catch{setLinkFallback(url);}
  };

  const issPos = useMemo(()=>iss?.available ? { lat: iss.lat, lon: iss.lon } : null,[iss]);

  const totalItems = channels.reduce((n, c) => n + c.items.length, 0);
  const historyCount = channels.reduce((n,c)=>n+c.items.filter(i=>i.historical).length,0);
  const fullCount = channels.reduce((n,c)=>n+c.items.filter(i=>i.publicationId).length,0);

  // ---------- 悬停迷你对照：保守同题匹配（不做全量聚类）----------
  // 同归一化 URL，或标题归一化后相同/高度相似（字符 bigram Jaccard ≥0.85），
  // 才算同一条；宁可漏配，不错配。无同题不硬凑对照行。
  const hoverChannel =
    hover && hover.id !== "global"
      ? channels.find((c) => c.id === hover.id)
      : undefined;
  const hoverItem = hoverChannel?.items[0];
  const titleNorm = (t: string) =>
    t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const titleSimilar = (a: string, b: string) => {
    const na = titleNorm(a);
    const nb = titleNorm(b);
    if (!na || !nb) return false;
    if (na === nb) return true;
    if (Math.min(na.length, nb.length) < 12) return false;
    const grams = (t: string) => {
      const set = new Set<string>();
      for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
      return set;
    };
    const ga = grams(na);
    const gb = grams(nb);
    let inter = 0;
    for (const g of ga) if (gb.has(g)) inter++;
    return inter / (ga.size + gb.size - inter) >= 0.85;
  };
  const sameStory = (a: NewsItem, b: NewsItem) =>
    normalizeUrl(a.url) === normalizeUrl(b.url) || titleSimilar(a.title, b.title);
  const hoverGlobalMatch =
    hoverItem && globalChannel
      ? globalChannel.items.find((it) => sameStory(it, hoverItem))
      : undefined;
  const hoverCountryCount = hoverItem
    ? channels.filter(
        (c) => c.id !== "global" && c.items.some((it) => sameStory(it, hoverItem)),
      ).length
    : 0;

  // 复用同一组控件，改变窗口宽度时只移动工具，不卸载地球。
  const observationTools = (
    <div className="observation-tools" role="group" aria-label="地球观测工具">
      <div className="view-tools">
        <button type="button" className="btn small" onClick={() => controls.current?.reset()}>
          {desktop && <UiIcon name="north" />}正北复位
        </button>
        <button type="button" className="btn small" onClick={copyView}>
          {desktop && <UiIcon name="link" />}复制视图链接
        </button>
      </div>
      {linkFallback && (
        <div className="view-link">
          <input readOnly aria-label="视图链接" value={linkFallback} onFocus={e => e.target.select()} />
          <button type="button" className="icon-btn" aria-label="关闭视图链接" onClick={() => setLinkFallback("")}>
            <UiIcon name="close" />
          </button>
        </div>
      )}
      <LayerPanel desktop={desktop} count={Object.values(prefs.layers).filter(Boolean).length - Number(prefs.layers.autoRotate)}>
        {([
          ["markers","国家标记"],["labels","国家标签"],["arcs","聚焦弧线"],
          ["daylight","昼夜光照"],["sun","太阳"],["moon","月球"],["aurora","极光"],["particles","热度粒子"],["iss","ISS 标记"],
          ["rates","翻译成功率"],["autoRotate","自动旋转"],
        ] as [keyof GlobeLayers,string][]
        ).map(([key, label]) => (
          <label key={key} className="toggle">
            <input
              type="checkbox"
              checked={prefs.layers[key]}
              onChange={(e) => updateLayers({ [key]: e.target.checked, ...(key==="rates" && e.target.checked ? {markers:true} : {}) })}
            />
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M2 12Q12 -3 22 12Q12 27 2 12Z"/><circle cx="12" cy="12" r="3"/>{!prefs.layers[key] && <path d="M3 3L21 21"/>}</svg>{label}
          </label>
        ))}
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
          <label className="toggle">头条窗口
            <select value={newsFilter.time} onChange={e=>updatePrefs({filter:{...newsFilter,time:e.target.value as TimeFilter}})}>
              {Object.entries({all:"全部","1h":"1 小时","6h":"6 小时","24h":"24 小时","date-only":"仅日期",uncertain:"时间不确定"}).map(([key,name])=><option key={key} value={key}>{name}</option>)}
            </select>
          </label>
          <small>日出开场为模拟镜头。观景时日月按 UTC 方位显示，可能在视野外或被遮挡。开关不影响地球日照。</small>
          {prefs.layers.moon && <small>月相按 UTC 估算，月面来自 NASA LRO。</small>}
          {prefs.layers.aurora && <small>{auroraStatus} · 夜侧高纬最明显，帷幕形态、流动和颜色为模拟。</small>}
          {prefs.layers.daylight && <small>夜灯来自 NASA 2016 年卫星合成图，云层为历史影像，均非实时。</small>}
          {prefs.layers.particles && <small>粒子密度示意窗口内头条量，扩散方向无实际含义。减少动态效果时暂停。</small>}
      </LayerPanel>
      <label className="near-only toggle">
        <input type="checkbox" checked={nearOnly} onChange={e => setNearOnly(e.target.checked)} />
        只看当前半球
      </label>
    </div>
  );

  const credits = !spaceView && (
    <div className="earth-credits">
      <span title="Natural Earth 海陆边界 · NASA Earth Observatory Blue Marble 2004 年 7 月 · 历史云图模拟漂移，不代表实时天气">NASA · 2002 历史云图</span>{renderedLayers.daylight && " · UTC 日照 · 2016 夜灯"}
    </div>
  );

  return (
    <div className={spaceView ? "app app-space-view" : "app"}>
      {/* ---------- 顶栏（液态玻璃） ---------- */}
      <GlassCard {...panelGlass} className="topbar rounded-panel" role="banner">
        {/* 数据刷新/轮询进行中：顶部 2px 不定进度条，不阻塞操作。
            注意：刷新按钮的 POST（refreshing）期间 globe 查询还未开始，
            之前进度条只跟 globeQuery.isFetching，刷新那几秒顶栏是空的；
            改为 refreshing 或 isFetching 任一成立即显示。 */}
        {(globeQuery.isFetching || refreshing) && <div className="pg-progress" aria-hidden />}
        <div className="brand">
          <button
            className="icon-btn mobile-only"
            onClick={() => toggleMobileDrawer("left")}
            aria-label={mobileLeftOpen ? "关闭频道栏" : "打开频道栏"}
            aria-expanded={mobileLeftOpen}
          >
            <UiIcon name="menu" />
            <span className="mobile-btn-label">频道</span>
          </button>
          <span className="brand-title"><UiIcon name="globe" />POLYGLOBE 3D <span className="brand-sub">· 情报图层</span></span>
          <span className="brand-meta">
            {data ? (
              <>
                <CountUp value={channels.length} /> 个频道 · <CountUp value={totalItems} /> 条头条 · {fullCount} 篇站内全文
                {historyCount>0 && <> · 含 {historyCount} 条历史原文</>}
              </>
            ) : (
              "加载中…"
            )}
            {!desktop && data?.refreshing && <span> · 刷新中…</span>}
            {data?.frozen && <span> · 数据截至 {fmtTime(data.frozen.snapshotAsOf)}，刷新失败中，显示最后快照</span>}
          </span>
        </div>
        <div className="topbar-actions">
          {prefs.layers.iss && <span className="iss-chip" title={iss && iss.available ? `高度 ${iss.altKm} km · 速度 ${iss.velKmS} km/s · ${fmtTleAge(iss.tleAgeMs)}` : iss && !iss.available ? `${iss.reason}${iss.tleAgeMs !== undefined ? `（${fmtTleAge(iss.tleAgeMs)}）` : ""}` : ""}>
            <UiIcon name="satellite" /> ISS{" "}
            {iss && iss.available
              ? `${iss.lat.toFixed(2)}°, ${iss.lon.toFixed(2)}° · ${iss.altKm} km`
              : "位置暂不可用"}
          </span>}
          <select
            className="control"
            value={targetLang}
            onChange={(e) => handleLanguageChange(e.target.value)}
            aria-label="翻译语言"
            title="只翻译当前可见的标题（全球流 + 详情卡 + 热点区），同时切换到该语言国家的头条；切频道不自动翻译"
          >
            {LANGS.map((l) => (
              <option key={l.code} value={l.code}>
                {l.code === "orig" ? "原文" : `译：${l.name}`}
              </option>
            ))}
          </select>
          <button type="button" className="btn toolbar-action" onClick={handleRefresh}
            aria-disabled={refreshCooling || refreshFresh}
            style={refreshCooling || refreshFresh ? {opacity:0.55} : undefined}
            title={refreshCooling || refreshFresh
              ? `已是最新${snapshotAgeMs === null ? "" : `，${Math.floor(snapshotAgeMs / 60_000)} 分钟前更新`}`
              : "立即刷新"}>
            <UiIcon name="refresh" className={refreshing ? "pg-spinning" : undefined} />{refreshCooling || refreshFresh ? "已是最新" : "立即刷新"}
          </button>
          <button type="button" className="btn toolbar-action"
            onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
            aria-label="切换主题"
          >
            <UiIcon name={theme === "dark" ? "sun" : "moon"} />
            {theme === "dark" ? "浅色" : "深色"}
          </button>
          <button
            className="icon-btn mobile-only"
            onClick={() => toggleMobileDrawer("right")}
            aria-label={mobileRightOpen ? "关闭全球头条流" : "打开全球头条流"}
            aria-expanded={mobileRightOpen}
          >
            <UiIcon name="headlines" />
            <span className="mobile-btn-label">头条</span>
          </button>
        </div>
      </GlassCard>

      {showTranslateNotice && (
        <div className="notice" role="status">
          <span>
            翻译成功率较低（{translateRateText}），失败条目已逐条标注并显示原文，未伪造翻译。
            {translateWarning ? `${translateWarning} ` : ""}
            可配置 TRANSLATION_API_KEY 走 LLM 翻译，或切回“原文”。
          </span>
          <button
            className="icon-btn notice-close"
            aria-label="关闭翻译提示"
            onClick={() => setTranslateNoticeDismissed(true)}
          >
            <UiIcon name="close" />
          </button>
        </div>
      )}

      {/* R-12 pending：库里还没任何快照时显示骨架/等待态，而非“0 条”报错；
          只有已有快照却 0 条（拉取失败）时才显示红色空快照提示。 */}
      {(globeQuery.isLoading || data?.pending) && totalItems === 0 && (
        <div className="notice" role="status">
          正在准备新闻数据…（首次启动在读内置快照或拉取新闻，请稍等）
        </div>
      )}


      {!globeQuery.isLoading && data && !data.pending && totalItems === 0 && (
        <div className="notice" role="status">暂无可展示的报道，新闻更新后会自动显示。</div>
      )}

      {/* 移动端抽屉遮罩：点遮罩关闭任一抽屉；窄屏时 z-index 62，高于顶栏（60）、低于侧栏抽屉（65）。
          2026-12-11 修：延迟卸载播淡出（见 drawerBackdrop），不再关闭瞬间消失。 */}
      {drawerBackdrop.mounted && (
        <button
          className={`drawer-backdrop${drawerBackdrop.exiting ? " drawer-backdrop-out" : ""}`}
          aria-label="关闭抽屉"
          onClick={closeMobileDrawers}
        />
      )}

      <div className="main">
        {/* ---------- 左栏：图层 + 频道（液态玻璃） ---------- */}
        <GlassCard {...panelGlass} className={`sidebar left rounded-panel ${prefs.leftCollapsed && !mobileLeftOpen ? "collapsed" : ""} ${mobileLeftOpen ? "mobile-open" : ""}`} role="complementary" aria-label="频道与图层">
          <div className="sidebar-head">
            <span>{desktop ? "国家频道" : "频道与图层"}</span>
            {!desktop && <small>{totalItems} 条 · {fullCount} 篇站内全文{historyCount>0 && <><br/>含 {historyCount} 条历史原文</>}</small>}
            <button
              className="icon-btn"
              onClick={() =>
                isMobileViewport()
                  ? closeMobileDrawers()
                  : updatePrefs({ leftCollapsed: !prefs.leftCollapsed })
              }
              aria-label={prefs.leftCollapsed && !mobileLeftOpen ? "展开侧栏" : "收起侧栏"}
            >
              <UiIcon name={prefs.leftCollapsed && !mobileLeftOpen ? "right" : "left"} />
            </button>
          </div>
          {(!prefs.leftCollapsed || mobileLeftOpen) && (
            <>
              <div className="search-box">
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === "Enter") commitSearch();
                    if (e.key === "Escape" && query) { e.stopPropagation(); setQuery(""); }
                  }}
                  placeholder="搜索文章、来源或国家…"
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
              {!desktop && observationTools}
              {prefs.layers.rates && <div className="rate-key">
                <div>翻译成功率 · 本次会话 / 当前窗口</div>
                <div>成功标题 ÷ 有结果的标题 {hoveredCountry && hoveredCountry.band<3 && ` · ${hoveredCountry.name} ${hoveredCountry.ok}/${hoveredCountry.total}`}</div>
                {bands.map(([label,color],i)=><span key={label} className={hoveredCountry?.band===i?"active":""}><i style={{background:color}}/>{label}</span>)}
              </div>}
              <div className="channel-list" ref={leftListRef} onScroll={e => saveScroll("left", e.currentTarget)}>
                {events.length>0 && <details className="topic-list" onToggle={()=>setTopicIds(undefined)}>
                  <summary>同题报道 · {events.length}</summary>
                  {events.map(([id,g])=>{
                    const ids=[...g.ids].filter(key=>!nearOnly||near.includes(key));
                    return <button key={id} className={ids.includes(hoverId??prefs.selectedId??"")?"active":""}
                      onMouseEnter={()=>setTopicIds(ids)} onMouseLeave={()=>setTopicIds(undefined)}
                      onFocus={()=>setTopicIds(ids)} onBlur={()=>setTopicIds(undefined)}
                      onClick={()=>{setTopicIds(undefined);selectChannel(ids[0]);}}>
                      {g.title}<small>{[...g.sources].join("、")} · {Number.isFinite(g.first)?"最早已知发布 "+new Date(g.first).toLocaleString():"首发时间未知"}</small>
                    </button>;
                  })}
                </details>}
                {globeQuery.isLoading && <div className="empty">正在拉取新闻…</div>}
                {globeQuery.isError && (
                  <div className="empty">
                    新闻加载失败：{(globeQuery.error as Error).message}
                    <button className="btn small" onClick={() => queryClient.invalidateQueries({ queryKey: ["globe"] })}>
                      重试
                    </button>
                  </div>
                )}
                {searching && !globeQuery.isLoading && (
                  <section className="region" aria-label="文章搜索结果">
                    <div role="status" className="region-title">
                      文章搜索结果 · 共命中 {searchResults.total} 篇{searchResults.total > searchResults.rows.length ? `，显示前 ${searchResults.rows.length} 篇` : ""}
                    </div>
                    {searchResults.rows.map(({ item: it, channel: c }) => (
                      <button key={(it.storyId || it.url) + c.id} type="button" className="stream-item search-result"
                        onClick={() => openArticle(it, { channelId: c.id })} title={fullReadHint(it)}>
                        <span className="stream-body">
                          <span className="stream-title">{renderTitle(it)}</span>
                          <span className="stream-meta">
                            <ReaderStateBadge item={it} /> {c.name}频道 · <span className="stream-source">{it.source}</span> · {fmtItemTime(it)}{relativeTime(it) ? ` · ${relativeTime(it)}` : ""}
                          </span>
                        </span>
                      </button>
                    ))}
                    {searchResults.total === 0 && (
                      <div className="empty">没有匹配的文章，换个关键词试试
                        <button type="button" className="chip" onClick={() => setQuery("")}>清除搜索</button>
                      </div>
                    )}
                  </section>
                )}
                {!searching && Array.from(groups, ([region, rows]) => {
                  if (!region) return rows.map(renderChannel);
                  const open = searching || !folded[region];
                  return (
                    <section className="region" key={region} aria-label={region}>
                      {searching ? (
                        <div role="status" className="region-title">搜索结果 · {rows.length} 个频道</div>
                      ) : (
                        <button type="button" className="region-title" aria-expanded={open}
                          onClick={() => setFolded(prev => ({ ...prev, [region]: !prev[region] }))}>
                          {region}<span>{rows.length}</span>
                        </button>
                      )}
                      {open && rows.map(renderChannel)}
                    </section>
                  );
                })}
                {!searching && visibleChannels.length === 0 && !globeQuery.isLoading && (
                  <div className="empty">{channels.length ? "没有匹配的频道" : "正在连接频道…"}</div>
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

        {/* ---------- 舞台：3D 地球 + 双引擎地图（GLOBAL ↔ MAP_ACTIVE） ---------- */}
        <main
          className={`stage ${mapSnapshot.state !== "GLOBAL" ? "stage-map-active" : ""}`}
          data-map-state={mapSnapshot.state}
          data-map-revealed={mapRevealed ? "true" : "false"}
          aria-label={spaceView ? "深空观景" : mapSnapshot.state === "MAP_ACTIVE" ? `${mapTarget?.name ?? ""}地图视图` : "地球新闻视图"}
        >
          {/* R-11：地球渲染失败（无 WebGL 等）时错误边界兜底，不整页白屏 */}
          <div className="globe-stage-layer" aria-hidden={mapSnapshot.state !== "GLOBAL"}>
            <ErrorBoundary label="地球">
              <Suspense
                fallback={
                  <div className="globe-mount globe-loading" aria-busy="true">
                    正在加载 3D 地球…
                  </div>
                }
              >
                <Globe
                  controls={controls} initialView={initialView} highlight={topicIds}
                  onHemisphere={nearOnly?setNear:undefined}
                  channels={globeChannels}
                  selectedId={prefs.selectedId}
                  focus={focus}
                  geoCode={spaceView || mapSnapshot.state !== "GLOBAL" ? null : geoFocus?.code ?? (prefs.selectedId ? CHANNEL_TO_ISO[prefs.selectedId] ?? null : null)}
                  onCountryClick={spaceView ? undefined : selectGeoCountry}
                  onCountryActivate={spaceView ? undefined : handleCountryActivateMap}
                  onZoomNear={spaceView ? undefined : handleZoomNearMap}
                  // 地图加载/预载期间仍让地球把聚焦动画播完，交叉淡入时镜头运动连续；
                  // 地图完全显露后再暂停 Three.js 停帧省 GPU。
                  paused={mapSnapshot.state === "MAP_ACTIVE" || (mapSnapshot.state === "TRANSITION_TO_MAP" && mapRevealed)}
                  layers={renderedLayers}
                  spaceView={spaceView}
                  solarSource={solarSource}
                  auroraStatus={auroraStatus}
                  onAuroraStatus={setAuroraStatus}
                  onSolarSource={setSolarSource}
                  iss={issPos}
                  rotationSpeed={prefs.rotationSpeed}
                  detailOpen={detailId !== null}
                  readerOpen={readerModal.mounted}
                  // 点地球上的国家（标记或标签）：选中 + 转到居中 + 直接打开头条详情卡
                  onSelect={(id) => { if (!spaceView) void openDetail(id); }}
                  // 点中空白球面：回到全球综合总览，空闲后恢复自动旋转
                  onEmptyClick={spaceView ? undefined : () => selectChannel("global")}
                  // 桌面悬停迷你对照（卡片不挡点击，点击仍进详情卡→站内阅读）
                  onHover={spaceView ? undefined : setHover}
                  // 2.0 第五阶段：质量档位变化时通知 App 降玻璃 live（Low 档 → 非 live）
                  onQualityTier={handleQualityTier}
                />
              </Suspense>
            </ErrorBoundary>
          </div>
          {mapEngineMounted && (
            <Suspense
              fallback={
                mapSnapshot.state !== "GLOBAL" ? (
                  <div className="map-engine-boot" role="status">
                    正在加载双引擎地图…
                  </div>
                ) : null
              }
            >
              <MapEngine
                state={mapSnapshot.state}
                requestId={mapSnapshot.requestId}
                revealed={mapRevealed}
                target={mapTarget}
                channels={channels}
                globalChannel={globalChannel ?? null}
                hotItems={aiHotQuery.data?.available ? aiHotQuery.data.items : []}
                onReveal={handleMapReveal}
                onLeave={leaveMap}
                onSwitchCountry={handleMapSwitchCountry}
                onOpenArticle={(item, channelId) => openArticle(item, { channelId })}
                onOpenHotSource={handleMapOpenHotSource}
              />
            </Suspense>
          )}
          {!spaceView && geoFocus && mapSnapshot.state === "GLOBAL" && (
            <GeoCountryPanel
              info={geoFocus}
              onClose={() => { setGeoFocus(null); selectChannel("global"); }}
              onAskAI={(prompt) => setAiAsk({ prompt, nonce: Date.now() })}
              onReset={() => selectChannel("global")}
            />
          )}
          <button
            type="button"
            className="space-view-toggle"
            ref={spaceToggle}
            aria-label={spaceView ? "退出观景" : "深空观景"}
            aria-pressed={spaceView}
            onClick={() => {
              setHover(null);
              if (spaceView) exitSpace();
              else {
                pushLayer("space");
                changeSpace(true);
              }
            }}
          >
            <UiIcon className="space-view-symbol" name={spaceView ? "close" : "orbit"} />
            {spaceView ? "退出观景" : "深空观景"}
          </button>
          {!spaceView && renderedLayers.aurora && auroraStatus && <span role="status" className="polar-status">{auroraStatus}</span>}
          <div className="hud">
            {selectedChannel ? (
              <>
                <span className="hud-channel">
                  <strong key={selectedChannel.id} className="pg-swap">{selectedChannel.name}</strong>
                  <span key={`n-${selectedChannel.id}`} className="pg-swap"><CountUp value={selectedChannel.items.length} /> 条头条</span>
                  {effectiveHasNew(selectedChannel) && <span className="badge-new">NEW</span>}
                </span>
                  {!prefs.layers.rates && <span className="hud-legend" aria-label="地球标记图例">
                  <span className="lg-item"><i className="lg-dot lg-sel" />选中</span>
                  <span className="lg-item"><i className="lg-dot lg-new" />有新头条</span>
                  <span className="lg-item"><i className="lg-dot lg-plain" />频道</span>
                    {prefs.layers.iss && <span className="lg-item"><i className="lg-dot lg-iss" />ISS</span>}
                  </span>}
                <span className="hud-hint">拖动旋转 · 滚轮/捏合缩放 · 点击国家打开头条</span>
              </>
            ) : (
              <span>拖动地球查看各国头条</span>
            )}
          </div>
        </main>

        {/* ---------- 右栏：全球头条流（液态玻璃） ---------- */}
        <GlassCard {...panelGlass} className={`sidebar right rounded-panel ${prefs.rightCollapsed && !mobileRightOpen ? "collapsed" : ""} ${mobileRightOpen ? "mobile-open" : ""}`} role="complementary" aria-label="全球头条流">
          <div className="sidebar-head">
            {showRightPanel && (
              <FeedTabs current={feed} onSelect={setFeed} visibleCount={globalItems.length}
                totalCount={globalChannel?.items.length ?? 0} topicCount={hotQuery.data?.length}
                aiCount={aiSelectionQuery.data?.available ? aiSelectionQuery.data.items.length : undefined}
                hotCount={aiHotQuery.data?.available ? aiHotQuery.data.items.length : undefined} />
            )}
            <button
              className="icon-btn"
              onClick={() =>
                isMobileViewport()
                  ? closeMobileDrawers()
                  : updatePrefs({ rightCollapsed: !prefs.rightCollapsed })
              }
              aria-label={prefs.rightCollapsed && !mobileRightOpen ? "展开侧栏" : "收起侧栏"}
            >
              <UiIcon name={prefs.rightCollapsed && !mobileRightOpen ? "left" : "right"} />
            </button>
          </div>
          {showRightPanel && (
            <section className="feed-panel" role="tabpanel" id="headlines-panel"
              aria-labelledby="headlines-tab" hidden={feed !== "headlines"}>
              <div className="filter-row" role="group" aria-label="全球流时间筛选">
                {([["all", "全部"], ["1h", "近1小时"], ["6h", "近6小时"], ["24h", "近24小时"], ["date-only", "仅有日期"], ["uncertain", "时间不确定"]] as [TimeFilter, string][]).map(([v, label]) => (
                  <button key={v} type="button" className={`chip ${newsFilter.time === v ? "active" : ""}`}
                    aria-pressed={newsFilter.time === v} onClick={() => updateFilter({ time: v })}>{label}</button>
                ))}
              </div>
              <div className="stream" ref={rightStreamRef} onScroll={e => saveScroll("right", e.currentTarget)}>
                {globalItems.map((it, idx) => (
                  <button
                    key={it.url}
                    type="button"
                    className="stream-item pg-reveal" data-publication={it.publicationId}
                    style={{ "--i": Math.min(idx, 10) } as CSSProperties}
                    onClick={() => openGlobalItem(it)}
                    aria-label={`${showTitle(it)}，${it.source}`}
                  >
                    <span className="stream-rank">
                      {it.rank}
                      {globalChannel?.newUrls.includes(normalizeUrl(it.url)) && (
                        <span className="badge-item-new">新</span>
                      )}
                    </span>
                    <span className="stream-body">
                      <span className="stream-title">{renderTitle(it)}</span>
                      <span className="stream-meta">
                        <bdi className="stream-source">{it.source}</bdi> · <bdi>{fmtItemTime(it)}</bdi>{" "}
                        <ReaderStateBadge item={it} /> <EventBadge item={it} />
                      </span>
                    </span>
                  </button>
                ))}
                {!globalChannel && <div className="empty">暂无数据</div>}
                {globalChannel && !globalChannel.items.length && <div className="empty">暂无全球头条</div>}
                {globalChannel && globalChannel.items.length>0 && globalItems.length === 0 && (
                  <div className="empty">当前时间筛选下无条目
                    <button type="button" className="chip" onClick={() => updateFilter({ time: "all" })}>清除时间筛选</button>
                  </div>
                )}
              </div>
            </section>
          )}
          {showRightPanel && (
            <section className="feed-panel" role="tabpanel" id="topics-panel"
              aria-labelledby="topics-tab" hidden={feed !== "topics"}>
              <div className="hot-head">最近 3 小时与此前 21 小时对比</div>
              <div className="hot-topics" ref={hotListRef} onScroll={e => saveScroll("topics", e.currentTarget)}>
                {hotQuery.isError && <div className="empty" role="status">
                  {hotTopics.length ? "热点更新失败，保留上次结果" : "热点暂时无法加载"}
                  <button type="button" className="btn small" onClick={() => void hotQuery.refetch()}>重试</button>
                </div>}
                {hotQuery.isError && !hotTopics.length ? null : hotQuery.isLoading ? (
                  <div className="empty">正在计算热点…</div>
                ) : hotTopics.length === 0 ? (
                  <div className="empty">暂无突发热点，数据积累中</div>
                ) : (
                  <ol className="hot-list">
                    {hotTopics.map((t, idx) => (
                      <li
                        key={t.keyword}
                        className="pg-reveal"
                        style={{ "--i": Math.min(idx, 10) } as CSSProperties}
                      >
                        <button
                          type="button"
                          className="hot-item" data-publication={t.representative?.item.publicationId}
                          onClick={() => openHotTopic(t)}
                          aria-label={`${showHotText(t.representativeTitle, hotTitleKey(t))}，${t.reason}`}
                        >
                          <span className="hot-keyword">{renderHotText(t.keyword, hotKwKey(t))}</span>
                          <span className="hot-score">升温 ×{t.score.toFixed(1)} 倍</span>
                          <span className="hot-title">{renderHotText(t.representativeTitle, hotTitleKey(t))}</span>
                          <span className="hot-reason">{t.reason}</span>
                          <span className="hot-meta">
                            {(t.channelNames ?? []).join("、") || `${t.channelCount} 个频道`}
                            {t.sourceCount ? ` · ${t.sourceCount} 家媒体` : ""}
                            {` · 近 3 小时 ${t.recentCount} 次 · 基线 ${t.baselineCount} 次 · 浏览 ${t.viewCount} 次`}
                            {t.representative && !t.representative.direct
                              ? " · 代表文章真实地址未解析，点击打开所属频道"
                              : !t.representative
                                ? " · 代表文章已不在当前列表，点击打开所属频道"
                                : " · 点击直达代表文章"}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="hot-channel-btn"
                          onClick={() => void openDetail(t.channelId)}
                        >
                          查看该频道
                        </button>
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            </section>
          )}
          {showRightPanel && (
            <section className="feed-panel" role="tabpanel" id="ai-panel"
              aria-labelledby="ai-tab" hidden={feed !== "ai"}>
              <div className="ai-scroll">
                <AiSelectionPanel
                  data={aiSelectionQuery.data}
                  isLoading={aiSelectionQuery.isLoading}
                  isError={aiSelectionQuery.isError}
                  onRetry={() => void aiSelectionQuery.refetch()}
                  onOpen={openAiSelectionItem}
                />
              </div>
            </section>
          )}
          {showRightPanel && (
            <section className="feed-panel" role="tabpanel" id="hot-panel"
              aria-labelledby="hot-tab" hidden={feed !== "hot"}>
              <div className="ai-scroll">
                <AiHotBoard
                  data={aiHotQuery.data}
                  isLoading={aiHotQuery.isLoading}
                  isError={aiHotQuery.isError}
                  onRetry={() => void aiHotQuery.refetch()}
                />
              </div>
            </section>
          )}
          {showRightPanel && (
            <section className="feed-panel" role="tabpanel" id="x-panel"
              aria-labelledby="x-tab" hidden={feed !== "x"}>
              {feed === "x" && (
                <ErrorBoundary label="X 实时动态" fallback={
                  <div className="empty" role="status">X 实时动态暂时不可用，原有新闻与地球功能不受影响。</div>
                }>
                  <Suspense fallback={<div className="empty">正在加载 X 实时动态…</div>}>
                    <XFeedPanel targetLang={targetLang} />
                  </Suspense>
                </ErrorBoundary>
              )}
            </section>
          )}
        </GlassCard>
      </div>



      {/* ---------- 桌面悬停迷你对照（不挡点击，边缘自动翻转，只一张） ----------
          pointer-events:none，点击穿透到地球标记，仍走原有
          onSelect → 详情卡 → 站内阅读路径。 */}
      {!spaceView && hover && hoverChannel && hoverItem && !detailModal.mounted && !readerModal.mounted && (
        <div
          className="hover-card"
          style={{
            left:
              hover.x + 316 > window.innerWidth
                ? Math.max(8, hover.x - 316)
                : hover.x + 16,
            top: Math.min(Math.max(8, hover.y - 12), Math.max(8, window.innerHeight - 170)),
          }}
          aria-hidden="true"
        >
          <div className="hover-card-name">{hoverChannel.name}</div>
          <div className="hover-card-title">{renderTitle(hoverItem)}</div>
          {hoverGlobalMatch && (
            <div className="hover-card-global">
              全球频道同题：{renderTitle(hoverGlobalMatch, "inline")}
              {hoverCountryCount > 1 && <> · 共 {hoverCountryCount} 国报道</>}
            </div>
          )}
        </div>
      )}

      {/* ---------- 详情卡（液态玻璃 frozen：首帧背景快照冻结复用，地球停渲
          期间不重拍，避免 WebGL 画布读回交替造成地球透出屏闪） ----------
          退出动画：关闭后保留挂载 180ms 播出场动画（pg-modal-out）再卸载 */}
      {detailModal.mounted && renderDetailChannel && (
        <div ref={detailWrapRef} className={detailModal.exiting ? "pg-modal-out" : "pg-modal-in"}>
          <div className="modal-backdrop" onClick={closeDetail}>
          <GlassCard
            {...panelGlass}
            frozen
            className="detail-card rounded-panel"
            role="dialog"
            aria-modal="true"
            aria-label={`${renderDetailChannel.name} 头条`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="detail-head">
              <div>
                <h2>
                  {renderDetailChannel.name} 头条 <span className="detail-sub">共 {renderDetailChannel.items.length} 篇</span>
                  {renderDetailChannel.source === "gdelt" && (
                    <span className="detail-sub"> · 备用源 · GDELT</span>
                  )}
                  {renderDetailChannel.source === "publisher" && (
                    <span className="detail-sub"> · 媒体直供</span>
                  )}
                </h2>
                <div className="detail-meta">
                  {renderDetailChannel.fetchedAt && <>更新于 {fmtTime(renderDetailChannel.fetchedAt)} · </>}{renderDetailChannel.en}
                  {" · "+renderDetailChannel.items.filter(i=>i.publicationId).length+" 篇站内全文"}
                  {targetLang !== "orig" && <> · {translateRateText}</>}
                </div>
                {renderDetailChannel.supplyLimited && (
                  <div className="supply-limited-note">
                    来源供给受限 · {renderDetailChannel.supplyLimited}
                  </div>
                )}
                <button type="button" className="chip detail-filters-toggle"
                  aria-expanded={detailFiltersOpen}
                  onClick={() => setDetailFiltersOpen((v) => !v)}>
                  筛选{isFilterActive(newsFilter) ? " · 已筛选" : ""} {detailFiltersOpen ? "▴" : "▾"}
                </button>
                <div className={`detail-filters${detailFiltersOpen ? " open" : ""}`}>
                  <div className="filter-row" role="group" aria-label="排序">
                    {([["readable", "全文优先"], ["rank", "按排名"], ["latest", "最新"]] as const).map(([v, label]) => (
                      <button key={v} type="button" className={`chip ${newsFilter.sort === v ? "active" : ""}`}
                        aria-pressed={newsFilter.sort === v} onClick={() => updateFilter({ sort: v })}
                        title={v === "readable" ? "站内全文排在前面" : v === "latest" ? "按发布时间排序" : undefined}>{label}</button>
                    ))}
                    <span className="filter-count">筛后 {detailItems.length} / 共 {detailFilterResult.total} 篇</span>
                    {isFilterActive(newsFilter) && (
                      <button type="button" className="chip" onClick={() => updateFilter({ ...DEFAULT_NEWS_FILTER, sort: newsFilter.sort })}>清除筛选</button>
                    )}
                  </div>
                  <div className="filter-row" role="group" aria-label="时间筛选">
                    {([["all", "全部时间"], ["1h", "近1小时"], ["6h", "近6小时"], ["24h", "近24小时"], ["date-only", "仅有日期"], ["uncertain", "时间不确定"]] as [TimeFilter, string][]).map(([v, label]) => (
                      <button key={v} type="button" className={`chip ${newsFilter.time === v ? "active" : ""}`}
                        aria-pressed={newsFilter.time === v} onClick={() => updateFilter({ time: v })}
                        title={v === "date-only" ? "只有日期、没有精确发布时间，不参与小时级判断" : undefined}>{label}</button>
                    ))}
                    {(newsFilter.time === "1h" || newsFilter.time === "6h" || newsFilter.time === "24h") && (
                      <button type="button" className={`chip ${newsFilter.includeUncertain ? "active" : ""}`}
                        aria-pressed={newsFilter.includeUncertain}
                        onClick={() => updateFilter({ includeUncertain: !newsFilter.includeUncertain })}>
                        含时间不确定{detailFilterResult.uncertainExcluded > 0 ? `（另有 ${detailFilterResult.uncertainExcluded} 条未计入）` : ""}
                      </button>
                    )}
                    {detailFilterResult.dateOnlyExcluded > 0 && (
                      <span className="filter-note">另有 {detailFilterResult.dateOnlyExcluded} 条仅有日期未计入小时筛选</span>
                    )}
                  </div>
                  <div className="filter-row" role="group" aria-label="来源筛选">
                    <button type="button" className={`chip ${newsFilter.sources.length === 0 ? "active" : ""}`}
                      aria-pressed={newsFilter.sources.length === 0} onClick={() => updateFilter({ sources: [] })}>全部来源</button>
                    {detailSources.map(({ source, count }) => (
                      <button key={source} type="button" className={`chip ${newsFilter.sources.includes(source) ? "active" : ""}`}
                        aria-pressed={newsFilter.sources.includes(source)}
                        onClick={() => updateFilter({ sources: newsFilter.sources.includes(source) ? newsFilter.sources.filter((x) => x !== source) : [...newsFilter.sources, source] })}>
                        {source} {count}
                      </button>
                    ))}
                  </div>

                </div>
              </div>
              <button className="icon-btn" onClick={closeDetail} aria-label="关闭">
                <UiIcon name="close" />
              </button>
            </div>
            {CHANNEL_TO_ISO[renderDetailChannel.id] && (
              <div className="detail-briefing-wrap">
                <AiBriefingBlock iso={CHANNEL_TO_ISO[renderDetailChannel.id]} />
              </div>
            )}
            <ol className="detail-list">
              {detailItems.length === 0 && (
                <li className="empty">当前筛选下无条目（筛后 0 / 共 {detailFilterResult.total} 篇）
                  <button type="button" className="chip" onClick={() => updateFilter({ ...DEFAULT_NEWS_FILTER, sort: newsFilter.sort })}>清除筛选</button>
                </li>
              )}
              {detailItems.map((it, idx) => (
                <li
                  key={it.url}
                  className="pg-reveal"
                  style={{ "--i": Math.min(idx, 10) } as CSSProperties}
                >
                  <button
                    type="button"
                    className={`detail-link${highlight?.channelId === renderDetailChannel.id && highlight.url === it.url ? " detail-highlight" : ""}`}
                    data-detail-url={it.url} data-publication={it.publicationId}
                    onClick={() => openArticle(it, { channelId: renderDetailChannel.id })}
                    title={fullReadHint(it)}
                  >
                    <span className="detail-rank">{it.rank}</span>
                    {detailNewUrls.has(normalizeUrl(it.url)) && (
                      <span className="badge-item-new">新</span>
                    )}
                    <ReaderStateBadge item={it} /> <EventBadge item={it} />
                    <span className="detail-title">{renderTitle(it)}</span>
                    <span className="detail-source">
                      {it.source} · {fmtItemTime(it)}{relativeTime(it) ? ` · ${relativeTime(it)}` : ""}
                    </span>
                  </button>
                </li>
              ))}
            </ol>
            {/* 移动端卡死修复：底部显眼关闭按钮兜底，不只依赖右上角 ✕ 与遮罩 */}
            <div className="detail-foot">
              <button type="button" className="btn detail-close-btn" onClick={closeDetail}>
                关闭
              </button>
            </div>
          </GlassCard>
          </div>
        </div>
      )}

      {/* ---------- 站内阅读弹窗（液态玻璃 frozen，盖在详情卡之上） ----------
          退出动画：同详情卡，关闭后保留挂载 180ms 播出场动画再卸载 */}
      {readerModal.mounted && renderReader && (
        <div ref={readerWrapRef} className={readerModal.exiting ? "pg-modal-out" : "pg-modal-in"}>
          <div className="modal-backdrop modal-backdrop-top" onClick={closeReader}>
          <GlassCard
            {...panelGlass}
            frozen
            className="reader-card rounded-panel"
            role="dialog"
            aria-modal="true"
            aria-label="站内阅读"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="reader-toolbar">
              <span className="reader-channel">
                {renderReader.channelId ? (channels.find(c => c.id === renderReader.channelId)?.name ?? renderReader.channelId) + "频道" : "站内阅读"}
              </span>
              <span role="status">
                {renderReader.status==="preview" ? "原文阅读" : renderReader.status==="ready" ? (renderReader.article?.unverified ? (renderReader.article.summaryOnly ? "仅摘要，非全文" : "未验证全文") : renderReader.article?.summaryOnly ? "仅摘要，非全文" : "已验证全文") : renderReader.status==="error" ? "暂不可读" : "正在读取原文"}
              </span>
              <button type="button" className="btn small reader-size" aria-pressed={largeText}
                aria-label="大字阅读" title="大字阅读" onClick={() => setLargeText(v => !v)}>大字</button>
              <button className="icon-btn" onClick={closeReader} aria-label="关闭阅读">
                <UiIcon name="close" />
              </button>
            </div>
            {renderReader.continuity && (
              <aside className="reader-connection" aria-live="polite">
                <span>{renderReader.continuity === "reconnecting"
                  ? renderReader.article ? "正在重连，暂显示本次会话保存的内容。" : "站内连接暂时中断，正在重连…"
                  : renderReader.continuity === "retained"
                  ? "站内连接暂时中断，当前是本次会话保存的内容。"
                  : "暂时无法连接站内阅读，可以稍后重试或打开原文。"}</span>
                {renderReader.continuity !== "reconnecting" && (
                  <button className="btn small" onClick={() => {
                    const selected = reader ?? renderReader;
                    openArticle(selected.item,{channelId:selected.channelId,track:false});
                  }}>再试一次</button>
                )}
              </aside>
            )}
            <div ref={readerScrollNode} className="reader-scroll" key={renderReader.item.url} tabIndex={0} role="region" aria-label="文章内容"
              onScroll={e => {
                if (reader?.article && !readerRestore.current && reader.item.url === renderReader.item.url) {
                  readerMemory.current.move(readerDocumentKey(reader.item),e.currentTarget.scrollTop);
                }
              }}>
              <header className="reader-heading">
                <h2 className="reader-title" dir="auto">
                  {renderReader.status === "ready" && renderReader.article ? (
                    targetLang === "orig" ? (
                      renderReader.article.title
                    ) : translations[renderReader.item.url]?.status === "ok" &&
                      (translations[renderReader.item.url] as { text: string }).text !==
                        renderReader.article.title ? (
                      <>
                        <span className="title-main">
                          {(translations[renderReader.item.url] as { text: string }).text}
                        </span>
                        <span className="title-orig" dir="auto">{renderReader.article.title}</span>
                      </>
                    ) : translations[renderReader.item.url]?.status === "failed" ? (
                      <>
                        {renderReader.article.title}
                        <span className="title-failed">翻译暂不可用</span>
                      </>
                    ) : translations[renderReader.item.url]?.status === "pending" ? (
                      <>
                        {renderReader.article.title}
                        <span className="title-pending">翻译中…</span>
                      </>
                    ) : (
                      renderReader.article.title
                    )
                  ) : (
                    renderTitle(renderReader.item)
                  )}
                </h2>
                <div className="reader-byline">
                  <bdi>{renderReader.item.source}</bdi>
                  <span>{fmtItemTime(renderReader.item)}</span>
                  {renderReader.article?.unverified && (
                    <span className="reader-unverified-badge" role="status">
                      {renderReader.article.summaryOnly ? "仅摘要，非全文" : "未验证全文，可能不完整"}
                    </span>
                  )}
                  {renderReader.channelId && (
                    <button type="button" className="btn small" onClick={viewInChannel}>在频道中查看</button>
                  )}
                </div>
                <div className="reader-times">
                  {renderReader.article?.publishedAt && (
                    <span>原文发表于 {fmtTime(renderReader.article.publishedAt)}</span>
                  )}
                  {renderReader.article && (
                    <span>{renderReader.article.summaryOnly ? "RSS 更新于" : "正文抓取于"} {fmtTime(renderReader.article.fetchedAt)}</span>
                  )}
                  {targetLang !== "orig" && renderReader.article && <span role="status">{
                    readerTranslating ? "本篇翻译中…" : readerTranslateWarning ? "本篇翻译失败，保留原文"
                      : readerTranslated ? "本篇译文已取得" : "本篇当前显示原文"
                  }</span>}
                </div>
              </header>
              {renderReader.status === "ready" && renderReader.article && targetLang !== "orig" && (
                <div className="reader-translate-bar">
                  <button
                    type="button"
                    className="btn small"
                    onClick={handleTranslateArticle}
                    disabled={readerTranslating}
                    aria-label={readerShowTranslated ? "显示原文" :
                      renderReader.article.summaryOnly && renderReader.article.summaryKind !== "rss-body" ? "翻译摘要" : "翻译正文"}
                  >
                      {readerTranslating
                      ? "翻译中…"
                      : readerShowTranslated
                        ? "显示原文"
                        : renderReader.article.summaryOnly && renderReader.article.summaryKind !== "rss-body"
                          ? "翻译摘要" : "翻译正文"}
                  </button>
                  <span className="reader-translate-hint">
                    {readerTranslated
                      ? readerShowTranslated
                        ? "译文已缓存，可随时切回原文"
                        : "当前显示原文"
                      : renderReader.article.summaryOnly && renderReader.article.summaryKind !== "rss-body"
                        ? "仅翻译原媒体摘要" : "仅翻译本篇正文"}
                  </span>
                </div>
              )}
              {/* 阶段2.3：背景解释区挂阅读弹窗；开关关/无数据时不渲染，与阶段1一致 */}
              <ExplanationBlock
                explanation={renderReader.item.explanation}
                insufficient={renderReader.item.explainState === "insufficient"}
              />
              {readerTranslateWarning && (
                <div className="notice" role="status">
                  {readerTranslateWarning}
                  {renderReader.article && /^https?:\/\//i.test(renderReader.article.finalUrl) && targetLang !== "orig" && (
                    <a target="_blank" rel="noopener noreferrer"
                      href={"https://translate.google.com/translate?" + new URLSearchParams({
                        sl: "auto", tl: targetLang === "zh-Hans" ? "zh-CN" : targetLang,
                        u: renderReader.article.finalUrl,
                      })}> 用 Google 翻译打开原网页 ↗</a>
                  )}
                </div>
              )}
              <div className="reader-body" data-large={largeText}>
                {renderReader.status === "loading" && (
                  <div className="reader-skeleton" role="status" aria-label="正在加载原文">
                    <div className="sk-line" style={{ width: "92%" }} />
                    <div className="sk-line" style={{ width: "98%" }} />
                    <div className="sk-line short" />
                    <div className="sk-line" style={{ width: "88%" }} />
                    <div className="empty">正在读取原文…</div>
                  </div>
                )}
                {renderReader.status === "ready" && renderReader.article && (
                  <>
                    {renderReader.article.images.length > 0 && (
                      <img
                        className="reader-img"
                        src={renderReader.article.images[0].src}
                        alt={renderReader.article.images[0].alt || "原文配图"}
                        onError={(e) => {
                          (e.target as HTMLImageElement).style.display = "none";
                        }}
                      />
                    )}
                    <ReaderBody
                      paragraphs={
                        readerShowTranslated && readerTranslated
                          ? readerTranslated
                          : renderReader.article.paragraphs
                      }
                    />
                    {renderReader.article.truncated && (
                      <div className="notice" role="status">
                        {renderReader.article.liveBlog
                          ? `原文为滚动直播，仅显示最新部分（共 ${renderReader.article.originalParagraphCount ?? renderReader.article.paragraphs.length} 段）。`
                          : `正文过长，仅显示前 ${renderReader.article.paragraphs.length} 段（共 ${renderReader.article.originalParagraphCount ?? renderReader.article.paragraphs.length} 段）。`}
                        完整内容见下方原文链接。
                      </div>
                    )}
                    <div className="reader-foot">
                      原文来源 ·{" "}
                      <a href={renderReader.article.finalUrl} target="_blank" rel="noreferrer">
                        {new URL(renderReader.article.finalUrl).hostname}
                      </a>
                      {renderReader.article.canonicalUrl &&
                        renderReader.article.canonicalUrl !== renderReader.article.finalUrl &&
                        `（规范地址：${new URL(renderReader.article.canonicalUrl).hostname}）`}
                      {renderReader.article.summaryOnly && "（全文可能需登录或订阅）"}
                    </div>
                  </>
                )}
                {(renderReader.status==="preview" || renderReader.status==="error" ||
                  (renderReader.continuity==="reconnecting" && !renderReader.article)) && <section className="reader-preview">
                  {renderReader.item.summary && <><strong>媒体摘要</strong><p dir="auto">{renderReader.item.summary}</p></>}
                  <p role="status">{renderReader.item.historical
                    ? "历史报道 · 上次采集于 "+fmtTime(renderReader.item.lastSeenAt)+"。更新已超时，仅提供媒体原文链接。"
                    : renderReader.item.readerState==="publisher-only"
                    ? "这篇报道仅提供原文链接，请前往媒体网站阅读。"
                    : renderReader.status==="error" && renderReader.error
                    ? "站内抓取失败：" + renderReader.error + "。可前往媒体网站阅读原文。"
                    : "站内暂时没有可用全文，可前往媒体网站阅读原文。"}</p>
                  <a className="btn" href={renderReader.item.url} target="_blank" rel="noopener noreferrer">打开原文 ↗ · {renderReader.item.sourceDomain}</a>
                  {renderReader.item.summary && <p className="reader-translate-hint">上方为媒体摘要，非全文；原文可能需登录或订阅。</p>}
                </section>}
              </div>
            </div>
            {/* 移动端卡死修复：阅读弹窗底部关闭按钮不分状态（加载中/失败态
                也要有），不只依赖右上角 ✕ 与遮罩 */}
            <div className="detail-foot">
              <button type="button" className="btn detail-close-btn" onClick={closeReader}>
                关闭阅读
              </button>
            </div>
          </GlassCard>
          </div>
        </div>
      )}

      {desktop && !spaceView ? (
        <footer className="observation-bar">
          <SnapshotStatus pending={globeQuery.isLoading || !!data?.pending}
            available={!!data?.hasData && totalItems > 0}
            refreshing={globeQuery.isFetching || refreshing || !!data?.refreshing}
            failed={globeQuery.isError} updatedAt={fmtTime(data?.asOf)} />
          {observationTools}
          {credits}
        </footer>
      ) : credits}
      {toast && (
        <div
          key={toastId}
          className={`toast toast-${toast.kind} ${toastLeaving ? "toast-leaving" : ""}`}
          role="status"
          aria-live="polite"
        >
          {toast.msg}
        </div>
      )}
    </div>
  );
}
