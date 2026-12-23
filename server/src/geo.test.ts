import { describe, expect, test } from "bun:test";
import { admin1Index, admin1Provinces, findProvince, geoCountry, geoCountryAt, geoDetailTile, geoMeta, validTileCoords } from "./geo";
import { focusDistanceFor, lookupCountryAt, ISO_TO_CHANNEL, CHANNEL_TO_ISO, greatCircleDeg } from "../../client/src/geo/index";

describe("国家多边形拾取（前后端同一份 Natural Earth 50m 数据）", () => {
  const cases: [string, number, number, string | null][] = [
    ["北京", 39.9, 116.4, "CHN"],
    ["东京", 35.68, 139.69, "JPN"],
    ["莫斯科", 55.75, 37.62, "RUS"],
    ["符拉迪沃斯托克", 43.1, 131.9, "RUS"],
    ["楚科奇（跨日期变更线方向）", 66.2, -173.5, "RUS"],
    ["安克雷奇", 61.2, -149.9, "USA"],
    ["檀香山", 21.3, -157.8, "USA"],
    ["新加坡", 1.35, 103.82, "SGP"],
    ["雅加达", -6.2, 106.85, "IDN"],
    ["查亚普拉（印尼巴布亚）", -2.5, 140.7, "IDN"],
    ["巴黎", 48.86, 2.35, "FRA"],
    ["悉尼", -33.87, 151.2, "AUS"],
    ["斐济", -17.8, 178.0, "FJI"],
    ["太平洋中部", 0, -150, null],
    ["大西洋中部", 30, -40, null],
  ];
  for (const [name, lat, lon, expected] of cases) {
    test(`${name} → ${expected ?? "海洋"}`, () => {
      expect(geoCountryAt(lat, lon)?.id ?? null).toBe(expected);
      expect(lookupCountryAt(lat, lon)?.id ?? null).toBe(expected);
    });
  }

  test("242 个国家/地区，33 个频道国家均有对应多边形", () => {
    expect(geoMeta().countries).toBe(242);
    for (const [ch, iso] of Object.entries(CHANNEL_TO_ISO)) {
      expect(geoCountry(iso), `${ch}→${iso}`).not.toBeNull();
      expect(ISO_TO_CHANNEL[iso]).toBe(ch);
    }
    expect(Object.keys(CHANNEL_TO_ISO).length).toBe(33);
  });

  test("多岛国家与大国数据完整（俄罗斯跨 180°、印尼多岛、美国多块）", () => {
    expect(geoCountry("RUS")!.polys.length).toBeGreaterThan(50);
    expect(geoCountry("IDN")!.polys.length).toBeGreaterThan(50);
    expect(geoCountry("USA")!.polys.length).toBeGreaterThan(50);
    expect(geoCountry("SGP")!.polys.length).toBeGreaterThanOrEqual(1);
  });
});

describe("自适应聚焦距离", () => {
  test("面积/角半径越大距离越远，且有上下限", () => {
    const sg = focusDistanceFor(geoCountry("SGP")!, 16 / 9);
    const jp = focusDistanceFor(geoCountry("JPN")!, 16 / 9);
    const cn = focusDistanceFor(geoCountry("CHN")!, 16 / 9);
    const ru = focusDistanceFor(geoCountry("RUS")!, 16 / 9);
    expect(sg).toBeGreaterThanOrEqual(2.08);
    expect(sg).toBeLessThan(jp);
    expect(jp).toBeLessThan(cn);
    expect(cn).toBeLessThan(ru);
    expect(ru).toBeLessThanOrEqual(12);
  });
  test("窄屏比宽屏需要更远距离才能容纳同一国家", () => {
    const wide = focusDistanceFor(geoCountry("JPN")!, 16 / 9);
    const narrow = focusDistanceFor(geoCountry("JPN")!, 9 / 19);
    expect(narrow).toBeGreaterThan(wide);
  });
  test("大圆角距跨日期变更线取最短弧", () => {
    expect(greatCircleDeg(0, 179, 0, -179)).toBeCloseTo(2, 0);
  });
});

describe("一级行政区（Natural Earth 10m）", () => {
  test("覆盖 250 个国家/地区，主要国家数量正确", () => {
    const idx = admin1Index();
    expect(Object.keys(idx).length).toBeGreaterThanOrEqual(240);
    expect(admin1Provinces("JPN").length).toBe(47);
    expect(admin1Provinces("USA").length).toBe(51);
    expect(admin1Provinces("CHN").length).toBeGreaterThanOrEqual(31);
    expect(admin1Provinces("IDN").length).toBeGreaterThan(30);
  });
  test("按中文/英文名查找省份", () => {
    expect(findProvince("JPN", "东京")?.name).toContain("东京");
    const tokyo = admin1Provinces("JPN").find((p) => p.name.includes("东京"));
    expect(tokyo).toBeTruthy();
    expect(tokyo!.c[0]).toBeGreaterThan(138);
    expect(tokyo!.c[1]).toBeGreaterThan(35);
  });
  test("非法代码返回空而不是抛错", () => {
    expect(admin1Provinces("../etc").length).toBe(0);
    expect(findProvince("XXX", "x")).toBeNull();
  });
});

describe("NASA GIBS 局部高清瓦片矩阵", () => {
  test("瓦片矩阵合法范围（非 2^n 规则）", () => {
    expect(validTileCoords(6, 12, 70)).toBe(true); // 日本中部
    expect(validTileCoords(5, 19, 39)).toBe(true); // L5 为 40×20：上界
    expect(validTileCoords(5, 20, 0)).toBe(false);
    expect(validTileCoords(5, 0, 40)).toBe(false);
    expect(validTileCoords(8, 0, 0)).toBe(false);
    expect(validTileCoords(-1, 0, 0)).toBe(false);
    expect(validTileCoords(1.5 as number, 0, 0)).toBe(false);
  });
  test("越界坐标不发网络请求直接返回 null", async () => {
    expect(await geoDetailTile(5, 40, 0)).toBeNull();
    expect(await geoDetailTile(9, 0, 0)).toBeNull();
  });
});