/**
 * POLYGLOBE 双引擎地图状态机
 *
 * 只允许四条路径，避免动画过程中重复创建/销毁 MapLibre 实例：
 *   GLOBAL --ENTER--> TRANSITION_TO_MAP --MAP_READY--> MAP_ACTIVE
 *   MAP_ACTIVE --LEAVE--> TRANSITION_TO_GLOBE --GLOBE_READY--> GLOBAL
 * 任意过渡态收到反向指令时只记录 pending，不打断当前动画（由组件在动画结束后兑现），
 * 防止快速点击导致两个引擎同时抢焦点或 MapLibre 被多次初始化。
 */

export type MapEngineState =
  | "GLOBAL"
  | "TRANSITION_TO_MAP"
  | "MAP_ACTIVE"
  | "TRANSITION_TO_GLOBE";

export type MapEngineEvent =
  | { type: "ENTER"; requestId: number }
  | { type: "MAP_READY"; requestId: number }
  | { type: "LEAVE"; requestId: number }
  | { type: "GLOBE_READY"; requestId: number }
  | { type: "RESET" };

export type MapEngineSnapshot = {
  state: MapEngineState;
  /** 当前正在执行（或已完成）的进入请求序号，用于丢弃过期的异步 ready 回调 */
  requestId: number;
  /** 过渡动画期间收到的反向请求，待当前过渡结束后执行 */
  pending: "ENTER" | "LEAVE" | null;
};

export const INITIAL_MAP_ENGINE: MapEngineSnapshot = {
  state: "GLOBAL",
  requestId: 0,
  pending: null,
};

export function reduceMapEngine(
  snapshot: MapEngineSnapshot,
  event: MapEngineEvent,
): MapEngineSnapshot {
  const { state, requestId } = snapshot;

  switch (event.type) {
    case "RESET":
      return { ...INITIAL_MAP_ENGINE };

    case "ENTER": {
      if (state === "MAP_ACTIVE") {
        // 已在地图模式内切换国家/行政区：保持 MAP_ACTIVE，仅更新请求序号。
        return { state, requestId: event.requestId, pending: null };
      }
      if (state === "TRANSITION_TO_MAP") {
        // 进入动画还在进行时又请求新的国家：丢弃旧回调，继续等待新目标 ready。
        return { state, requestId: event.requestId, pending: null };
      }
      if (state === "TRANSITION_TO_GLOBE") {
        // 不打断退场动画，动画结束后再进入。
        return { state, requestId, pending: "ENTER" };
      }
      return { state: "TRANSITION_TO_MAP", requestId: event.requestId, pending: null };
    }

    case "MAP_READY": {
      if (state !== "TRANSITION_TO_MAP" || event.requestId !== requestId) return snapshot;
      return { state: "MAP_ACTIVE", requestId, pending: snapshot.pending };
    }

    case "LEAVE": {
      if (state === "GLOBAL") return snapshot;
      if (state === "TRANSITION_TO_GLOBE") return { ...snapshot, requestId: event.requestId };
      if (state === "TRANSITION_TO_MAP") {
        // 还没接管就被要求退出：直接进入回退过渡，等 Globe ready 后回到 GLOBAL。
        return { state: "TRANSITION_TO_GLOBE", requestId: event.requestId, pending: null };
      }
      return { state: "TRANSITION_TO_GLOBE", requestId: event.requestId, pending: null };
    }

    case "GLOBE_READY": {
      if (state !== "TRANSITION_TO_GLOBE" || event.requestId !== requestId) return snapshot;
      const wantEnter = snapshot.pending === "ENTER";
      // 退场结束后如果用户已经请求进入新国家，直接回到 TRANSITION_TO_MAP；
      // requestId 沿用当前值，由调用方紧接着派发新的 ENTER。
      return {
        state: wantEnter ? "TRANSITION_TO_MAP" : "GLOBAL",
        requestId,
        pending: null,
      };
    }

    default:
      return snapshot;
  }
}

/** 判断当前是否应显示/接管指针事件的是 MapLibre 层（含淡出过渡）。 */
export function mapLayerInteractive(state: MapEngineState): boolean {
  return state === "MAP_ACTIVE";
}

/** 判断 Three.js 地球是否应该暂停渲染（MapLibre 接管期间完全停帧省 GPU）。 */
export function globeShouldPause(state: MapEngineState): boolean {
  return state === "TRANSITION_TO_MAP" || state === "MAP_ACTIVE";
}

export function isTransitioning(state: MapEngineState): boolean {
  return state === "TRANSITION_TO_MAP" || state === "TRANSITION_TO_GLOBE";
}