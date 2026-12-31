import { describe, it, expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildMemoryServer, CORE_TOOL_NAMES, LEGACY_TOOL_NAMES } from "../src/server.js";
import type { Embedder } from "../src/ollama/embeddings.js";

const fakeEmbedder = { embed: async () => new Float32Array([0.1, 0.2, 0.3, 0.4]) } as unknown as Embedder;

const LEGACY_24 = [
  "memory_write_stm", "memory_write_ltm", "memory_write_episode",
  "memory_recall", "memory_recall_with_edges", "memory_recall_by_id",
  "memory_recall_by_edge", "memory_pattern_check",
  "memory_revise_ltm", "memory_reinforce", "memory_promote", "memory_demote",
  "memory_decay_sweep", "memory_bump_verdict_boost",
  "memory_edge_propose", "memory_edge_approve", "memory_edge_reject", "edges_pending",
  "task_state_write", "task_state_read",
  "procedure_propose", "procedure_outcome", "procedure_sweep", "procedure_grounding",
].sort();

const CORE_9 = [
  "memory_recall", "memory_write", "memory_write_episode", "memory_reinforce",
  "memory_edit", "memory_graph", "procedure", "task_state", "memory_maintain",
].sort();

async function srv(profile?: "core" | "full") {
  const dir = mkdtempSync(join(tmpdir(), "bam-"));
  return buildMemoryServer({ workspaceCwd: dir, memoryDbPath: join(dir, "m.db"), toolProfile: profile, embedder: fakeEmbedder });
}

