import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { Controls } from "./globeV3";
import { registerDisk, type Disk } from "./spaceView";

function transform(from: Disk, to: Disk) {
  const {scale,x,y} = registerDisk(from,to);
  return "translate("+x+"px,"+y+"px) scale("+scale+")";
}

// One scene, one navigation state. The compositor dissolves the two views,
// aligning Earth in both images when it is the subject on both sides.
export function useSpaceView(controls: RefObject<Controls | null>) {
  const [spaceView,setSpace] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const active = useRef<ViewTransition | null>(null);
  const intended = useRef(false);
  const change = useCallback((space: boolean) => {
    intended.current=space;
    const root = document.documentElement;
    const commit = () => {
      if (intended.current!==space) return;
      const before = controls.current?.disk();
      flushSync(()=>setSpace(space));
      controls.current?.present();
      const after = controls.current?.disk();
      if (!space) toggle.current?.focus({preventScroll:true});
      if (!active.current) return;
      // At extreme zoom or when a different body is on screen just dissolve.
      const match = before && after && Math.abs(Math.log(before.radius/after.radius)) < .45;
      root.style.setProperty("--pg-from",match ? transform(after,before) : "none");
      root.style.setProperty("--pg-to",match ? transform(before,after) : "none");
    };
    active.current?.skipTransition();
    active.current=null;
    if (!document.startViewTransition || document.hidden ||
        window.matchMedia("(prefers-reduced-motion: reduce)").matches || !controls.current) {
      commit();
      return;
    }
    root.dataset.spaceTransition = space ? "enter" : "leave";
    const fade = document.startViewTransition(commit);
    active.current=fade;
    const clear = () => {
      if (active.current!==fade && active.current) return;
      active.current=null;
      delete root.dataset.spaceTransition;
      root.style.removeProperty("--pg-from");
      root.style.removeProperty("--pg-to");
    };
    void fade.ready.catch(()=>{}); // Resize and manual interruption may skip the capture.
    void fade.finished.then(clear,clear);
  },[controls]);

  useEffect(()=>{
    const interrupt=()=>active.current?.skipTransition();
    window.addEventListener("pointerdown",interrupt,true);
    window.addEventListener("wheel",interrupt,true);
    window.addEventListener("keydown",interrupt,true);
    return ()=>{
      interrupt();
      window.removeEventListener("pointerdown",interrupt,true);
      window.removeEventListener("wheel",interrupt,true);
      window.removeEventListener("keydown",interrupt,true);
    };
  },[]);
  return {spaceView,change,toggle};
}
