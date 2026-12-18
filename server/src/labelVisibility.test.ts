import { describe, expect, test } from "bun:test";
import {
  clusterThresholds,
  collisionPadding,
  fitDistance,
  labelVisibility,
} from "../../client/src/labelVisibility";

describe("手机端国家标签可见性", () => {
  test("窄屏初始距离不触发欧洲聚合，明显拉远才聚合", () => {
    const aspect = 390 / 700;
    const fit = fitDistance(aspect);
    const th = clusterThresholds(aspect);
    expect(fit).toBeGreaterThan(7.8); // 旧写死阈值下手机端聚合恒开
    expect(th.on).toBeGreaterThan(fit);
    expect(th.off).toBeGreaterThan(fit);
    expect(th.off).toBeLessThan(th.on);
  });

  test("宽屏聚合阈值保持旧值，桌面不退化", () => {
    expect(clusterThresholds(1440 / 900)).toEqual({ on: 7.8, off: 7.2 });
    expect(fitDistance(1440 / 900)).toBe(6);
  });

  test("正面标签不被球边误杀：facing 0.7 且边距充足时全清晰", () => {
    const v = labelVisibility({ facing: 0.7, marginPx: 40, collides: false, isSelected: false });
    expect(v.opacity).toBe(1);
    expect(v.visible).toBe(true);
    expect(v.reason).toBeNull();
  });

  test("只在正面显示：背面与球边外隐藏", () => {
    expect(labelVisibility({ facing: -0.5, marginPx: 40, collides: false, isSelected: false }).visible).toBe(false);
    expect(labelVisibility({ facing: 0.05, marginPx: 40, collides: false, isSelected: false }).reason).toBe("back");
    const limb = labelVisibility({ facing: 0.3, marginPx: 40, collides: false, isSelected: false });
    expect(limb.opacity).toBeGreaterThan(0.02);
    expect(limb.opacity).toBeLessThan(0.65); // 临边放宽后比旧口径亮，但仍渐淡
  });

  test("画布边距不足渐淡、已被裁切时隐藏，不显示半截名称", () => {
    const clipped = labelVisibility({ facing: 0.9, marginPx: -10, collides: false, isSelected: false });
    expect(clipped.opacity).toBe(0);
    expect(clipped.visible).toBe(false);
    const near = labelVisibility({ facing: 0.9, marginPx: 0, collides: false, isSelected: false });
    expect(near.opacity).toBeCloseTo(0.5, 5);
    expect(near.reason).toBe("faint");
  });

  test("碰撞直接隐藏不叠幽灵字、选中除外；窄屏碰撞间距收紧", () => {
    const hit = labelVisibility({ facing: 0.9, marginPx: 40, collides: true, isSelected: false });
    expect(hit.opacity).toBe(0);
    expect(hit.visible).toBe(false);
    expect(hit.reason).toBe("collision");
    const sel = labelVisibility({ facing: 0.9, marginPx: 40, collides: true, isSelected: true });
    expect(sel.opacity).toBe(1);
    expect(collisionPadding(390)).toEqual({ x: 4, y: 3 });
    expect(collisionPadding(1440)).toEqual({ x: 12, y: 8 });
  });
});