describe("buildMemoryServer tool profiles", () => {
  // WHY: 25 tools with overlapping triggers is a surface the model under-uses;
  // 9 trigger-first tools is the interactive default. The legacy names must stay
  // reachable ("keep the legacy MCP open") for HTTP clients and old configs.
  it("core exposes exactly the 9 consolidated tools", async () => {
    const s = await srv("core");
    expect(s.listToolNames().sort()).toEqual(CORE_9);
    expect([...CORE_TOOL_NAMES].sort()).toEqual(CORE_9);
  });

  it("full exposes core + every legacy name (all 24 previous tools still callable), and is the default", async () => {
    const s = await srv("full");
    const names = s.listToolNames();
    for (const n of LEGACY_24) expect(names).toContain(n);
    for (const n of CORE_9) expect(names).toContain(n);
    expect(new Set(names).size).toBe(names.length);           // no duplicate registrations
    expect([...LEGACY_TOOL_NAMES].every((n) => LEGACY_24.includes(n))).toBe(true);
    const d = await srv();
    expect(d.listToolNames().length).toBe(names.length);
  });

  // WHY: a client with no tool search puts the core tool list in every context of every
  // session, so each character is paid again and again. Say more in the skill, not here.
  // 4,500 to 4,550 for memory_edit forget: the user must be able to remove a wrong entry.
  it("core tool list stays below 4,550 characters", async () => {
    const s = await srv("core");
    const client = new Client({ name: "size", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([s.createMcpServer().connect(a), client.connect(b)]);
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(9);
    expect(JSON.stringify(tools.map(({ _meta, ...t }) => t)).length).toBeLessThan(4550);
    // WHY: Claude Code puts only these in each model call (530 tokens, all nine: 2,171). With none
    // loaded, each session that saves or searches needs one more turn to load the tool first.
    expect(tools.filter((t) => t._meta?.["anthropic/alwaysLoad"]).map((t) => t.name).sort()).toEqual(["memory_recall", "memory_write"]);
  });

  it("has no kairos-cycle wording in tool descriptions", async () => {
    const s = await srv("full");
    for (const d of s.listToolDescriptions()) {
      expect(d).not.toMatch(/wake-judge|kairos-act|kairos-retry|kairos-observe|kairos-plan-epic|dream pipeline|Dream-only/i);
    }
  });
});

describe("consolidated tool dispatch", () => {
  // WHY: the short texts do not list each field, and an episode or an edge with a gap
  // was stored without a sign. dream_source_id is internal: a normal call does not have it.
  it("names the missing fields, and links two rows without dream_source_id", async () => {
    const s = await srv("core");
    await expect(s.callTool("procedure", { action: "grounding", situation: "x", action_type: "fix" })).rejects.toThrow("grounding needs trigger");
    await expect(s.callTool("procedure", { action: "outcome", procedure_id: "p", outcome: "success", judge_confirmed: true, evidence: "e" })).rejects.toThrow("outcome needs situation, action_type");
    await expect(s.callTool("memory_graph", { action: "propose", from: "a", to: "b" })).rejects.toThrow("propose needs type, reason");
    const e = (await s.callTool("memory_graph", { action: "propose", from: "a", to: "b", type: "contradicts", reason: "r" })) as any;
    expect(e.edge_id).toBeGreaterThan(0);
    // an older session still sends null, as the earlier schema permitted
    const old = (await s.callTool("memory_graph", { action: "propose", from: "a", to: "b", type: "supports", reason: "r", dream_source_id: null })) as any;
    expect(old.edge_id).toBeGreaterThan(e.edge_id);
  });

  it("memory_write routes by tier, requires a reason for ltm, and memory_recall returns {hits} with a nudge when empty", async () => {
    const s = await srv("core");
    const empty = (await s.callTool("memory_recall", { cue: "anything at all" })) as any;
    expect(empty.hits).toEqual([]);
    expect(empty.note).toMatch(/no memories/i);
    await expect(s.callTool("memory_write", { tier: "ltm", type: "lesson", content: "x", sources: [] })).rejects.toThrow(/reason/);
    const stm = (await s.callTool("memory_write", { tier: "stm", type: "observation", content: "flaky test in ci on arm64", sources: ["ci"] })) as any;
    expect(stm.id.startsWith("stm_")).toBe(true);
    const ltm = (await s.callTool("memory_write", { tier: "ltm", type: "lesson", content: "always run make health before deploy", sources: ["runbook"], reason: "verified twice" })) as any;
    expect(ltm.id).toMatch(/^ltm_.*lesson_\d+$/);
    const r = (await s.callTool("memory_recall", { cue: "deploy health", k: 5 })) as any;
    expect(r.hits.length).toBe(2);
    expect(r.note).toBeUndefined();
    // by id
    const one = (await s.callTool("memory_recall", { cue: "", id: ltm.id })) as any;
    expect(one.hits[0].id).toBe(ltm.id);
    // with edges walk still works
    const we = (await s.callTool("memory_recall", { cue: "deploy", with_edges: true, edge_depth: 1 })) as any;
    expect(Array.isArray(we.hits)).toBe(true);
  });

  it("memory_edit revises/promotes/demotes; memory_reinforce defaults; memory_maintain sweeps", async () => {
    const s = await srv("core");
    const stm = (await s.callTool("memory_write", { tier: "stm", type: "observation", content: "obs", sources: [] })) as any;
    const promoted = (await s.callTool("memory_edit", { action: "promote", id: stm.id, reason: "confirmed" })) as any;
    expect(promoted.ltm_id).toMatch(/^ltm_.*observation_\d+$/);
    const revised = (await s.callTool("memory_edit", { action: "revise", id: promoted.ltm_id, new_content: "obs v2", reason: "clarified" })) as any;
    expect(revised.new_version).toBe(1);
    const reinforced = (await s.callTool("memory_reinforce", { id: promoted.ltm_id })) as any;   // factor/reason default
    expect(reinforced.new_weight).toBeGreaterThan(0);
    const demoted = (await s.callTool("memory_edit", { action: "demote", id: promoted.ltm_id, reason: "contradicted" })) as any;
    expect(demoted.stm_id ?? demoted.id).toBeTruthy();
    const sweep = (await s.callTool("memory_maintain", { action: "decay_sweep" })) as any;
    expect(typeof sweep.decayed_n).toBe("number");
    const pat = (await s.callTool("memory_maintain", { action: "pattern_check", domains: ["ci"] })) as any;
    expect(pat.ci).toBeDefined();
    await expect(s.callTool("memory_edit", { action: "nope", id: "x", reason: "r" })).rejects.toThrow(/action/);
  });

  // WHY: the user can say that an entry is wrong. Before this action an agent could change the text of an ltm entry only.
  it("memory_edit forget takes an entry out of recall", async () => {
    const s = await srv("core");
    const stm = (await s.callTool("memory_write", { tier: "stm", type: "observation", content: "the deploy runs on Fridays", sources: [] })) as any;
    await s.callTool("memory_edit", { action: "forget", id: stm.id, reason: "the user said it is old" });
    const r = (await s.callTool("memory_recall", { cue: "deploy Fridays", k: 5 })) as any;
    expect(r.hits.map((h: any) => h.id)).not.toContain(stm.id);
    await expect(s.callTool("memory_edit", { action: "forget", id: stm.id, reason: "again" })).rejects.toThrow(/not found/);
    // A plan is read with no look at valid_to: forget would leave it active.
    const plan = (await s.callTool("task_state", { action: "write", epic_id: "e1", title: "T", status: "active", plan: [{ step: "a", status: "active" }], open_threads: [], touched: [], blockers: [] })) as any;
    await expect(s.callTool("memory_edit", { action: "forget", id: plan.id, reason: "old" })).rejects.toThrow(/task_state/);
  });

  it("task_state read/write, memory_graph pending/list, procedure sweep dispatch", async () => {
    const s = await srv("core");
    await s.callTool("task_state", { action: "write", epic_id: "e1", title: "T", status: "active", plan: [{ step: "a", status: "active" }], open_threads: [], touched: [], blockers: [] });
    const ts = (await s.callTool("task_state", { action: "read" })) as any;
    expect(ts.active[0].epic_id).toBe("e1");
    const pending = (await s.callTool("memory_graph", { action: "pending" })) as any;
    expect(Array.isArray(pending.edges ?? pending)).toBe(true);
    const listed = (await s.callTool("memory_graph", { action: "list" })) as any;
    expect(Array.isArray(listed.edges ?? listed)).toBe(true);
    const sw = (await s.callTool("procedure", { action: "sweep" })) as any;
    expect(typeof sw.scanned).toBe("number");
    // legacy name still answers in full profile
    const f = await srv("full");
    const legacy = (await f.callTool("task_state_read", {})) as any;
    expect(Array.isArray(legacy.active)).toBe(true);
    // episode without epic/cycle in core
    const ep = (await s.callTool("memory_write_episode", { situation: "s", action_type: "fix", action_taken: "a", expected: "success", outcome: "failure", evidence: "e" })) as any;
    expect(ep.weight).toBe(2);
  });
});
