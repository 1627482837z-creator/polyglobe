// POLYGLOBE 屏闪阶段 A：弹窗玻璃背景快照冻结的判定（纯函数，可单测）。
// 冻结后同一弹窗生命周期复用首张有效快照；仅受控失效（视口尺寸/方向、
// 主题切换、重开=重新挂载）才重拍一次。ISS/太阳/轮询/档位切换/滚动/
// stale 标记都不触发重拍，冻结期 drawDom 调用次数为 0。

export type SnapshotDecision = {
  /** 本弹窗是否启用冻结（详情/阅读弹窗）。 */
  frozen: boolean
  /** 是否已拍到首张有效快照。 */
  hasSnapshot: boolean
  /** 受控失效：视口变化或主题切换后置位，重拍一次后清掉。 */
  invalidated: boolean
  /** 非冻结路径原有的重拍判定（aged/stale/moved 等）。 */
  baseAgain: boolean
}

export function shouldTakeSnapshot(d: SnapshotDecision): boolean {
  if (!d.frozen) return d.baseAgain
  return !d.hasSnapshot || d.invalidated
}
