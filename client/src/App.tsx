import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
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
  type Article,
  type Channel,
  type GlobeData,
  type HotTopic,
  type IssPosition,
  type NewsItem,
  type TranslateStats,
} from "./api";
import type { GlobeLayers } from "./Globe";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { GlassButton, GlassCard } from "./components/liquid-glass/index";

// R-15：Three.js 打包 839kB 单包，首屏必须全量下载。Globe 动态加载，
// 首屏先出列表与头条，地球加载完成后再出现；弱网移动端首屏更快。
const Globe = lazy(() => import("./Globe"));
import CountUp from "./components/CountUp";
import { useDelayedUnmount } from "./hooks/useMotion";
import { useFocusTrap } from "./hooks/useFocusTrap";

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

/** R-06：TLE 年龄文案（前端在 ISS 悬浮提示里显示缓存有多旧）。 */
function fmtTleAge(ms?: number): string {
  if (ms === undefined || ms < 0) return "";
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `TLE ${mins} 分钟前更新`;
  return `TLE 约 ${Math.round(ms / 3600000)} 小时前更新`;
}

/** 站内阅读失败码中文说明（与服务端 resolveUrl.ts 的 failureCode 对应）。 */
function failureLabel(code: string): string {
  const map: Record<string, string> = {
    "google-news": "Google News 中转链接",
    "invalid-url": "链接无效",
    "http-error": "原文站返回错误",
    timeout: "抓取超时",
    blocked: "原文站拒绝访问",
    "title-mismatch": "标题不一致",
    "no-content": "未提取到正文",
    "js-required": "页面依赖 JavaScript",
    paywall: "疑似付费墙",
  };
  return map[code] ?? code;
}

