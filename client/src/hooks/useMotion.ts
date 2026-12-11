import { useEffect, useRef, useState } from "react";

/**
 * useCountUp — 数字平滑递增（数据动画）。
 * 值变化时用 requestAnimationFrame 在 500ms 内从旧值 ease-out 到新值；
 * 首屏挂载时从 0 递增到目标值；prefers-reduced-motion 下直接返回目标值；
 * 动画只改显示的数字，不改底层数据，准确性不受影响。
 * 变化量过大（> 1000，如首次加载后数据突变）时不做长途递增，直接跳变，
 * 避免“数数半天还没到”的等待感。
 */
export function useCountUp(value: number, duration = 500): number {
  // 首屏递增（2026-12-10 动效验收修）：之前 display/prevRef 都以 value 初始化，
  // 组件挂载时直接就是目标值，所谓“首屏从 0 递增”根本没发生；改为从 0 起，
  // 挂载后的 effect 会从 0 动画到目标值。只改显示，不改数据。
  const [display, setDisplay] = useState(0);
  const prevRef = useRef(0);
  const rafRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    const from = prevRef.current;
    const to = value;
    prevRef.current = value;
    if (from === to) return;
    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduced || Math.abs(to - from) > 1000) {
      setDisplay(to);
      return;
    }
    const start = performance.now();
    const tick = (now: number) => {
      // t 钳制到 [0,1]：慢设备上 rAF 回调的时间戳可能早于 start（帧间隔大），
      // 不钳制会算出负 t、eased 为负，数字会先跳成负数再回正。
      const t = Math.min(1, Math.max(0, (now - start) / duration));
      const eased = 1 - Math.pow(1 - t, 3); // ease-out cubic
      setDisplay(Math.round(from + (to - from) * eased));
      if (t < 1) rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== undefined) cancelAnimationFrame(rafRef.current);
    };
  }, [value, duration]);

  return display;
}

/**
 * useDelayedUnmount — 弹窗退出动画：open 变 false 后仍保留挂载
 * exitMs 毫秒，期间 exiting=true（挂 .pg-modal-out 类播出场动画），
 * 到时才真正卸载。open 重新变 true 时取消退出计时。
 * 2026-12-11 修：prefers-reduced-motion 下 CSS 动画已被全局清掉，
 * 再等 180ms 只是无动画的空等，exitMs 直接按 0 处理，关闭立即卸载。
 */
export function useDelayedUnmount(open: boolean, exitMs = 180) {
  const [mounted, setMounted] = useState(open);
  const [exiting, setExiting] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);
  const reducedRef = useRef<boolean | undefined>(undefined);
  if (reducedRef.current === undefined && typeof window !== "undefined") {
    reducedRef.current =
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  }
  const effectiveExitMs = reducedRef.current ? 0 : exitMs;

  useEffect(() => {
    window.clearTimeout(timerRef.current);
    if (open) {
      setMounted(true);
      setExiting(false);
      return;
    }
    if (!mounted) return;
    setExiting(true);
    timerRef.current = window.setTimeout(() => {
      setMounted(false);
      setExiting(false);
    }, effectiveExitMs);
    return () => window.clearTimeout(timerRef.current);
    // mounted 只读一次意图：关闭时若本就未挂载则不启动退出计时
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, effectiveExitMs]);

  return { mounted, exiting };
}
