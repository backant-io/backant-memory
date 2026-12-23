import { describe, it, expect } from "vitest";
import { formatPromptRecall } from "../src/hooks/prompt-recall.js";
import { summarizeSessionLines, aggregateUsage, renderUsageReport } from "../src/usage.js";

const L = (o: object) => JSON.stringify(o);
const asst = (parts: object[], extra: object = {}) => L({ type: "assistant", isSidechain: false, entrypoint: "cli", message: { content: parts }, timestamp: "2026-08-18T10:00:00Z", ...extra });
const user = (t: string, entry = "cli") => L({ type: "user", isSidechain: false, entrypoint: entry, message: { content: t } });
const tool = (name: string, input: object = {}) => ({ type: "tool_use", name, input });

function session(nTurns: number, withMemory: boolean, entry = "cli"): string[] {
  const lines = [user("do the thing", entry), L({ type: "attachment", entrypoint: entry, attachment: { type: "hook_success", hookName: "SessionStart:startup", stdout: withMemory ? "## Project memory — o/r" : "" } })];
  for (let i = 0; i < nTurns; i++) lines.push(asst([tool("Bash", { command: "ls" })], { entrypoint: entry }));
  if (withMemory) {
    lines.push(asst([tool("ToolSearch", { query: "select:mcp__backant-memory__memory_recall" })], { entrypoint: entry }));
    lines.push(asst([tool("mcp__backant-memory__memory_recall", { cue: "x" })], { entrypoint: entry }));
    lines.push(asst([tool("mcp__backant-memory__memory_write_ltm", {})], { entrypoint: entry }));
  }
  // sidechain noise
  lines.push(L({ type: "assistant", isSidechain: true, message: { content: [tool("mcp__backant-memory__memory_recall")] } }));
  return lines;
}

describe("summarizeSessionLines", () => {
  it("counts turns, memory calls by name, ToolSearch-for-memory, hook + digest presence; ignores sidechains", () => {
    const s = summarizeSessionLines(session(12, true), "proj-a");
    expect(s.entrypoint).toBe("cli");
    expect(s.assistantTurns).toBe(15);
    expect(s.memoryCalls).toEqual({ memory_recall: 1, memory_write_ltm: 1 });
    expect(s.toolSearchMemory).toBe(1);
    expect(s.sessionStartHook).toBe(true);
    expect(s.digestInjected).toBe(true);
    expect(s.userPrompts).toBe(1);
  });
});

describe("automatic recall", () => {
  // WHY: injected tokens are a cost. The report must show whether the agent then
  // opened a file that a hit cites, and must not credit files it had open already.
  // The text comes from the real formatter, so a format change breaks this test.
  it("counts a cited file as used only when it is opened for the first time after the recall", () => {
    const hit = (id: string, sources: string[]) => ({ id, tier: "ltm", type: "gotcha", content: "a fact", sources }) as any;
    const text = formatPromptRecall("o/r", [hit("a", ["src/known.ts"]), hit("b", ["src/new.ts:12"]), hit("c", ["src/shell.ts"]), hit("d", ["src/never.ts"]), hit("e", [])], new Date());
    const s = summarizeSessionLines([
      asst([tool("Read", { file_path: "/w/src/known.ts" })]),
      user("why does it fail"),
      L({ type: "attachment", isSidechain: false, attachment: { type: "hook_additional_context", hookEvent: "UserPromptSubmit", content: ["other hook", text] } }),
      asst([tool("Read", { file_path: "/w/src/known.ts" }), tool("Read", { file_path: "/w/src/new.ts" })]),
      asst([tool("Read", { file_path: "/w/src/new.ts" }), tool("Bash", { command: "cat 'src/shell.ts' | head" })]),
      asst([tool("Read", { file_path: "/w/src/xnever.ts" })]),
      L({ type: "system", subtype: "compact_boundary", compactMetadata: { trigger: "auto" } }),
      asst([tool("Read", { file_path: "/w/src/never.ts" })]), // the hit is gone from the context
    ], "a");
    expect(s.recall).toEqual({ prompts: 1, chars: text.length, hits: 5, citedNew: 3, citedOpened: 2 });
    const report = renderUsageReport(aggregateUsage([s, s], { minTurns: 1 }));
    expect(report).toContain("10 hits on 2 prompts");
    expect(report).toContain("4 of 6 hits");
  });
});

describe("aggregateUsage", () => {
  // WHY: adoption must be measured, not inferred from store size — this is the
  // table that revealed 91% of sessions were automation with no MCP at all.
  it("splits by entrypoint, applies the min-turns filter, and computes calls per 1k turns", () => {
    const sessions = [
      summarizeSessionLines(session(12, true), "a"),
      summarizeSessionLines(session(20, false), "a"),
      summarizeSessionLines(session(3, false), "a"),              // trivial → excluded
      summarizeSessionLines(session(30, false, "sdk-py"), "b"),
    ];
    const r = aggregateUsage(sessions, { minTurns: 10 });
    expect(r.totalSessions).toBe(3);
    const cli = r.byEntrypoint.find((e) => e.entrypoint === "cli")!;
    expect(cli.sessions).toBe(2);
    expect(cli.usedMemory).toBe(1);
    expect(cli.digestInjected).toBe(1);
    expect(cli.hookSeen).toBe(2);
    const sdk = r.byEntrypoint.find((e) => e.entrypoint === "sdk-py")!;
    expect(sdk.sessions).toBe(1);
    expect(sdk.usedMemory).toBe(0);
    expect(r.memoryCallsByName.memory_recall).toBe(1);
    // 2 memory calls over (15+20+30)=65 assistant turns → ~30.8 per 1k
    expect(r.callsPer1kTurns).toBeCloseTo(30.8, 1);
    const text = renderUsageReport(r);
    expect(text).toContain("cli");
    expect(text).toContain("sdk-py");
    expect(text).toContain("per 1k assistant turns");
  });
});