export default function App() {
  const queryClient = useQueryClient();
  const [theme, setTheme] = useState<"dark" | "light">(loadTheme);
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs);
  const [focus, setFocus] = useState<{ id: string; nonce: number } | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  // 站内阅读（2026-12-10 加）：详情卡标题不再直接跳外链，点开后由服务端
  // 抓原文正文、在站内弹窗里读，解决“没代理打不开 Google News 原文”问题。
  const [reader, setReader] = useState<{
    item: NewsItem;
    status: "loading" | "ready" | "error";
    article?: Article;
    error?: string;
    failureCode?: string;
  } | null>(null);
  // 打开详情卡瞬间拍下的未读新内容快照：逐条“新”标记按它渲染，
  // 这样打开卡片清除频道级标记后，本次阅读仍能看到是哪几条是新的。
  const [detailNewUrls, setDetailNewUrls] = useState<Set<string>>(new Set());
  // 退出动画兜底（2026-12-10 动效验收修）：closeDetail/closeReader 会立刻把
  // detailId/reader 置 null；若弹窗渲染条件直接依赖它们，useDelayedUnmount
  // 的 180ms 保留挂载会被立即卸载抵消，出场动画永远播不出来。ref 留住
  // 最后一次的内容，退出动画期间仍按它渲染。
  const lastDetailChannelRef = useRef<Channel | null>(null);
  const lastReaderRef = useRef<typeof reader>(null);
  const [broadcastIdx, setBroadcastIdx] = useState(0);
  const [query, setQuery] = useState("");
  const [searchHistory, setSearchHistory] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(LS_SEARCH_HISTORY) ?? "[]");
    } catch {
      return [];
    }
  });
  // 手动选台后暂停自动播报：60 秒内不轮换，60 秒后恢复。时间戳放 ref，
  // 避免每次渲染都重建轮换定时器（2026-12-10 移动端移植合入）。
  const broadcastHoldUntilRef = useRef(0);
  const [broadcastPaused, setBroadcastPaused] = useState(false);
  // Toast：带成功/失败态（kind）与退出动画（先播 180ms 出场再卸载）
  const [toast, setToast] = useState<{ msg: string; kind: "info" | "success" | "error" } | null>(null);
  const [toastLeaving, setToastLeaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [mobileLeftOpen, setMobileLeftOpen] = useState(false);
  const [mobileRightOpen, setMobileRightOpen] = useState(false);
  // 桌面悬停迷你对照：国家 id + 标记屏幕坐标（Globe 节流上报，移开传 null）
  const [hover, setHover] = useState<{ id: string; x: number; y: number } | null>(null);
  // 打开详情卡/站内阅读时清掉悬停态，关卡后不残留旧位置的悬停卡
  useEffect(() => {
    if (detailId !== null) setHover(null);
  }, [detailId]);
  const leftListRef = useRef<HTMLDivElement>(null);
  const rightStreamRef = useRef<HTMLDivElement>(null);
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

  const showToast = useCallback((msg: string, kind: "info" | "success" | "error" = "info") => {
    window.clearTimeout(toastTimer.current);
    setToastLeaving(false);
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

  // ---------- 热点发现：每 5 分钟拉一次；无数据时返回 []，显示空态不编榜单 ----------
  const hotQuery = useQuery({
    queryKey: ["hot-topics"],
    queryFn: fetchHotTopics,
    refetchInterval: 5 * 60 * 1000,
    retry: 1,
  });
  const hotTopics: HotTopic[] = hotQuery.data ?? [];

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
  // 同步修复（2026-12-10 移动端移植）：轮换不再只改 broadcastIdx，而是改
  // selectedId，地球、HUD、底部播报三处都以 selectedId 为准，不再各走各的。
  // 手动选台后 60 秒内暂停轮换，过期后恢复。
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const channelsRef = useRef(channels);
  channelsRef.current = channels;
  useEffect(() => {
    if (!prefs.autoBroadcast || channels.length === 0) return;
    setBroadcastPaused(Date.now() < broadcastHoldUntilRef.current);
    const t = window.setInterval(() => {
      if (Date.now() < broadcastHoldUntilRef.current) {
        setBroadcastPaused(true);
        return;
      }
      setBroadcastPaused(false);
      const list = channelsRef.current;
      if (list.length === 0) return;
      const cur = list.findIndex((c) => c.id === prefsRef.current.selectedId);
      const next = list[(cur + 1) % list.length];
      if (!next) return;
      setBroadcastIdx(list.findIndex((c) => c.id === next.id));
      setFocus({ id: next.id, nonce: Date.now() });
      updatePrefs({ selectedId: next.id });
    }, 9000);
    return () => window.clearInterval(t);
  }, [prefs.autoBroadcast, channels.length, updatePrefs]);
  // 播报频道 = 选中频道（唯一事实来源），不再用独立的 broadcastIdx 派生。
  // broadcastIdx 仅保留为“上一次轮换位置”的同步记录，供芯片点击等复用。
  const selectedChannelForBroadcast =
    channels.find((c) => c.id === prefs.selectedId) ?? channels[0];
  const broadcastChannel = selectedChannelForBroadcast;

  // ---------- 选择国家：只选中 + 转过去，不开详情卡 ----------
  // 用户手动选台：同步 broadcastIdx，并暂停自动播报 60 秒。
  const selectChannel = useCallback(
    (id: string, opts?: { pauseBroadcast?: boolean }) => {
      const idx = channels.findIndex((c) => c.id === id);
      if (idx >= 0) setBroadcastIdx(idx);
      if (opts?.pauseBroadcast !== false) {
        broadcastHoldUntilRef.current = Date.now() + 60_000;
        setBroadcastPaused(true);
      }
      // 移动端选完频道就收起抽屉，避免抽屉继续盖住地球和播报区。
      if (typeof window !== "undefined" && window.innerWidth <= 960) {
        setMobileLeftOpen(false);
        setMobileRightOpen(false);
      }
      updatePrefs({ selectedId: id });
      setFocus({ id, nonce: Date.now() });
    },
    [channels, updatePrefs],
  );

  // 移动端抽屉的“收起”：应关闭抽屉，而不是把抽屉折成桌面版 44px 窄条
  // （窄条在移动端仍占 fixed 位置，内容被条件渲染隐藏，搜索框等
  // 在抽屉里看不见、点不到——此前浏览器检测报 covered 的根因之一）。
  const closeMobileDrawers = useCallback(() => {
    setMobileLeftOpen(false);
    setMobileRightOpen(false);
  }, []);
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
      setDetailId(id);
      // 移动端卡死修复：打开详情自动关抽屉，不让抽屉留在详情卡下面堆叠
      setMobileLeftOpen(false);
      setMobileRightOpen(false);
      // 打开详情卡也是手动选台：同步播报位置并暂停自动播报 60 秒，
      // 避免阅读中途底部播报把选中频道轮换走（2026-12-10 移动端移植合入）。
      const idx = channels.findIndex((c) => c.id === id);
      if (idx >= 0) setBroadcastIdx(idx);
      broadcastHoldUntilRef.current = Date.now() + 60_000;
      setBroadcastPaused(true);
      updatePrefs({ selectedId: id });
      setFocus({ id, nonce: Date.now() });
      try {
        await markChannelRead(id);
        // 立即拉新数据：服务端已清 NEW，界面马上同步
        await queryClient.invalidateQueries({ queryKey: ["globe"] });
      } catch {
        /* 标记清除失败不阻塞阅读 */
      }
    },
    [channels, queryClient, updatePrefs],
  );

  // 关闭详情卡（同时丢弃本次阅读的新内容快照）
  const closeDetail = useCallback(() => {
    setDetailId(null);
    setDetailNewUrls(new Set());
  }, []);

  // ---------- 站内阅读 ----------
  // 优先读 canonicalUrl，其次 originalUrl（见 api.ts readUrlForItem）；
  // Google News 条目没有真实 URL，fetchArticle 直接本地失败、不发请求。
  const openArticle = useCallback(
    (item: NewsItem) => {
      // 浏览上报粒度：点单篇标题/阅读时记一次（fire-and-forget，
      // 同一 URL 5 分钟内服务端只记一次）；只打开频道详情不记。
      const channelId =
        channels.find((c) => c.items.some((i) => i.url === item.url))?.id ??
        "global";
      trackView(item, channelId);
      setReader({ item, status: "loading" });
      fetchArticle(item)
        .then((article) => setReader({ item, status: "ready", article }))
        .catch((err: Error & { code?: string }) =>
          setReader({
            item,
            status: "error",
            error: err.message || "抓取原文失败",
            failureCode: err.code,
          }),
        );
    },
    [channels],
  );

  const closeReader = useCallback(() => setReader(null), []);
  const retryArticle = useCallback(() => {
    // 退出动画期间 reader 已置 null，用 ref 里留住的最后一次内容重试
    const r = reader ?? lastReaderRef.current;
    if (!r) return;
    openArticle(r.item);
  }, [reader, openArticle]);

  // ---------- 阅读弹窗正文翻译（2026-12-10 收窄新增） ----------
  // targetLang 在这里先声明：下面的 handleTranslateArticle 要用，
  // 而翻译 effect 在文件更靠后的位置。
  const targetLang = prefs.targetLang;
  // 点开文章默认显示原文；只有用户点了“翻译正文”才调 /api/translate-article
  // 翻当前这一篇（走缓存，译过的直接取缓存，不重复调接口）。翻译结果留在
  // readerTranslated 里，用 readerShowTranslated 在原文/译文之间切换，
  // 切换不调接口；换文章时全部重置。
  const [readerTranslated, setReaderTranslated] = useState<string[] | null>(null);
  const [readerShowTranslated, setReaderShowTranslated] = useState(false);
  const [readerTranslating, setReaderTranslating] = useState(false);
  const [readerTranslateFailed, setReaderTranslateFailed] = useState(false);
  useEffect(() => {
    setReaderTranslated(null);
    setReaderShowTranslated(false);
    setReaderTranslating(false);
    setReaderTranslateFailed(false);
  }, [reader?.item.url]);
  const channelLangOf = useCallback(
    (item: NewsItem) =>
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
    setReaderTranslating(true);
    setReaderTranslateFailed(false);
    try {
      const res = await translateArticle(
        r.article.finalUrl,
        r.article.paragraphs,
        targetLang,
        channelLangOf(r.item),
      );
      if (!res.ok) {
        // 诚实降级：失败留原文，并明示失败原因（不编译文）
        setReaderTranslateFailed(true);
        return;
      }
      setReaderTranslated(res.translated);
      setReaderShowTranslated(true);
    } catch {
      setReaderTranslateFailed(true);
    } finally {
      setReaderTranslating(false);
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

  // ---------- 立即刷新 ----------
  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    showToast("正在刷新新闻…");
    try {
      const r = await refreshNews();
      cachedVersion = "";
      await queryClient.invalidateQueries({ queryKey: ["globe"] });
      showToast(
        r.failed.length > 0
          ? `刷新完成：${r.updated.length} 个频道成功，${r.failed.length} 个失败（${r.failed.map((f) => f.id).join(", ")}）`
          : `刷新完成：${r.updated.length} 个频道已更新`,
        r.failed.length > 0 ? "error" : "success",
      );
    } catch (err) {
      showToast(`刷新失败：${(err as Error).message}`, "error");
    } finally {
      setRefreshing(false);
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
  // 退出动画期间用 ref 里留住的最后一次内容渲染（见上面兜底注释）
  useEffect(() => {
    if (detailChannel) lastDetailChannelRef.current = detailChannel;
  }, [detailChannel]);
  useEffect(() => {
    if (reader) lastReaderRef.current = reader;
  }, [reader]);
  const renderDetailChannel = detailChannel ?? lastDetailChannelRef.current;
  const renderReader = reader ?? lastReaderRef.current;
  const [detailSort, setDetailSort] = useState<"readable" | "rank">("readable");
  // 详情卡排序（紧急修复）：可读文章默认排在前面——Google News 条目占
  // 绝大多数且读不了正文，按原 rank 排用户点到的前 10 条全是失败态；
  // 可读优先让能读的文章先被看到，rank 顺序可用切换恢复。
  const detailItems = useMemo(() => {
    const items = renderDetailChannel?.items ?? [];
    if (detailSort === "rank") return [...items].sort((a, b) => a.rank - b.rank);
    return [...items].sort((a, b) => {
      const ra = a.readable ? 0 : 1;
      const rb = b.readable ? 0 : 1;
      return ra - rb || a.rank - b.rank;
    });
  }, [renderDetailChannel, detailSort]);
  const detailReadableCount = useMemo(
    () => (renderDetailChannel?.items ?? []).filter((it) => it.readable).length,
    [renderDetailChannel],
  );
  const globalChannel = channels.find((c) => c.id === "global");

  // ---------- 翻译（标题：只翻当前可见页面） ----------
  // 作用域（2026-12-10 收窄）：只翻当前可见的三处标题——全球流 + 正在播报的
  // 频道 + 打开的详情卡；不翻其他频道、不翻没打开的文章正文。
  // 触发点只有选语言（effect 只跟 targetLang）：播报每 9 秒轮换、开/关/切
  // 详情卡都不会再触发——以前 effect 跟着播报频道走，轮换一次就重调一次，
  // 几分钟就把 34 个频道 340 条全翻了。分批：单次上限 50 条，全球流 22 +
  // 播报 10 + 详情 22 = 54 条时拆成两调（32 + 22），以前是 54 条一次调、
  // 直接 400 整批失败（选中文跳中国详情时必现）。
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
  // 逐条翻译状态（可见失败）：pending 翻译中 / ok 成功（双语对照）/
  // failed 失败（原文大字 + 灰色“翻译暂不可用”），不再悄悄回原文。
  // 未入队条目（播报轮换到的新频道等）不在表里，渲染原文不加标记——
  // 远程收窄语义保留：播报轮换不触发翻译；只有选语言时的可见三处、
  // 用户打开的详情卡、桌面悬停的第一条会入队。
  type TransState =
    | { status: "pending" }
    | { status: "ok"; text: string }
    | { status: "failed" };
  const [translations, setTranslations] = useState<Record<string, TransState>>({});
  const translationsRef = useRef<Record<string, TransState>>({});
  // 本小时翻译成功率（服务端计数，缓存命中不计分母，重启清零）
  const [translateStats, setTranslateStats] = useState<TranslateStats | null>(null);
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
      rs: { results: { url: string; translated: string; ok: boolean }[]; stats?: TranslateStats }[],
    ) => {
      if (targetLangRef.current !== lang) return;
      const updates: Record<string, TransState> = {};
      let stats: TranslateStats | undefined;
      for (const r of rs) {
        for (const res of r.results) {
          updates[res.url] = res.ok
            ? { status: "ok", text: res.translated }
            : { status: "failed" };
        }
        if (r.stats && (!stats || r.stats.attempted >= stats.attempted)) stats = r.stats;
      }
      mergeTranslations(updates);
      if (stats) setTranslateStats(stats);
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
    // 切换目标语言：旧语言译文全部作废，重新翻译
    translationsRef.current = {};
    setTranslations({});
  }, [targetLang]);

  // 每次渲染记下当前可见的三处标题；翻译 effect 只在选语言时读它，不跟它走
  // （否则播报轮换会像以前一样每 9 秒重调一次）。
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
    if (broadcastChannel && broadcastChannel.id !== "global")
      areas.push(
        translateItems(broadcastChannel.items, broadcastChannel.id, broadcastChannel.lang),
      );
    if (detailChannel)
      areas.push(translateItems(detailChannel.items, detailChannel.id, detailChannel.lang));
    visibleForTranslateRef.current = areas;
  }

  useEffect(() => {
    if (targetLang === "orig") return;
    // 按区域打包成每批 ≤50 条的调用（同频道不拆批；单频道本身不会超 50）
    const batches: {
      channelId: string;
      url: string;
      title: string;
      sourceLang: string;
    }[][] = [];
    for (const area of visibleForTranslateRef.current) {
      if (area.length === 0) continue;
      const last = batches[batches.length - 1];
      if (last && last.length + area.length <= 50) last.push(...area);
      else batches.push([...area]);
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
    // 只跟 targetLang：切频道、播报轮换都不触发（见上面注释）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetLang]);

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

  // 本小时翻译成功率文案：样本 <10 不给假精确数字
  const translateRateText =
    translateStats && translateStats.attempted >= 10 && translateStats.rate !== null
      ? `本小时翻译成功率 ${Math.round(translateStats.rate * 100)}%`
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

  // ---------- 全球流点击：定位国家并直接打开详情卡 ----------
  const openGlobalItem = useCallback(
    (item: NewsItem) => {
      // 点的是全球流里的一条单篇标题：记一次该篇浏览（fire-and-forget），
      // 再定位国家打开详情卡；只打开频道详情本身（openDetail）不记浏览。
      const owner = channels.find(
        (c) => c.id !== "global" && c.items.some((i) => i.url === item.url),
      );
      trackView(item, owner ? owner.id : "global");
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
    showToast("已清除记忆并恢复默认设置（主题保留）", "success");
  }, [showToast]);

  // R-03：NEW 标记只看服务端（c.hasNew 由服务端 newUrls 决定），
  // 前端不再用 clearedNew 覆盖——读后刷新出新内容，NEW 会重新出现。
  // 2026-12-10：NEW 只给全球新闻（id === "global"），其他频道即使
  // 服务端返回旧数据，前端也不显示。地球光晕、频道列表、播报区、
  // HUD 都走这个函数，所以一处设门就全站生效。
  const effectiveHasNew = useCallback(
    (c: Channel) => c.id === "global" && c.hasNew,
    [],
  );

  // 频道级 NEW 徽章：多条未读时显示条数（NEW ×3），1 条时仍只显示 NEW
  // （远程 clearedNewUrls 版已丢弃：本地以服务端 newUrls + NEW 只给 global 为准）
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

  return (
    <div className="app">
      {/* ---------- 顶栏（液态玻璃） ---------- */}
      <GlassCard className="topbar rounded-[14px]" role="banner">
        {/* 数据刷新/轮询进行中：顶部 2px 不定进度条，不阻塞操作。
            注意：刷新按钮的 POST（refreshing）期间 globe 查询还未开始，
            之前进度条只跟 globeQuery.isFetching，刷新那几秒顶栏是空的；
            改为 refreshing 或 isFetching 任一成立即显示。 */}
        {(globeQuery.isFetching || refreshing) && <div className="pg-progress" aria-hidden />}
        <div className="brand">
          <button
            className="icon-btn mobile-only"
            onClick={() => setMobileLeftOpen((v) => !v)}
            aria-label={mobileLeftOpen ? "关闭频道栏" : "打开频道栏"}
            aria-expanded={mobileLeftOpen}
          >
            <span aria-hidden>☰</span>
            <span className="mobile-btn-label">频道</span>
          </button>
          <span className="brand-title">POLYGLOBE 3D <span className="brand-sub">· 情报图层</span></span>
          <span className="brand-meta">
            {data ? (
              <>
                <CountUp value={channels.length} /> 个频道 · <CountUp value={totalItems} /> 条头条
              </>
            ) : (
              "加载中…"
            )}
            {data?.asOf ? <span className="brand-asof">{` · 更新于 ${fmtTime(data.asOf)}`}</span> : ""}
            {/* R-12：服务端正在刷新时顶栏明示，不让用户以为数据卡住了 */}
            {data?.refreshing ? <span className="brand-asof"> · 刷新中…</span> : ""}
          </span>
        </div>
        <div className="topbar-actions">
          <span className="iss-chip" title={iss && iss.available ? `高度 ${iss.altKm} km · 速度 ${iss.velKmS} km/s · ${fmtTleAge(iss.tleAgeMs)}` : iss && !iss.available ? `${iss.reason}${iss.tleAgeMs !== undefined ? `（${fmtTleAge(iss.tleAgeMs)}）` : ""}` : ""}>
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
            title="只翻译当前可见的标题（全球流 + 播报频道 + 详情卡），同时切换到该语言国家的头条；播报轮换、切频道不自动翻译"
          >
            {LANGS.map((l) => (
              <option key={l.code} value={l.code}>
                {l.code === "orig" ? "原文" : `译：${l.name}`}
              </option>
            ))}
          </select>
          <GlassButton onClick={handleRefresh}>
            <span className={refreshing ? "pg-spinning" : undefined}>↻</span> 立即刷新
          </GlassButton>
          <GlassButton
            onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
            aria-label="切换主题"
          >
            {theme === "dark" ? "☀ 浅色" : "🌙 深色"}
          </GlassButton>
          <button
            className="icon-btn mobile-only"
            onClick={() => setMobileRightOpen((v) => !v)}
            aria-label={mobileRightOpen ? "关闭全球头条流" : "打开全球头条流"}
            aria-expanded={mobileRightOpen}
          >
            <span aria-hidden>☰</span>
            <span className="mobile-btn-label">头条</span>
          </button>
        </div>
      </GlassCard>

      {showTranslateNotice && (
        <div className="notice" role="status">
          <span>
            翻译成功率较低（{translateRateText}，免费额度不足或接口失败），失败条目已逐条标注并显示原文，未伪造翻译。
            可配置 TRANSLATION_API_KEY 走 LLM 翻译，或切回“原文”。
          </span>
          <button
            className="icon-btn notice-close"
            aria-label="关闭翻译提示"
            onClick={() => setTranslateNoticeDismissed(true)}
          >
            ✕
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

      {/* 空快照明示（2026-12-10 加）：拉取失败时绝不只显示“暂无数据”/ 0 条，
          要让演示的人一眼看出是“没拉到”，而不是“本来就没新闻”。 */}
      {!globeQuery.isLoading && data && !data.pending && totalItems === 0 && (
        <div className="notice notice-error">
          新闻快照为空：刚才没能从 Google News 拉到新闻，很可能是这台电脑直连不上
          Google News（需要打开代理软件，如 Clash Verge，服务端会自动识别），
          或网络暂时不通。点“立即刷新”重试；刷新成功前请勿以此状态演示。
          <button className="btn small" onClick={handleRefresh}>
            立即刷新重试
          </button>
        </div>
      )}

      {/* 移动端抽屉遮罩：点遮罩关闭任一抽屉；窄屏时 z-index 62，高于顶栏（60）、低于侧栏抽屉（65） */}
      {(mobileLeftOpen || mobileRightOpen) && (
        <button
          className="drawer-backdrop"
          aria-label="关闭抽屉"
          onClick={() => {
            setMobileLeftOpen(false);
            setMobileRightOpen(false);
          }}
        />
      )}

      <div className="main">
        {/* ---------- 左栏：图层 + 频道（液态玻璃） ---------- */}
        <GlassCard className={`sidebar left rounded-[14px] ${prefs.leftCollapsed && !mobileLeftOpen ? "collapsed" : ""} ${mobileLeftOpen ? "mobile-open" : ""}`} role="complementary" aria-label="频道与图层">
          <div className="sidebar-head">
            <span>频道与图层</span>
            <button
              className="icon-btn"
              onClick={() =>
                isMobileViewport()
                  ? closeMobileDrawers()
                  : updatePrefs({ leftCollapsed: !prefs.leftCollapsed })
              }
              aria-label="收起侧栏"
            >
              {prefs.leftCollapsed && !mobileLeftOpen ? "›" : "‹"}
            </button>
          </div>
          {(!prefs.leftCollapsed || mobileLeftOpen) && (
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
                {filteredChannels.map((c, idx) => (
                  <div
                    key={c.id}
                    className={`channel-row pg-reveal ${prefs.selectedId === c.id ? "selected" : ""}`}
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
                      aria-label={`查看${c.name}头条`}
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
          {/* R-11：地球渲染失败（无 WebGL 等）时错误边界兜底，不整页白屏 */}
          <ErrorBoundary label="地球">
            <Suspense
              fallback={
                <div className="globe-mount globe-loading" aria-busy="true">
                  正在加载 3D 地球…
                </div>
              }
            >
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
                // 桌面悬停迷你对照（卡片不挡点击，点击仍进详情卡→站内阅读）
                onHover={setHover}
              />
            </Suspense>
          </ErrorBoundary>
          <div className="hud">
            {selectedChannel ? (
              <>
                <strong key={selectedChannel.id} className="pg-swap">{selectedChannel.name}</strong>
                <span key={`n-${selectedChannel.id}`} className="pg-swap"> · <CountUp value={selectedChannel.items.length} /> 条头条</span>
                {effectiveHasNew(selectedChannel) && <span className="badge-new">NEW</span>}
                <span className="hud-legend" aria-label="地球标记图例">
                  <span className="lg-item"><i className="lg-dot lg-sel" />选中</span>
                  <span className="lg-item"><i className="lg-dot lg-new" />有新头条</span>
                  <span className="lg-item"><i className="lg-dot lg-plain" />频道</span>
                  <span className="lg-item"><i className="lg-dot lg-iss" />ISS</span>
                </span>
                <span className="hud-hint">拖动旋转 · 滚轮/捏合缩放 · 点击国家打开头条</span>
              </>
            ) : (
              <span>拖动地球查看各国头条</span>
            )}
          </div>
        </main>

        {/* ---------- 右栏：全球头条流（液态玻璃） ---------- */}
        <GlassCard className={`sidebar right rounded-[14px] ${prefs.rightCollapsed && !mobileRightOpen ? "collapsed" : ""} ${mobileRightOpen ? "mobile-open" : ""}`} role="complementary" aria-label="全球头条流">
          <div className="sidebar-head">
            <span>全球头条流</span>
            <button
              className="icon-btn"
              onClick={() =>
                isMobileViewport()
                  ? closeMobileDrawers()
                  : updatePrefs({ rightCollapsed: !prefs.rightCollapsed })
              }
              aria-label="收起侧栏"
            >
              {prefs.rightCollapsed && !mobileRightOpen ? "‹" : "›"}
            </button>
          </div>
          {(!prefs.rightCollapsed || mobileRightOpen) && (
            <div className="stream" ref={rightStreamRef} onScroll={saveScroll}>
              {globalChannel?.items.map((it, idx) => (
                <button
                  key={it.url}
                  type="button"
                  className="stream-item pg-reveal"
                  style={{ "--i": Math.min(idx, 10) } as CSSProperties}
                  onClick={() => openGlobalItem(it)}
                  aria-label={`${showTitle(it)}，${it.source}`}
                >
                  <span className="stream-rank">{it.rank}</span>
                  {/* NEW 只给全球新闻：右侧全球头条流逐条标“新”，其他频道没有这个位置 */}
                  {globalChannel?.newUrls.some(
                    (u) => u === normalizeUrl(it.url),
                  ) && <span className="badge-item-new">新</span>}
                  <span className="stream-body">
                    <span className="stream-title">{renderTitle(it)}</span>
                    <span className="stream-meta">
                      {it.source} · {fmtTime(it.publishedAt)}
                    </span>
                  </span>
                </button>
              ))}
              {!globalChannel && <div className="empty">暂无数据</div>}
            </div>
          )}
          {/* ---------- 热点发现：放右侧栏全球头条流下方 ----------
              选这里的理由：和全球头条同一主题区，不新开一页、不占地球
              舞台、不改播报轮换；右侧栏本来就是“看什么热”的位置，
              左侧频道列表是按国家找新闻，放热点会打乱找国家的流程。 */}
          {!prefs.rightCollapsed && (
            <div className="hot-topics">
              <div className="hot-head">
                <span>热点发现</span>
                <span className="hot-hint">最近 3 小时 vs 前 21 小时</span>
              </div>
              {hotQuery.isLoading ? (
                <div className="empty">正在计算热点…</div>
              ) : hotTopics.length === 0 ? (
                <div className="empty">暂无突发热点，数据积累中</div>
              ) : (
                <ol className="hot-list">
                  {hotTopics.map((t) => (
                    <li key={t.keyword}>
                      <button
                        type="button"
                        className="hot-item"
                        onClick={() => openDetail(t.channelId)}
                        aria-label={`${t.representativeTitle}，${t.reason}`}
                      >
                        <span className="hot-keyword">{t.keyword}</span>
                        <span className="hot-score">升温 ×{t.score.toFixed(1)} 倍</span>
                        <span className="hot-title">{t.representativeTitle}</span>
                        <span className="hot-reason">{t.reason}</span>
                        <span className="hot-meta">
                          {t.channelCount} 个频道 · 近 3 小时 {t.recentCount} 次
                        </span>
                      </button>
                    </li>
                  ))}
                </ol>
              )}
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
              className={`chip pg-reveal ${broadcastChannel?.id === c.id ? "active" : ""}`}
              style={{ "--i": Math.min(i, 10) } as CSSProperties}
              onClick={() => {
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
                {prefs.autoBroadcast && broadcastPaused && (
                  <span className="broadcast-paused">自动播报已暂停（手动选台，60 秒后恢复）</span>
                )}
              </span>
              {broadcastChannel.items.slice(0, 5).map((it) => (
                <button key={it.url} className="broadcast-item" onClick={() => openDetail(broadcastChannel.id)}>
                  {it.rank}. {renderTitle(it, "inline")}
                </button>
              ))}
              <button className="btn small" onClick={() => broadcastChannel && openDetail(broadcastChannel.id)}>
                查看 {broadcastChannel.name} 头条
              </button>
            </>
          )}
        </div>
      </GlassCard>

      {/* ---------- 桌面悬停迷你对照（不挡点击，边缘自动翻转，只一张） ----------
          pointer-events:none，点击穿透到地球标记，仍走原有
          onSelect → 详情卡 → 站内阅读路径。 */}
      {hover && hoverChannel && hoverItem && !detailModal.mounted && !readerModal.mounted && (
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

      {/* ---------- 详情卡（液态玻璃，live：地球在遮罩后仍在转动） ----------
          退出动画：关闭后保留挂载 180ms 播出场动画（pg-modal-out）再卸载 */}
      {detailModal.mounted && renderDetailChannel && (
        <div ref={detailWrapRef} className={detailModal.exiting ? "pg-modal-out" : "pg-modal-in"}>
          <div className="modal-backdrop" onClick={closeDetail}>
          <GlassCard
            live
            className="detail-card rounded-[14px]"
            role="dialog"
            aria-modal="true"
            aria-label={`${renderDetailChannel.name} 头条`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="detail-head">
              <div>
                <h2>
                  {renderDetailChannel.name} 头条 <span className="detail-sub">TOP 10</span>
                  {renderDetailChannel.source === "gdelt" && (
                    <span className="detail-sub"> · 备用源 · GDELT</span>
                  )}
                </h2>
                <div className="detail-meta">
                  更新于 {fmtTime(renderDetailChannel.fetchedAt)} · {renderDetailChannel.en}
                  {` · 可读 ${detailReadableCount} / 共 ${renderDetailChannel.items.length} 篇`}
                  {targetLang !== "orig" && <> · {translateRateText}</>}
                </div>
                <div className="detail-sort">
                  <button
                    type="button"
                    className={`chip ${detailSort === "readable" ? "active" : ""}`}
                    onClick={() => setDetailSort("readable")}
                    aria-pressed={detailSort === "readable"}
                  >
                    可读优先
                  </button>
                  <button
                    type="button"
                    className={`chip ${detailSort === "rank" ? "active" : ""}`}
                    onClick={() => setDetailSort("rank")}
                    aria-pressed={detailSort === "rank"}
                  >
                    按排名
                  </button>
                </div>
              </div>
              <button className="icon-btn" onClick={closeDetail} aria-label="关闭">
                ✕
              </button>
            </div>
            <ol className="detail-list">
              {detailItems.map((it, idx) => (
                <li
                  key={it.url}
                  className="pg-reveal"
                  style={{ "--i": Math.min(idx, 10) } as CSSProperties}
                >
                  <button
                    type="button"
                    className="detail-link"
                    onClick={() => openArticle(it)}
                    title={
                      it.readable
                        ? "在站内阅读原文（服务端抓取，不用代理）"
                        : "这篇来自 Google News 中转链接，站内读不了正文，点开会明确说明原因"
                    }
                  >
                    <span className="detail-rank">{it.rank}</span>
                    {detailNewUrls.has(normalizeUrl(it.url)) && (
                      <span className="badge-item-new">新</span>
                    )}
                    {it.readable ? (
                      <span className="badge-readable">可读</span>
                    ) : (
                      <span className="badge-external">外链</span>
                    )}
                    <span className="detail-title">{renderTitle(it)}</span>
                    <span className="detail-source">
                      {it.source} · {fmtTime(it.publishedAt)}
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

      {/* ---------- 站内阅读弹窗（液态玻璃，盖在详情卡之上） ----------
          退出动画：同详情卡，关闭后保留挂载 180ms 播出场动画再卸载 */}
      {readerModal.mounted && renderReader && (
        <div ref={readerWrapRef} className={readerModal.exiting ? "pg-modal-out" : "pg-modal-in"}>
          <div className="modal-backdrop modal-backdrop-top" onClick={closeReader}>
          <GlassCard
            live
            className="reader-card rounded-[14px]"
            role="dialog"
            aria-modal="true"
            aria-label="站内阅读"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="detail-head">
              <div>
                <h2 className="reader-title">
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
                        <span className="title-orig">{renderReader.article.title}</span>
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
                <div className="detail-meta">
                  {renderReader.item.source} · {fmtTime(renderReader.item.publishedAt)}
                  {renderReader.article?.publishedAt
                    ? ` · 原文发表于 ${fmtTime(renderReader.article.publishedAt)}`
                    : ""}
                  {renderReader.article
                    ? ` · 正文抓取于 ${fmtTime(renderReader.article.fetchedAt)}${renderReader.article.viaFeed ? " · 正文来自 RSS 全文" : ""}`
                    : ""}
                  {targetLang !== "orig" && <> · {translateRateText}</>}
                </div>
              </div>
              <button className="icon-btn" onClick={closeReader} aria-label="关闭阅读">
                ✕
              </button>
            </div>
            {renderReader.status === "ready" && renderReader.article && targetLang !== "orig" && (
              <div className="reader-translate-bar">
                <button
                  type="button"
                  className="btn small"
                  onClick={handleTranslateArticle}
                  disabled={readerTranslating}
                  aria-label="翻译正文"
                >
                  {readerTranslating
                    ? "翻译中…"
                    : readerShowTranslated
                      ? "显示原文"
                      : "翻译正文"}
                </button>
                <span className="reader-translate-hint">
                  {readerTranslated
                    ? readerShowTranslated
                      ? "当前显示译文（已缓存，再点不调接口）"
                      : "当前显示原文"
                    : "只翻当前这一篇，不自动翻译"}
                </span>
              </div>
            )}
            {readerTranslateFailed && (
              <div className="notice" role="status">
                正文翻译失败（免费额度不足或接口失败），当前显示原文，未编造译文。
              </div>
            )}
            <div className="reader-body">
              {renderReader.status === "loading" && (
                <div className="reader-skeleton" role="status" aria-label="正在加载原文">
                  <div className="sk-line" style={{ width: "92%" }} />
                  <div className="sk-line" style={{ width: "98%" }} />
                  <div className="sk-line short" />
                  <div className="sk-line" style={{ width: "88%" }} />
                  <div className="empty">正在从服务端抓取原文正文…（不用代理，稍等几秒）</div>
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
                  {(readerShowTranslated && readerTranslated
                    ? readerTranslated
                    : renderReader.article.paragraphs
                  ).map((p, i) => (
                    <p key={i}>{p}</p>
                  ))}
                  <div className="reader-foot">
                    原文链接：
                    <a href={renderReader.article.finalUrl} target="_blank" rel="noreferrer">
                      {new URL(renderReader.article.finalUrl).hostname}
                    </a>
                    {renderReader.article.canonicalUrl &&
                      renderReader.article.canonicalUrl !== renderReader.article.finalUrl &&
                      `（规范地址：${new URL(renderReader.article.canonicalUrl).hostname}）`}
                    （站内为服务端提炼的正文，可能略有删减）
                  </div>
                </>
              )}
              {renderReader.status === "error" && (
                <div className="reader-error">
                  <p>
                    没能抓到这篇的正文
                    {renderReader.failureCode
                      ? `（${failureLabel(renderReader.failureCode)}）`
                      : ""}
                    ：{renderReader.error}
                  </p>
                  <p>
                    {renderReader.failureCode === "google-news"
                      ? "这篇来自 Google News 中转链接，原站地址解不出来。同一频道里带“可读”标记的文章可以直接在站内读。"
                      : "这篇可能有付费墙、反爬或需要 JS 渲染，服务端提炼不到正文，不编造内容。"}
                  </p>
                  <div className="reader-actions">
                    <button className="btn small" onClick={retryArticle}>
                      重试
                    </button>
                    <a
                      className="btn small"
                      href={renderReader.item.originalUrl ?? renderReader.item.url}
                      target="_blank"
                      rel="noreferrer"
                    >
                      打开原文（需代理）
                    </a>
                  </div>
                </div>
              )}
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

      {toast && (
        <div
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
