import { useEffect, useRef, type RefObject } from "react";

/**
 * useFocusTrap — 弹窗焦点陷阱（P0-1，2026-12-10 最后一轮优化）。
 * open 时：记住当前焦点，把焦点移到弹窗内第一个可聚焦元素；
 * Tab 在弹窗内循环，不跑到背后页面；关闭时把焦点还给打开前聚焦的元素。
 * 只在 active 时生效：阅读弹窗盖在详情卡上时，详情卡的陷阱要让位。
 * ready：弹窗实际已挂载（useDelayedUnmount 的 mounted）——打开瞬间
 * mounted 还在 effect 里翻转，若不等它就取 ref，容器还是 null，陷阱
 * 永远挂不上（2026-12-10 浏览器验收实测发现）。
 */
export function useFocusTrap(
  open: boolean,
  containerRef: RefObject<HTMLElement | null>,
  active = true,
  ready = true,
) {
  const prevFocusRef = useRef<Element | null>(null);

  useEffect(() => {
    if (!open || !active || !ready) return;
    const el = containerRef.current;
    if (!el) return;
    prevFocusRef.current = document.activeElement;
    const focusables = () =>
      Array.from(
        el.querySelectorAll<HTMLElement>(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((e) => !e.hasAttribute("disabled") && e.offsetParent !== null);
    const list = focusables();
    (list[0] ?? el).focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const items = focusables();
      if (items.length === 0) {
        e.preventDefault();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      const prev = prevFocusRef.current as HTMLElement | null;
      prev?.focus?.();
    };
  }, [open, active, ready, containerRef]);
}
