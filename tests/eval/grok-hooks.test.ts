import { describe, expect, it } from "vitest";
import { sessionStartText, shouldInjectSessionStart } from "../../eval/grok-hooks.mjs";

describe("shouldInjectSessionStart", () => {
  it("injects only on the first step of a chain", () => {
    expect(shouldInjectSessionStart(null)).toBe(false);
    expect(shouldInjectSessionStart(undefined)).toBe(false);
    expect(shouldInjectSessionStart({ id: "flask", step: 0, resume: null })).toBe(true);
    expect(shouldInjectSessionStart({ id: "flask", step: 1, resume: "sess-1" })).toBe(false);
  });
});

describe("sessionStartText", () => {
  it("keeps a plain digest and reads systemMessage from JSON", () => {
    const plain = "## Project memory — flask\n\nRecalled durable knowledge for this repo (do not relearn):\n- (fact) cookie salt";
    expect(sessionStartText(plain)).toBe(plain);
    expect(sessionStartText(`{"systemMessage":${JSON.stringify(plain)}}`)).toBe(plain);
    expect(sessionStartText('{"hookSpecificOutput":{"additionalContext":"resume here"}}')).toBe("resume here");
  });

  it("drops empty output and JSON that carries no context", () => {
    expect(sessionStartText("")).toBe("");
    expect(sessionStartText("  \n")).toBe("");
    expect(sessionStartText('{"ok":true}')).toBe("");
    expect(sessionStartText("{not json")).toBe("");
  });
});
