import { useEffect, useRef, useState, type ReactNode } from "react";
import { UiIcon } from "./UiIcon";

export function useDesktopLayout() {
  const [desktop, setDesktop] = useState(() => window.innerWidth > 960);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 960px)");
    const resize = () => setDesktop(!query.matches);
    resize();
    query.addEventListener("change", resize);
    return () => query.removeEventListener("change", resize);
  }, []);
  return desktop;
}

/** 移动端保持抽屉内展开，桌面端在工具条上方弹出。 */
export function LayerPanel({ count, desktop, children }: {
  count: number;
  desktop: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const panel = ref.current;
    if (!desktop || !open || !panel) return;
    function outside(event: Event) {
      if (panel && !panel.contains(event.target as Node)) panel.open = false;
    }
    function escape(event: KeyboardEvent) {
      if (panel && event.key === "Escape" && !event.defaultPrevented) {
        panel.open = false;
        panel.querySelector("summary")?.focus();
      }
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [desktop, open]);

  return (
    <details className="layer-panel" ref={ref} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>
        {desktop && <UiIcon name="layers" />}
        地球图层
        {desktop ? <span className="tool-count" aria-label={`${count} 项开启`}>{count}</span> : ` · ${count} 项开启`}
        {desktop && <UiIcon name="chevronUp" />}
      </summary>
      <div className="layers">{children}</div>
    </details>
  );
}

interface SnapshotStatusProps {
  pending: boolean;
  available: boolean;
  refreshing: boolean;
  failed: boolean;
  updatedAt: string;
}

/** 使用服务端快照时间，轮询本身不代表内容已更新。 */
export function SnapshotStatus({ pending, available, refreshing, failed, updatedAt }: SnapshotStatusProps) {
  const label = failed ? (available ? "更新失败 · 保留快照" : "新闻加载失败")
    : pending ? "正在准备新闻"
    : refreshing ? "正在刷新新闻"
    : available ? "新闻快照可用" : "暂无可用新闻";
  const tone = failed ? "error" : pending || refreshing ? "busy" : available ? "ready" : "empty";
  return (
    <div className="snapshot-status" role="status" aria-atomic="true" data-state={tone}>
      <strong><i aria-hidden="true" />{label}</strong>
      <span>{updatedAt === "—" ? "暂无更新时间" : `更新于 ${updatedAt}`}</span>
    </div>
  );
}
