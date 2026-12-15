import { describe, expect, test } from "bun:test";
import { atmosphereMode, atmosphereShellRatio } from "../../client/src/globeAtmosphere";

describe("E1 atmosphere preview defaults and rollback", () => {
  test("the live query behavior is legacy unless the preview is opted in", () => {
    for (const query of ["", "?perf=1", "?atmosphere=legacy", "?atmosphere=unknown"]) {
      expect(atmosphereMode(query)).toBe("legacy");
    }
    expect(atmosphereMode("?perf=1&atmosphere=thin")).toBe("thin");
  });

  test("the preview reuses the existing enclosing atmosphere geometry", () => {
    // Existing cloud shell is R × 1.005. The atmosphere shell does not replace it.
    expect(atmosphereShellRatio).toBe(1.023);
    expect(atmosphereShellRatio).toBeGreaterThan(1.005);
  });
});
