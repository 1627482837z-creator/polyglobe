import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  fetchArticle,
  fetchGlobeData,
  fetchIssPosition,
  markChannelRead,
  normalizeUrl,
  refreshNews,
  translateTitles,
  type Article,
  type Channel,
  type GlobeData,
  type IssPosition,
  type NewsItem,
} from "./api";
import ErrorBoundary from "./ErrorBoundary";
import type { GlobeLayers } from "./Globe";
import { GlassButton, GlassCard } from "./components/liquid-glass/index";

// R-15：Three.js 打包 839kB 单包，首屏必须全量下载。Globe 动态加载，
// 首屏先出列表与头条，地球加载完成后再出现；弱网移动端首屏更快。
const Globe = lazy(() => import("./Globe"));
import CountUp from "./components/CountUp";
import { useDelayedUnmount } from "./hooks/useMotion";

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
  // R-03 修复（2026-12-10 移动端移植）：不再按频道 id 一刀切清除 NEW。
  // 改为按频道记录“打开时已读的那批 newUrls 快照”，之后服务端新增的
  // newUrls 不在快照里，仍会正常显示 NEW；只有快照里那批不再算新。
  const [clearedNewUrls, setClearedNewUrls] = useState<Record<string, string[]>>({});
  // 手动选台后暂停自动播报：60 秒内不轮换，60 秒后恢复。时间戳放 ref，
  // 避免每次渲染都重建轮换定时器。
  const broadcastHoldUntilRef = useRef(0);
  const [broadcastPaused, setBroadcastPaused] = useState(false);
  // Toast：带成功/失败态（kind）与退出动画（先播 180ms 出场再卸载）
  const [toast, setToast] = useState<{ msg: string; kind: "info" | "success" | "error" } | null>(null);
  const [toastLeaving, setToastLeaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [mobileLeftOpen, setMobileLeftOpen] = useState(false);
  const [mobileRightOpen, setMobileRightOpen] = useState(false);
  const leftListRef = useRef<HTMLDivElement>(null);
  const rightStreamRef = useRef<HTMLDivElement>(null);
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
  const openDetail = useCallback(
    async (id: string) => {
      // 先拍下打开瞬间的未读新内容快照，供详情卡逐条标“新”
      const ch = channels.find((c) => c.id === id);
      setDetailNewUrls(new Set(ch?.newUrls ?? []));
      setDetailId(id);
      // 打开详情卡也是手动选台：同步播报位置并暂停自动播报 60 秒，
      // 避免阅读中途底部播报把选中频道轮换走。
      const idx = channels.findIndex((c) => c.id === id);
      if (idx >= 0) setBroadcastIdx(idx);
      broadcastHoldUntilRef.current = Date.now() + 60_000;
      setBroadcastPaused(true);
      updatePrefs({ selectedId: id });
      setFocus({ id, nonce: Date.now() });
      try {
        await markChannelRead(id);
        // 只清除“打开瞬间已有的那批 newUrls”，之后新增的不受影响（R-03）。
        setClearedNewUrls((prev) => ({
          ...prev,
          [id]: [...(ch?.newUrls ?? [])],
        }));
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

  // ---------- 站内阅读 ----------
  // 优先读 originalUrl（直连源的真实原文地址）；Google News 条目没有
  // originalUrl，服务端会明确报“Google News 中转链接”失败，不编造正文。
  const openArticle = useCallback((item: NewsItem) => {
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
  }, []);

  const closeReader = useCallback(() => setReader(null), []);
  const retryArticle = useCallback(() => {
    // 退出动画期间 reader 已置 null，用 ref 里留住的最后一次内容重试
    const r = reader ?? lastReaderRef.current;
    if (!r) return;
    openArticle(r.item);
  }, [reader, openArticle]);

  // 弹窗退出动画：关闭后保留挂载 180ms 播出场动画再卸载（见 useDelayedUnmount）
  const detailModal = useDelayedUnmount(detailId !== null);
  const readerModal = useDelayedUnmount(reader !== null);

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
  // 翻译降级提示可手动关闭，避免一直占位；切换语言时重新出现
  // （额度状态可能已变）。额度本身无法伪造修复。
  const [translateNoticeDismissed, setTranslateNoticeDismissed] = useState(false);
  useEffect(() => {
    setTranslateNoticeDismissed(false);
    setTranslateFailed(false);
  }, [targetLang]);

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
    setClearedNewUrls({});
    showToast("已清除记忆并恢复默认设置（主题保留）", "success");
  }, [showToast]);

  const effectiveHasNew = useCallback(
    (c: Channel) => {
      // 服务端 newUrls 为空即无新内容；有新内容时，只看其中
      // 不在“打开时已读快照”里的那几条，新增的仍会显示 NEW。
      // 兼容服务端 hasNew 为真但 newUrls 为空的历史数据：此时按 hasNew 算。
      if (!c.hasNew) return false;
      if (!c.newUrls || c.newUrls.length === 0) return true;
      const cleared = clearedNewUrls[c.id] ?? [];
      return c.newUrls.some((u) => !cleared.includes(u));
    },
    [clearedNewUrls],
  );

  // 频道级 NEW 徽章：多条未读时显示剩余条数（NEW ×3），1 条时仍只显示 NEW
  const newBadge = useCallback(
    (c: Channel) => {
      if (!effectiveHasNew(c)) return null;
      const cleared = clearedNewUrls[c.id] ?? [];
      const remaining =
        c.newUrls && c.newUrls.length > 0
          ? c.newUrls.filter((u) => !cleared.includes(u)).length
          : c.newCount;
      return (
        <span className="badge-new">
          NEW{remaining > 1 ? ` ×${remaining}` : ""}
        </span>
      );
    },
    [effectiveHasNew, clearedNewUrls],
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
        {/* 数据刷新/轮询进行中：顶部 2px 不定进度条，不阻塞操作。
            注意：刷新按钮的 POST（refreshing）期间 globe 查询还未开始，
            之前进度条只跟 globeQuery.isFetching，刷新那几秒顶栏是空的；
            改为 refreshing 或 isFetching 任一成立即显示。 */}
        {(globeQuery.isFetching || refreshing) && <div className="pg-progress" aria-hidden />}
        <div className="brand">
          <button className="icon-btn mobile-only" onClick={() => setMobileLeftOpen((v) => !v)} aria-label="频道栏">
            ☰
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
          <GlassButton onClick={handleRefresh}>
            <span className={refreshing ? "pg-spinning" : undefined}>↻</span> 立即刷新
          </GlassButton>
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

      {translateFailed && targetLang !== "orig" && !translateNoticeDismissed && (
        <div className="notice" role="status">
          <span>
            翻译服务暂不可用（免费额度不足或接口失败），当前显示原文，未伪造翻译。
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

      {/* 空快照明示（2026-12-10 加）：拉取失败时绝不只显示“暂无数据”/ 0 条，
          要让演示的人一眼看出是“没拉到”，而不是“本来就没新闻”。 */}
      {!globeQuery.isLoading && data && totalItems === 0 && (
        <div className="notice notice-error">
          新闻快照为空：刚才没能从 Google News 拉到新闻，很可能是这台电脑直连不上
          Google News（需要打开代理软件，如 Clash Verge，服务端会自动识别），
          或网络暂时不通。点“立即刷新”重试；刷新成功前请勿以此状态演示。
          <button className="btn small" onClick={handleRefresh}>
            立即刷新重试
          </button>
        </div>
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
          <ErrorBoundary
            title="3D 地球加载失败"
            message="当前浏览器不支持 WebGL 或地球组件出错，新闻列表、频道和头条仍可正常使用。"
          >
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
              />
            </Suspense>
          </ErrorBoundary>
          <div className="hud">
            {selectedChannel ? (
              <>
                <strong key={selectedChannel.id} className="pg-swap">{selectedChannel.name}</strong>
                <span key={`n-${selectedChannel.id}`} className="pg-swap"> · <CountUp value={selectedChannel.items.length} /> 条头条</span>
                {effectiveHasNew(selectedChannel) && <span className="badge-new">NEW</span>}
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
                <article
                  key={it.url}
                  className="stream-item pg-reveal"
                  style={{ "--i": Math.min(idx, 10) } as CSSProperties}
                  onClick={() => openGlobalItem(it)}
                >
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

      {/* 移动端抽屉遮罩：点空白处关闭抽屉，也防止抽屉关闭后仍有
          离屏内容可点 / 透出幽灵文字（2026-12-10 移动端移植） */}
      {(mobileLeftOpen || mobileRightOpen) && (
        <div
          className="drawer-backdrop"
          onClick={closeMobileDrawers}
          aria-hidden="true"
        />
      )}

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

      {/* ---------- 详情卡（液态玻璃，live：地球在遮罩后仍在转动） ----------
          退出动画：关闭后保留挂载 180ms 播出场动画（pg-modal-out）再卸载 */}
      {detailModal.mounted && renderDetailChannel && (
        <div className={detailModal.exiting ? "pg-modal-out" : "pg-modal-in"}>
          <div className="modal-backdrop" onClick={closeDetail}>
          <GlassCard
            live
            className="detail-card rounded-[14px]"
            role="dialog"
            aria-label={`${renderDetailChannel.name} 头条`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="detail-head">
              <div>
                <h2>
                  {renderDetailChannel.name} 头条 <span className="detail-sub">TOP 10</span>
                </h2>
                <div className="detail-meta">
                  更新于 {fmtTime(renderDetailChannel.fetchedAt)} · {renderDetailChannel.en}
                </div>
              </div>
              <button className="icon-btn" onClick={closeDetail} aria-label="关闭">
                ✕
              </button>
            </div>
            <ol className="detail-list">
              {renderDetailChannel.items.map((it, idx) => (
                <li
                  key={it.url}
                  className="pg-reveal"
                  style={{ "--i": Math.min(idx, 10) } as CSSProperties}
                >
                  <button
                    type="button"
                    className="detail-link"
                    onClick={() => openArticle(it)}
                    title="在站内阅读原文（服务端抓取，不用代理）"
                  >
                    <span className="detail-rank">{it.rank}</span>
                    {detailNewUrls.has(normalizeUrl(it.url)) && (
                      <span className="badge-item-new">新</span>
                    )}
                    {it.readable && <span className="badge-readable">可读</span>}
                    <span className="detail-title">{showTitle(it)}</span>
                    <span className="detail-source">
                      {it.source} · {fmtTime(it.publishedAt)}
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          </GlassCard>
          </div>
        </div>
      )}

      {/* ---------- 站内阅读弹窗（液态玻璃，盖在详情卡之上） ----------
          退出动画：同详情卡，关闭后保留挂载 180ms 播出场动画再卸载 */}
      {readerModal.mounted && renderReader && (
        <div className={readerModal.exiting ? "pg-modal-out" : "pg-modal-in"}>
          <div className="modal-backdrop modal-backdrop-top" onClick={closeReader}>
          <GlassCard
            live
            className="reader-card rounded-[14px]"
            role="dialog"
            aria-label="站内阅读"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="detail-head">
              <div>
                <h2>
                  {renderReader.status === "ready" && renderReader.article
                    ? renderReader.article.title
                    : showTitle(renderReader.item)}
                </h2>
                <div className="detail-meta">
                  {renderReader.item.source} · {fmtTime(renderReader.item.publishedAt)}
                  {renderReader.article?.publishedAt
                    ? ` · 原文发表于 ${fmtTime(renderReader.article.publishedAt)}`
                    : ""}
                  {renderReader.article
                    ? ` · 正文抓取于 ${fmtTime(renderReader.article.fetchedAt)}`
                    : ""}
                </div>
              </div>
              <button className="icon-btn" onClick={closeReader} aria-label="关闭阅读">
                ✕
              </button>
            </div>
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
                  {renderReader.article.paragraphs.map((p, i) => (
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
          </GlassCard>
          </div>
        </div>
      )}

      {toast && (
        <div className={`toast toast-${toast.kind} ${toastLeaving ? "toast-leaving" : ""}`}>
          {toast.msg}
        </div>
      )}
    </div>
  );
}
