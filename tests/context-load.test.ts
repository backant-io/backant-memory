import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertWindowFits, contextLine, contextLoad, loopWarning, readTail, recentLoad } from "../src/context-load.js";

const j = JSON.stringify;
let n = 0;
const call = (tokens: number) => j({ type: "assistant", message: { id: `m${n++}`, usage: { input_tokens: 5, cache_read_input_tokens: tokens - 5 } } });
const calls = (count: number, tokens: number) => Array.from({ length: count }, () => call(tokens));
const boundary = j({ type: "system", subtype: "compact_boundary" });
/** A tool list of about this many tokens (3.4 characters each). */
const snapshot = (tools: number, tokens: number) => j({ type: "attachment", attachment: { type: "prompt_snapshot", systemPrompt: ["s"], tools: Array.from({ length: tools }, () => ({ d: "x".repeat(Math.round((tokens * 3.4) / tools) - 9) })) } });

describe("contextLoad", () => {
  it("counts one call for the many lines of one answer, and no subagent call", () => {
    const one = call(50_000);
    const load = contextLoad([snapshot(10, 20_000), one, one, j({ ...JSON.parse(call(9_000)), isSidechain: true }), boundary, ...calls(3, 60_000), "{broken \"usage\""]);
    expect(load).toMatchObject({ firstCall: 50_000, lastCall: 60_000, tools: 10, gaps: [3] });
    expect(load.toolTokens).toBeGreaterThan(19_900);
    expect(load.toolTokens).toBeLessThan(20_100);
  });
});

describe("tool tokens", () => {
  it("are never more than a real call that holds the tools", () => {
    // WHY: a live tool list of 92K tokens by characters was in a first call of 59K tokens.
    expect(contextLoad([snapshot(132, 92_000), call(59_000), call(75_000)])).toMatchObject({ toolTokens: 59_000, fixedTokens: 59_000 });
    // Claude Code writes the list again at each compaction, before the next call.
    expect(contextLoad([snapshot(132, 92_000), call(59_000), boundary, snapshot(132, 92_000)]).toolTokens).toBe(59_000);
    // More tools came: the older call does not hold them.
    expect(contextLoad([snapshot(132, 92_000), call(59_000), boundary, snapshot(407, 350_000)]).toolTokens).toBeGreaterThan(349_000);
  });
});

describe("loopWarning", () => {
  const session = (tools: number, fixed: number, ...gaps: number[]) =>
    contextLoad([snapshot(tools, fixed), ...calls(5, 380_000), ...gaps.flatMap((g) => [boundary, ...calls(g, 385_000)])]);

  it("names the tools and a window that fits when the fixed part makes the session loop", () => {
    expect(loopWarning(session(407, 350_000, 3))).toMatch(/after 3 calls, because 407 tools \(about 350K tokens\).*autoCompactWindow to 710000 or more/);
  });
  it("speaks one time for each loop, not at each compaction", () => {
    expect(loopWarning(session(407, 350_000, 3, 1))).toBe("");
    expect(loopWarning(session(407, 350_000, 3, 60, 2))).not.toBe("");
  });
  it("is silent for the first compaction, for long gaps, and when the work fills the window", () => {
    expect(loopWarning(session(407, 350_000))).toBe("");
    expect(loopWarning(session(407, 350_000, 20))).toBe("");
    // WHY: real sessions with 28 tools had gaps of 16 to 19 calls. To switch off tools does not help them.
    expect(loopWarning(session(28, 28_000, 16))).toBe("");
  });
});

describe("fixed part of the newest sessions", () => {
  const projects = (...sessions: Array<{ entrypoint: string; lines: string[] }>) => {
    const dir = mkdtempSync(join(tmpdir(), "load-"));
    mkdirSync(join(dir, "p"));
    sessions.forEach((s, i) => {
      const f = join(dir, "p", `${i}.jsonl`);
      writeFileSync(f, [j({ type: "user", entrypoint: s.entrypoint }), ...s.lines].join("\n"));
      utimesSync(f, 1000 - i, 1000 - i); // the first is the newest
    });
    return dir;
  };

  it("takes the median first call and the latest tool list, without agent sessions", () => {
    const load = recentLoad(projects(
      { entrypoint: "sdk-cli", lines: [call(9_000)] },
      { entrypoint: "cli", lines: [snapshot(10, 10_000), call(70_000), snapshot(28, 30_000), call(90_000)] },
      { entrypoint: "cli", lines: [call(80_000)] },
      { entrypoint: "cli", lines: [call(300_000)] },
    ));
    expect(load).toMatchObject({ sessions: 3, firstCallP50: 80_000, tools: 28, fixedTokens: 80_000 });
  });
  it("uses the tool list when tools came after the first call", () => {
    expect(recentLoad(projects({ entrypoint: "cli", lines: [call(230_000), snapshot(407, 350_000), call(380_000)] }))!.fixedTokens).toBeGreaterThan(349_000);
  });
  it("gives null with no sessions, and then no window is refused", () => {
    expect(recentLoad(join(tmpdir(), "does-not-exist"))).toBeNull();
    expect(() => assertWindowFits(100_000, null)).not.toThrow();
  });
  it("warns and refuses only when the fixed part is more than half of the window", () => {
    const load = { sessions: 10, firstCallP50: 80_000, tools: 28, toolTokens: 28_000, fixedTokens: 80_000 };
    expect(contextLine(load, 160_000)).toMatch(/^INFO .*80K tokens \(p50 of the newest 10 sessions\), 28 tools with about 28K tokens/);
    expect(contextLine(load, 159_999)).toMatch(/^WARN .*set the window to 250000$/);
    expect(contextLine(load, undefined)).toMatch(/^INFO .*not set\. Advice: 250000, for fewer tokens$/);
    expect(contextLine(load, 250_000)).not.toContain("Advice");
    // WHY: with this fixed part, 250000 would compact again and again.
    expect(contextLine({ ...load, fixedTokens: 200_000 }, undefined)).toContain("Advice: 400000");
    expect(() => assertWindowFits(160_000, load)).not.toThrow();
    expect(() => assertWindowFits(159_999, load)).toThrow(/fixed part of about 80K tokens.*Use 250000, or/);
  });
});

describe("readTail", () => {
  it("drops the cut first line of a large file", () => {
    const f = join(mkdtempSync(join(tmpdir(), "tail-")), "t");
    writeFileSync(f, "aaaa\nbbbb\ncccc");
    expect(readTail(f, 7)).toEqual(["cccc"]);
    expect(readTail(f)).toEqual(["aaaa", "bbbb", "cccc"]);
  });
});
