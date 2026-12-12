import { describe, it, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  shouldRecallPrompt,
  cueFromPrompt,
  formatAge,
  formatPromptRecall,
  contentBudgets,
  filterAlreadyInjected,
  rememberInjected,
} from "../../src/hooks/prompt-recall.js";
import type { RecallHit } from "../../src/tools/memory/recall.js";

const NOW = new Date("2026-08-18T12:00:00Z");
function hit(p: Partial<RecallHit>): RecallHit {
  return { id: "ltm_lesson_001", content: "use pnpm, not npm", weight: 1, score: 0.7, sources: [], type: "lesson", tier: "ltm",
    created: "2026-08-01T00:00:00Z", last_reinforced: "2026-08-15T00:00:00Z", ...p };
}

describe("shouldRecallPrompt", () => {
  // WHY: slash commands and one-word replies ("yes", "continue") are not cues;
  // recalling on them injects noise into every turn and burns the daemon budget.
  it("skips slash commands, empty and very short prompts", () => {
    expect(shouldRecallPrompt("/commit")).toBe(false);
    expect(shouldRecallPrompt("")).toBe(false);
    expect(shouldRecallPrompt("yes")).toBe(false);
    expect(shouldRecallPrompt("continue")).toBe(false);
  });
  it("accepts a real task prompt", () => {
    expect(shouldRecallPrompt("fix the auth token refresh bug in oauth.ts")).toBe(true);
  });
});

describe("cueFromPrompt", () => {
  it("collapses whitespace and truncates a pasted-log prompt so embedding stays cheap", () => {
    const long = "look at this\n\n" + "x".repeat(5000);
    const cue = cueFromPrompt(long);
    expect(cue.length).toBeLessThanOrEqual(600);
    expect(cue.startsWith("look at this x")).toBe(true);
  });
});

describe("formatAge", () => {
  it("renders human ages", () => {
    expect(formatAge("2026-08-18T09:00:00Z", NOW)).toBe("today");
    expect(formatAge("2026-08-15T00:00:00Z", NOW)).toBe("3d");
    expect(formatAge("2026-07-01T00:00:00Z", NOW)).toBe("6w");
    expect(formatAge("2026-01-01T00:00:00Z", NOW)).toBe("7mo");
    expect(formatAge(undefined, NOW)).toBe("?");
  });
});

describe("formatPromptRecall", () => {
  it("renders hits with tier/type/age/id and a reinforce footer; episodes are compacted", () => {
    const out = formatPromptRecall("backant-io/x", [
      hit({}),
      hit({ id: "stm_2026-08-10_ab", tier: "stm", type: "episode", last_reinforced: "2026-08-10T00:00:00Z",
        content: JSON.stringify({ situation: "migrating db", action_taken: "ran migrate", expected: "success", outcome: "failure", evidence: "SQLITE_BUSY" }) }),
    ], NOW);
    expect(out).toContain("backant-io/x");
    expect(out).toContain("[ltm · lesson · 3d]");
    expect(out).toContain("use pnpm, not npm");
    expect(out).toContain("ltm_lesson_001");
    // episode JSON is not dumped raw
    expect(out).not.toContain('"situation"');
    expect(out).toContain("migrating db");
    expect(out).toContain("outcome: failure");
    expect(out).toContain("memory_reinforce");
  });
  it("shows up to 3 cited sources so a hit can be confirmed with one targeted read", () => {
    // WHY: without the cited file the model re-searches the repo to confirm a hit,
    // which costs the turns the recall was meant to save.
    const out = formatPromptRecall("o/r", [hit({ sources: ["src/a.ts:12", "src/b.ts", "docs/c.md", "d.md"] })], NOW);
    expect(out).toContain("[src: src/a.ts:12, src/b.ts, docs/c.md]");
    expect(out).not.toContain("d.md]");
  });
  it("labels an auto-captured answer as unverified", () => {
    // WHY: a captured row is model output and may quote untrusted text.
    const out = formatPromptRecall("o/r", [hit({ sources: ["src/a.ts", "capture:stop"] })], NOW);
    expect(out).toContain("[auto-captured answer (unverified); src: src/a.ts]");
    expect(out).not.toContain("capture:stop");
  });
  it("returns empty for no hits and truncates long content", () => {
    expect(formatPromptRecall("o/r", [], NOW)).toBe("");
    const out = formatPromptRecall("o/r", [hit({ content: "y".repeat(2000) })], NOW);
    expect(out.length).toBeLessThan(1400);
    expect(out).toContain("…");
  });
  it("gives the best hit a full body and splits the rest of the budget by score", () => {
    // Pool 420. Rest scores 0.6, 0.3, 0.1 → shares 0.6, 0.3, 0.1 → 252, 140 (floor), 140 (floor).
    expect(contentBudgets([
      { score: 0.9 }, { score: 0.6 }, { score: 0.3 }, { score: 0.1 },
    ])).toEqual([900, 252, 140, 140]);
    // Tied or missing scores share the pool evenly, still floored.
    expect(contentBudgets([{ score: 0.5 }, { score: 0.5 }, { score: 0.5 }, { score: 0.5 }])).toEqual([900, 140, 140, 140]);
    expect(contentBudgets([{ score: 0 }, { score: 0 }])).toEqual([900, 280]);
    expect(contentBudgets([])).toEqual([]);
    const out = formatPromptRecall("o/r", [
      hit({ id: "low", score: 0.2, content: "L".repeat(2000), sources: ["src/flask/sessions.py", "capture:stop"] }),
      hit({ id: "high", score: 0.9, content: "H".repeat(2000) }),
    ], NOW);
    const lines = out.split("\n");
    const high = lines.find((l) => l.includes("(high)"))!;
    const low = lines.find((l) => l.includes("(low)"))!;
    expect(lines.indexOf(high)).toBeLessThan(lines.indexOf(low));
    expect(high.length).toBeGreaterThan(low.length + 400);
    // A short body still carries the file map.
    expect(low).toContain("src: src/flask/sessions.py");
    expect(low).toContain("auto-captured answer (unverified)");
    expect(low).toContain("…");
    // Four full 900-char bodies no longer fit in the injection.
    expect(out.length).toBeLessThan(900 * 3);
  });
});

describe("per-session injected-id memory", () => {
  // WHY: the same top hits would otherwise be re-injected on every prompt of a
  // long session — the model has already seen them; repeating them is pure noise.
  it("filters ids already injected in this session and persists across calls", () => {
    const dir = mkdtempSync(join(tmpdir(), "pr-"));
    const first = filterAlreadyInjected(dir, "sess-1", [hit({ id: "a" }), hit({ id: "b" })]);
    expect(first.map((h) => h.id)).toEqual(["a", "b"]);
    rememberInjected(dir, "sess-1", first);
    const second = filterAlreadyInjected(dir, "sess-1", [hit({ id: "a" }), hit({ id: "c" })]);
    expect(second.map((h) => h.id)).toEqual(["c"]);
    // another session is unaffected
    expect(filterAlreadyInjected(dir, "sess-2", [hit({ id: "a" })]).map((h) => h.id)).toEqual(["a"]);
  });
});
