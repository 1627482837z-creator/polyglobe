import { describe, expect, test } from "bun:test";
import { atmosphereMode, atmosphereShellRatio } from "../../client/src/globeAtmosphere";

describe("E1 atmosphere defaults and rollback", () => {
  test("thin is the default and legacy is an explicit reversible override", () => {
    for (const query of ["", "?perf=1", "?atmosphere=thin", "?atmosphere=unknown"]) {
      expect(atmosphereMode(query)).toBe("thin");
    }
    expect(atmosphereMode("?perf=1&atmosphere=legacy")).toBe("legacy");
  });

  test("thin mode reuses the existing enclosing atmosphere geometry", () => {
    // Existing cloud shell is R × 1.005. The atmosphere shell does not replace it.
    expect(atmosphereShellRatio).toBe(1.023);
    expect(atmosphereShellRatio).toBeGreaterThan(1.005);
  });
});
