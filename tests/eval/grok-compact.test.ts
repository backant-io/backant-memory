import { describe, it, expect } from "vitest";
import { grokCompactPercent, grokCompactPercentFromSettings, parseWindowModifier, ASSUMED_GROK_CONTEXT_WINDOW } from "../../eval/grok-compact.mjs";

describe("grok compact window", () => {
  // WHY: +w<N> is Claude's absolute token window. Grok compacts at a percent of
  // its context window, so the chain modifier has to be converted or it never fires.
  it("maps a token window onto a percent of the assumed context", () => {
    expect(ASSUMED_GROK_CONTEXT_WINDOW).toBe(256_000);
    expect(grokCompactPercent(60_000, 256_000)).toBe(23);
    expect(grokCompactPercent(250_000, 256_000)).toBe(98);
    expect(grokCompactPercent(1, 256_000)).toBe(1);
    expect(grokCompactPercent(1_000_000, 256_000)).toBe(100);
  });

  it("reads +w<N> and rejects other modifiers", () => {
    expect(parseWindowModifier("auto+w60000")).toEqual({ core: "auto", autoCompactWindow: 60000 });
    expect(parseWindowModifier("none")).toEqual({ core: "none", autoCompactWindow: null });
    expect(() => parseWindowModifier("auto+nope")).toThrow(/unknown arm modifier/);
  });

  it("uses EVAL_CONTEXT_WINDOW when the run has reported a real window", () => {
    expect(grokCompactPercentFromSettings({ autoCompactWindow: 60_000 }, {})).toBe(23);
    expect(grokCompactPercentFromSettings({ autoCompactWindow: 60_000 }, { EVAL_CONTEXT_WINDOW: "1000000" })).toBe(6);
    expect(grokCompactPercentFromSettings({}, {})).toBeNull();
  });
});
