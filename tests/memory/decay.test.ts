import { describe, it, expect } from "vitest";
import { decayFactorForTier, shouldArchive, decayEdgeFactor, captureIdsToArchive, CAPTURE_ROW_CAP } from "../../src/memory/decay.js";

describe("decay math", () => {
  it("stm factor is 0.7", () => {
    expect(decayFactorForTier("stm")).toBe(0.7);
  });
  it("ltm factor is 0.98", () => {
    expect(decayFactorForTier("ltm")).toBe(0.98);
  });
  it("stm archives when weight < 0.1", () => {
    expect(shouldArchive("stm", 0.05)).toBe(true);
    expect(shouldArchive("stm", 0.11)).toBe(false);
  });
  it("ltm never archives", () => {
    expect(shouldArchive("ltm", 0.01)).toBe(false);
  });
  it("edge decay factor is 0.95 normally", () => {
    expect(decayEdgeFactor({ totalEdges: 100 })).toBe(0.95);
  });
  it("edge decay factor is 0.85 when graph > 10000", () => {
    expect(decayEdgeFactor({ totalEdges: 10_001 })).toBe(0.85);
  });
  it("archives the oldest captures past the cap and always keeps the row just written", () => {
    expect(CAPTURE_ROW_CAP).toBe(4);
    const rows = [
      { id: "a", created: "2026-01-01T00:00:00.000Z" },
      { id: "b", created: "2026-01-02T00:00:00.000Z" },
      { id: "c", created: "2026-01-03T00:00:00.000Z" },
      { id: "d", created: "2026-01-04T00:00:00.000Z" },
      { id: "e", created: "2026-01-05T00:00:00.000Z" },
    ];
    expect(captureIdsToArchive(rows)).toEqual(["a"]);
    expect(captureIdsToArchive(rows.slice(0, 4))).toEqual([]);
    // A tied timestamp must not drop the capture that was just stored.
    const tied = [
      { id: "old", created: "2026-01-05T00:00:00.000Z" },
      { id: "new", created: "2026-01-05T00:00:00.000Z" },
      { id: "b", created: "2026-01-02T00:00:00.000Z" },
      { id: "c", created: "2026-01-03T00:00:00.000Z" },
      { id: "d", created: "2026-01-04T00:00:00.000Z" },
    ];
    expect(captureIdsToArchive(tied, 4, "new")).toEqual(["b"]);
  });
});
