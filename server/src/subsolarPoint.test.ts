import { describe, expect, test } from "bun:test";
import { subsolarPoint } from "../../client/src/Globe";

describe("直射点经度 / UTC", () => {
  // Independent approximate right ascension and equation of time from
  // https://aa.usno.navy.mil/faq/sun_approx (degrees east, rounded to 0.001°).
  for (const [utc, expected] of [
    ["2026-02-11T12:00:00Z", 3.550],
    ["2026-03-20T14:46:00Z", -39.642],
    ["2026-06-21T08:24:00Z", 54.449],
    ["2026-09-23T00:05:00Z", 176.882],
    ["2026-11-03T12:00:00Z", -4.112],
    ["2026-12-14T16:13:00Z", -64.570],
    ["2026-12-21T20:50:00Z", -132.939],
  ] as const) {
    test(utc, () => {
      expect(Math.abs(subsolarPoint(new Date(utc)).lon - expected)).toBeLessThan(0.02);
    });
  }

  test("相同时刻的时区表示不改变直射点", () => {
    expect(subsolarPoint(new Date("2026-12-15T00:13:00+08:00")))
      .toEqual(subsolarPoint(new Date("2026-12-14T16:13:00Z")));
  });

  test("日期变更线、闰日和跨年时沿最短弧继续向西移动", () => {
    for (const utc of ["2026-02-11T00:14:00Z", "2026-11-02T23:43:00Z",
      "2028-02-29T23:59:30Z", "2026-12-31T23:59:30Z"]) {
      const t = Date.parse(utc);
      const a = subsolarPoint(new Date(t)).lon;
      const b = subsolarPoint(new Date(t + 60000)).lon;
      for (const lon of [a, b]) {
        expect(lon).toBeGreaterThanOrEqual(-180);
        expect(lon).toBeLessThan(180);
      }
      const step = (b - a + 540) % 360 - 180;
      expect(Math.abs(step + 0.25)).toBeLessThan(0.001);
    }
  });
});
