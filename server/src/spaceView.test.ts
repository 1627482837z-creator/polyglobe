import { describe, expect, test } from "bun:test";
import { spaceViewLayers } from "../../client/src/spaceView";

describe("深空观景保留新闻视图偏好", () => {
  const saved = Object.freeze({
    markers: true, daylight: false, particles: true, rates: true,
    labels: true, arcs: true, iss: true, autoRotate: false,
  });
  test("进入时只给渲染器临时视图，保留自转设置", () => {
    expect(spaceViewLayers(saved, true)).toEqual({
      markers: false, daylight: true, particles: false, rates: false,
      labels: false, arcs: false, iss: false, autoRotate: false,
    });
    expect(saved).toMatchObject({ markers: true, daylight: false, iss: true });
    expect(spaceViewLayers({ ...saved, autoRotate: true }, true).autoRotate).toBe(true);
  });
  test("普通布局和退出观景均返回原配置", () => {
    expect(spaceViewLayers(saved, false)).toBe(saved);
  });
});
