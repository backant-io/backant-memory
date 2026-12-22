import { describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemoryDb } from "../../src/memory/libsql-db.js";
import type { Embedder } from "../../src/ollama/embeddings.js";
import { recall } from "../../src/tools/memory/recall.js";
import { writeStm } from "../../src/tools/memory/write-stm.js";
import { writeLtm } from "../../src/tools/memory/write-ltm.js";
import { writeEpisode } from "../../src/tools/memory/write-episode.js";
import { taskStateWrite } from "../../src/tools/memory/task-state-write.js";
import { procedurePropose } from "../../src/tools/memory/procedure-propose.js";
import { reviseLtm } from "../../src/tools/memory/revise-ltm.js";

// WHY: a save with no Ollama stopped with "fetch failed" and the memory was lost. The agent
// does not try again in the next session, so the fact was gone.
const down = { embed: async () => { throw new Error("fetch failed"); } } as unknown as Embedder;
const texts: string[] = [];
const up = { embed: async (t: string) => { texts.push(t); return new Float32Array(1024).fill(t.length % 7 + 1); } } as unknown as Embedder;
const open = () => openMemoryDb({ localPath: join(mkdtempSync(join(tmpdir(), "late-")), "ns.db"), repo: "acme/shop" });
const noVector = (db: Awaited<ReturnType<typeof open>>) => db.all<{ type: string }>("SELECT type FROM memory WHERE embedding IS NULL").then((r) => r.map((x) => x.type).sort());

describe("a save with no embedding model", () => {
  it("keeps each kind of row, finds it by its words, and the next save fills the vectors", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const db = await open();
    const deps = { db, embedder: down };
    const stm = await writeStm({ ...deps, input: { type: "observation", content: "vouchers expire at midnight", sources: [] } });
    const ltm = await writeLtm({ ...deps, input: { type: "gotcha", content: "old text", sources: [], reason: "r" } });
    await reviseLtm({ ...deps, id: ltm.id, new_content: "the staging proxy drops cookies", reason: "r", dream_source_id: null });
    await writeEpisode({ ...deps, input: { situation: "deploy stopped", action_type: "fix", action_taken: "restarted the runner", expected: "success", outcome: "success", evidence: "log" } as any });
    await taskStateWrite({ ...deps, input: { epic_id: "e1", title: "move the invoices", status: "active", plan: [], open_threads: [], touched: [], blockers: [] } as any });
    await procedurePropose({ ...deps, input: { name: "release", trigger: "a release is due", steps: ["tag"], depends_on_paths: [], validated_at_sha: "0", sources: [] } });
    // Fail loud: the agent and the user see that the entry is not complete.
    expect(stm.note).toMatch(/only the words/);
    expect(await noVector(db)).toEqual(["episode", "gotcha", "observation", "procedure", "task_state"]);
    const hits = await recall({ ...deps, input: { cue: "when do vouchers expire" } });
    expect(hits[0]!.id).toBe(stm.id);

    texts.length = 0;
    const next = await writeStm({ db, embedder: up, input: { type: "observation", content: "new fact", sources: [] } });
    expect(next.note).toBeUndefined();
    expect(await noVector(db)).toEqual([]);
    // The vector comes from the same text as in a normal save, or the row is found by the wrong meaning.
    expect(texts.sort()).toEqual(["deploy stopped restarted the runner", "move the invoices", "new fact", "release\na release is due", "the staging proxy drops cookies", "vouchers expire at midnight"]);
    await db.close();
  });

  it("saves the new row also when the vectors of older rows fail", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const db = await open();
    await writeStm({ db, embedder: down, input: { type: "observation", content: "first", sources: [] } });
    const once = { embed: vi.fn(async () => new Float32Array(1024).fill(1)).mockResolvedValueOnce(new Float32Array(1024).fill(1)).mockRejectedValue(new Error("fetch failed")) } as unknown as Embedder;
    const { id } = await writeStm({ db, embedder: once, input: { type: "observation", content: "second", sources: [] } });
    expect(await db.all("SELECT id FROM memory WHERE embedding IS NOT NULL")).toEqual([{ id }]);
    await db.close();
  });
});
