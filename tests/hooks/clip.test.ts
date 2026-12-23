import { describe, it, expect } from "vitest";
import { clip, cut } from "../../src/hooks/clip.js";
import { cueFromPrompt } from "../../src/hooks/prompt-recall.js";

describe("clip", () => {
  // WHY: half of an emoji at the cut made encodeURIComponent throw, so the prompt
  // hook left the daemon path, and put invalid Unicode in the injected context.
  it("never leaves half of a surrogate pair at the cut", () => {
    expect(cut("ab😀", 3)).toBe("ab");
    expect(cut("ab😀", 4)).toBe("ab😀");
    expect(clip("ab😀cd", 4)).toBe("ab…");
    expect(clip("abc", 3)).toBe("abc");
    expect(() => encodeURIComponent(cueFromPrompt("x".repeat(599) + "😀 tail"))).not.toThrow();
  });
});
