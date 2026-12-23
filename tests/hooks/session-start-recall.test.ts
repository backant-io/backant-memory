import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildRecallDigest,
  dedupeById,
  chooseCues,
  buildDigestForCwd,
} from "../../src/hooks/session-start-recall.js";
import { openMemoryDb } from "../../src/memory/libsql-db.js";
import { writeStm } from "../../src/tools/memory/write-stm.js";
import type { Embedder } from "../../src/ollama/embeddings.js";
import type { RecallHit } from "../../src/tools/memory/recall.js";

function hit(p: Partial<RecallHit>): RecallHit {
  return { id: "x", content: "c", weight: 1, score: 0.5, sources: [], type: "fact", tier: "ltm", ...p };
}

// Deterministic fake embedder: identical vector for every text, so a seeded row's
// cosine to any cue is 0 (parallel vectors) and it always surfaces via the vector
// path. Keeps the digest tests fully offline — no live Ollama, no timeout.
const fakeEmbedder = {
  embed: async () => new Float32Array([0.1, 0.2, 0.3, 0.4]),
} as unknown as Embedder;

describe("buildRecallDigest", () => {
  it("renders a compact digest naming the repo", () => {
    const out = buildRecallDigest("backant-io/backant-send", [
      hit({ id: "a", type: "procedural", content: "builder mentality", score: 0.9 }),
      hit({ id: "b", type: "fact", content: "postal lane = cold email", score: 0.8 }),
    ]);
    expect(out).toContain("backant-io/backant-send");
    expect(out).toContain("builder mentality");
    expect(out).toContain("postal lane = cold email");
    expect(out.split("\n").length).toBeLessThan(40); // stays compact
  });

  it("does not show a captured answer as durable knowledge", () => {
    // WHY: the digest has no "unverified" label, and it tells the agent not to check its rows again.
    const captured = hit({ id: "c", content: "A: captured guess", sources: ["src/a.ts", "capture:stop"] });
    expect(buildRecallDigest("o/r", [captured])).toBe("");
    expect(buildRecallDigest("o/r", [captured, hit({ id: "n", content: "a verified note" })])).not.toContain("captured guess");
  });

  it("returns empty string when there are no hits", () => {
    expect(buildRecallDigest("o/r", [])).toBe("");
  });

  it("caps the digest at 6 short entries (it is re-read on every turn)", () => {
    const many = Array.from({ length: 30 }, (_, i) => hit({ id: `id${i}`, content: `c${i}`, score: i }));
    const lines = buildRecallDigest("o/r", many).split("\n").filter((l) => l.startsWith("- "));
    expect(lines.length).toBe(6);
    const long = buildRecallDigest("o/r", [hit({ id: "L", content: "z".repeat(2000) })]);
    expect(long.length).toBeLessThan(500);
  });
});

describe("dedupeById", () => {
  it("removes duplicate ids (first wins) and sorts by score desc", () => {
    const out = dedupeById([
      hit({ id: "a", score: 0.2 }),
      hit({ id: "a", score: 0.9 }),
      hit({ id: "b", score: 0.5 }),
    ]);
    // 'a' de-duped to its first occurrence (score 0.2); then sorted desc → b before a.
    expect(out.map((h) => h.id)).toEqual(["b", "a"]);
    expect(out[0].score).toBe(0.5);
  });
});

describe("chooseCues", () => {
  it("prepends dynamic cues from active task_state, keeping the fixed cues", () => {
    const cues = chooseCues({
      title: "auth methods",
      plan: [{ step: "add session refresh", status: "active" }],
      touched: [{ path: "src/auth/oauth.ts", sha: "abc" }],
    });
    expect(cues[0]).toBe("auth methods");
    expect(cues).toContain("add session refresh");
    expect(cues).toContain("oauth.ts");
    // Fixed cues still present as fallback breadth.
    expect(cues).toContain("known pitfalls and failure signatures");
  });

  it("falls back to exactly the fixed cues when there is no active task_state", () => {
    const cues = chooseCues(null);
    expect(cues).toEqual([
      "codebase architecture",
      "operating philosophy",
      "open priorities",
      "deployment health check command",
      "known pitfalls and failure signatures",
    ]);
  });
});

