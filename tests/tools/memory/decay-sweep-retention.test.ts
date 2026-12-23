import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openMemoryDb } from "../../../src/memory/libsql-db.js";
import { decaySweep } from "../../../src/tools/memory/decay-sweep.js";
import { saveStatement } from "../../../src/memory/statements.js";
import type { Embedder } from "../../../src/ollama/embeddings.js";

let tempDir: string;
afterEach(() => { if (tempDir) rmSync(tempDir, { recursive: true, force: true }); });

async function open() {
  tempDir = mkdtempSync(join(tmpdir(), "kairos-decay-retain-"));
  return openMemoryDb({ localPath: join(tempDir, ".index.db") });
}

async function insEpisode(db: any, id: string, weight: number, sources: string[]) {
  await db.batch([
    {
      sql: `INSERT INTO memory (id, repo, tier, type, content, sources, weight, created, last_reinforced)
            VALUES (?, '', 'stm', 'episode', '{}', ?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
      args: [id, JSON.stringify(sources), weight],
    },
    {
      sql: "INSERT INTO memory_fts(rowid, content) VALUES ((SELECT rowid FROM memory WHERE id = ?), '{}')",
      args: [id],
    },
  ]);
}

describe("decaySweep — words of the user", () => {
  // WHY: an agent runs the sweep as hygiene. Seven sweeps deleted each short-term row, so also "we deploy on Thursdays only".
  it("keeps what the user said at full weight, however many sweeps run", async () => {
    const db = await open();
    const embedder = { embed: async () => new Float32Array([0.1, 0.2, 0.3, 0.4]) } as unknown as Embedder;
    const { id } = await saveStatement(db, embedder, "We deploy on Thursdays only.");
    await insEpisode(db, "plain_ep", 1, ["epic:done"]);
    for (let i = 0; i < 10; i++) await decaySweep({ db });
    expect(await db.all("SELECT id, weight FROM memory")).toEqual([{ id, weight: 1 }]);
    // The sweep of 0.2.1 to 0.4.1 also decays this row, but the tag keeps it.
    expect((await db.get<{ sources: string }>("SELECT sources FROM memory WHERE id = ?", [id]))!.sources).toContain('"retained"');
  });
});

describe("decaySweep — surprise retention exemption", () => {
  it("does not archive a retained episode even when its decayed weight drops below the cutoff", async () => {
    const db = await open();
    // Both start below the archive cutoff after one decay; one is retained.
    await insEpisode(db, "retained_ep", 0.05, ["epic:done", "retained"]);
    await insEpisode(db, "plain_ep", 0.05, ["epic:done"]);

    await decaySweep({ db });

    const retained = await db.get<{ id: string }>("SELECT id FROM memory WHERE id = 'retained_ep'");
    expect(retained).toBeTruthy(); // survived
    const plain = await db.get<{ id: string }>("SELECT id FROM memory WHERE id = 'plain_ep'");
    expect(plain).toBeUndefined(); // archived
  });
});
