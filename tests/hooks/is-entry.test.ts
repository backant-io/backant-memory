import { describe, it, expect } from "vitest";
import { isHookEntry } from "../../src/hooks/is-entry.js";

describe("isHookEntry", () => {
  // WHY: the hooks are inlined into dist/cli.js. With the old import.meta.url
  // check the daemon ran the session-start hook's entry code on its first
  // /digest call and exited 0, so launchd restarted it after every session start.
  it("is false inside the bundled cli and true only for the hook's own file", () => {
    expect(isHookEntry("session-start-recall", "/x/dist/cli.js")).toBe(false);
    expect(isHookEntry("session-summary", "/x/dist/cli.js")).toBe(false);
    expect(isHookEntry("session-start-recall", "/x/dist/hooks/session-start-recall.js")).toBe(true);
    expect(isHookEntry("prompt-recall", "/x/dist/hooks/session-start-recall.js")).toBe(false);
    expect(isHookEntry("prompt-recall", undefined)).toBe(false);
  });
});