describe("buildDigestForCwd", () => {
  // Offline recall path: deterministic fake embedder, so these run without a live
  // Ollama and assert the REAL recall SQL — not the error-swallow path that a
  // missing embedder would take (that path returns "" for any input, seeded or not).
  it("recalls a seeded memory and includes its content in the digest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bam-hook-"));
    const db = await openMemoryDb({ localPath: join(dir, "m.db") });
    await writeStm({
      db, embedder: fakeEmbedder,
      input: { type: "fact", content: "codebase uses hexagonal architecture with ports and adapters", sources: [] },
    });
    const digest = await buildDigestForCwd(dir, { db, embedder: fakeEmbedder });
    expect(digest).toContain("hexagonal architecture with ports and adapters");
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("shows the latest session summary as its own section and keeps it out of the cue lines", async () => {
    // WHY: the deterministic summary is the resume bridge for repos without a
    // kairos epic; rendering it once, labelled, beats letting its long body win
    // BM25 against the fixed cues and crowd out durable rows.
    const { upsertSessionSummary } = await import("../../src/hooks/session-summary.js");
    const dir = mkdtempSync(join(tmpdir(), "bam-hook-"));
    const db = await openMemoryDb({ localPath: join(dir, "m.db") });
    await writeStm({ db, embedder: fakeEmbedder, input: { type: "fact", content: "deployment health check command is make health", sources: [] } });
    await upsertSessionSummary({ db, embedder: fakeEmbedder, sessionId: "s9", event: "SessionEnd",
      content: "Session 2026-08-18 on o/r@main (12 turns). Asked: fix auth. Touched: oauth.ts. Outcome: tests green." });
    const digest = await buildDigestForCwd(dir, { db, embedder: fakeEmbedder });
    expect(digest).toContain("## Last session — resume here");
    expect(digest).toContain("Outcome: tests green.");
    expect(digest).toContain("make health");
    // the summary body appears exactly once (its section), never as a "- (session_summary)" cue line
    expect(digest).not.toContain("(session_summary)");
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps a place for the knowledge when the user said many similar things", async () => {
    // WHY: the words of the user are not in the digest. They were taken out after the search, so 4 of them left no line.
    const dir = mkdtempSync(join(tmpdir(), "bam-hook-"));
    const db = await openMemoryDb({ localPath: join(dir, "m.db") });
    await writeStm({ db, embedder: fakeEmbedder, input: { type: "fact", content: "The deployment runs with make release and takes some minutes in the pipeline of the team", sources: [] } });
    for (let i = 0; i < 30; i++) await writeStm({ db, embedder: fakeEmbedder, fromUser: true, input: { type: "user_said", content: `deployment production deploy release architecture decisions conventions known issues failures ${i}`, sources: ["hook:UserPromptSubmit"] } });
    expect(await buildDigestForCwd(dir, { db, embedder: fakeEmbedder })).toContain("make release");
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("still builds the digest when the active task_state has no touched list", async () => {
    // WHY: task_state's touched is optional in the MCP schema. A row without it
    // made deriveDecisionCues throw, the daemon swallowed the error and every
    // session in that repo started with an empty digest (found 2026-12-11).
    const { taskStateWrite } = await import("../../src/tools/memory/task-state-write.js");
    const dir = mkdtempSync(join(tmpdir(), "bam-hook-"));
    const db = await openMemoryDb({ localPath: join(dir, "m.db") });
    await writeStm({ db, embedder: fakeEmbedder, input: { type: "fact", content: "deploys go through make release", sources: [] } });
    await taskStateWrite({ db, embedder: fakeEmbedder, input: { epic_id: "e1", title: "ship it", status: "active", plan: [{ step: "release", status: "active" }] } as never });
    const digest = await buildDigestForCwd(dir, { db, embedder: fakeEmbedder });
    expect(digest).toContain("make release");
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns '' when memory is empty", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bam-hook-"));
    const db = await openMemoryDb({ localPath: join(dir, "m.db") });
    expect(await buildDigestForCwd(dir, { db, embedder: fakeEmbedder })).toBe("");
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("wantsDigest", () => {
  // WHY: in headless agent runs the digest is a fixed cost on every turn and
  // per-prompt recall already brings what the task needs (eval 2026-12-11).
  it("is false for headless (sdk) sessions and true for interactive ones", async () => {
    const { wantsDigest } = await import("../../src/hooks/session-start-recall.js");
    expect(wantsDigest({ CLAUDE_CODE_ENTRYPOINT: "sdk-cli" })).toBe(false);
    expect(wantsDigest({ CLAUDE_CODE_ENTRYPOINT: "sdk-py" })).toBe(false);
    expect(wantsDigest({ CLAUDE_CODE_ENTRYPOINT: "cli" })).toBe(true);
    expect(wantsDigest({})).toBe(true);
  });
});
