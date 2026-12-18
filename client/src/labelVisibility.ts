/**
 * 国家标签可见性纯逻辑（手机端标签专项）。
 *
 * 排查结论（2026-12-14）：33 个国家标签数据/坐标齐全（全球综合按设计不画），
 * 手机端显示不全来自三处叠加，而非数据缺失：
 * 1. 球边淡出用圆盘半径 discR 做基准，但标签锚点在 1.12R 且经透视投影，
 *    正面（facing 0.6–0.85）的标签投影半径就已超过 discR，被误杀淡出；
 * 2. 欧洲聚合阈值写死 z>7.8，窄屏 fit 距离约 10 且缩放下限就是 fit，
 *    手机端聚合恒开、永远展开不了，7 个欧洲国家标签从未创建；
 * 3. 碰撞间距写死 12/8px，相对手机端约 11–14px 高的标签过大，
 *    密集区标签被成片压到 0.08 不透明度；Low 档更只剩选中与 NEW。
 *
 * 修复口径：朝向淡出负责“只在正面显示”，画布边界淡出负责“不裁切”，
 * 不再用圆盘半径误杀正面标签；聚合阈值随窄屏 fit 距离缩放；
 * 碰撞间距随屏幕宽度收紧；Low 档不再砍标签（33 个精灵开销可忽略，
 * 且有脏检查，帧率低的主因不在标签）。
 */

/** 窄屏拉远相机保证圆盘宽度放得下；宽屏保持 6。 */
export function fitDistance(aspect: number): number {
  if (aspect >= 1) return 6;
  return Math.max(6, Math.min(12, 5.6 / aspect));
}

/**
 * 欧洲聚合迟滞阈值：宽屏沿用 z>7.8 聚合、z<7.2 展开；
 * 窄屏按 fit 距离缩放——初始距离（fit）不聚合，明显拉远才聚合，
 * 拉回接近初始即展开，避免手机端聚合恒开且无法展开。
 */
export function clusterThresholds(aspect: number): { on: number; off: number } {
  if (aspect >= 1) return { on: 7.8, off: 7.2 };
  const fit = fitDistance(aspect);
  return { on: fit * 1.18, off: fit * 1.08 };
}

/** 碰撞间距：窄屏标签本身只有约 11–14px 高，间距同步收紧。 */
export function collisionPadding(viewportWidth: number): { x: number; y: number } {
  return viewportWidth < 640 ? { x: 4, y: 3 } : { x: 12, y: 8 };
}

export type LabelVisibilityInput = {
  /** 朝向余弦：1 正对相机，0 在球边，负数在背面 */
  facing: number;
  /** 标签矩形到画布四边的最小边距（px），负数表示已被裁切 */
  marginPx: number;
  /** 是否与已保留标签的屏幕矩形重叠 */
  collides: boolean;
  isSelected: boolean;
};

export type LabelVisibility = {
  opacity: number;
  visible: boolean;
  reason: "back" | "canvas-edge" | "collision" | "faint" | null;
};

/**
 * 标签不透明度：朝向 0.05 以下不可见、0.5 以上全清晰（只正面显示，
 * 临边不过早变淡）；画布边距不足时渐淡，边距 ≤-6px 完全隐藏
 * （宁可不显示，不裁切名称）；碰撞时直接隐藏而非 0.08 幽灵叠字
 * （2026-12-18 欧洲标签复核：桌面 1 对、手机 4 对碰撞叠字），
 * 选中除外，由调用方保证选中优先保留；标记仍在，放大/选中即显。
 */
export function labelVisibility(input: LabelVisibilityInput): LabelVisibility {
  const { facing, marginPx, collides, isSelected } = input;
  if (facing <= 0.05) return { opacity: 0, visible: false, reason: "back" };
  const t = Math.min(1, Math.max(0, (facing - 0.05) / 0.45));
  const smooth = t * t * (3 - 2 * t);
  const canvas = Math.min(1, Math.max(0, (marginPx + 6) / 12));
  let opacity = smooth * canvas;
  let reason: LabelVisibility["reason"] = null;
  if (collides && !isSelected) {
    return { opacity: 0, visible: false, reason: "collision" };
  } else if (canvas < 0.5) {
    reason = "canvas-edge";
  } else if (opacity <= 0.5) {
    reason = "faint";
  }
  return { opacity, visible: opacity > 0.02, reason: opacity > 0.5 ? null : reason };
}
