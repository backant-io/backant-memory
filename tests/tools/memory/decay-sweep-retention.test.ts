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
  const embedder = { embed: async () => new Float32Array([0.1, 0.2, 0.3, 0.4]) } as unknown as Embedder;
  const day = (d: number) => () => new Date(Date.UTC(2026, 11, d));

  const weight = async (db: any, id: string) => (await db.get("SELECT weight FROM memory WHERE id = ?", [id]))?.weight as number | undefined;

  // WHY: the owner's store kept "We have a ton of usage limits left" and 256 tasks of past days at full
  // weight, and the prompt hook showed them in new sessions after the facts had changed.
  // The owner: 14 days, and the weight falls each day (not one drop at the end).
  it("lose weight each day and go after 14 days", async () => {
    const db = await open();
    const { id } = await saveStatement(db, embedder, "We have a ton of usage limits left.", day(1));
    let last = 1;
    for (let d = 2; d <= 14; d++) {
      await decaySweep({ db, now: day(d) });
      const w = await weight(db, id);
      expect(w).toBeCloseTo(0.1 ** ((d - 1) / 14));
      expect(w).toBeLessThan(last);
      last = w!;
    }
    await decaySweep({ db, now: day(16) });
    expect(await weight(db, id)).toBeUndefined();
  });

  // WHY: an agent can run the sweep as hygiene, many times in a row. Seven calls must not delete what the user said today.
  it("ten sweeps on one day delete none", async () => {
    const db = await open();
    const { id } = await saveStatement(db, embedder, "We deploy on Thursdays only.", day(1));
    for (let i = 0; i < 10; i++) await decaySweep({ db, now: day(2) });
    expect(await weight(db, id)).toBeCloseTo(0.1 ** (1 / 14));
  });

  // WHY: a rule that the user still gives is a rule now. Only a newer time counts: the backfill reads old sessions.
  it("said again, a row gets its full weight and its 14 days again", async () => {
    const db = await open();
    const { id } = await saveStatement(db, embedder, "We deploy on Thursdays only.", day(10));
    await decaySweep({ db, now: day(13) });
    await saveStatement(db, embedder, "We deploy on Thursdays only.", day(2), undefined, true);
    expect(await weight(db, id)).toBeCloseTo(0.1 ** (3 / 14));
    await saveStatement(db, embedder, "We deploy on Thursdays only.", day(14));
    expect(await weight(db, id)).toBe(1);
    await decaySweep({ db, now: day(27) });
    expect(await weight(db, id)).toBeCloseTo(0.1 ** (13 / 14));
    await decaySweep({ db, now: day(29) });
    expect(await weight(db, id)).toBeUndefined();
  });
});

describe("decaySweep — plans", () => {
  const now = new Date("2026-12-31T00:00:00Z");
  const ago = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
  async function insPlan(db: any, epic: string, changed: string) {
    await db.run(
      `INSERT INTO memory (id, repo, tier, type, content, sources, weight, created, last_reinforced)
       VALUES (?, '', 'ltm', 'task_state', ?, '[]', 1.0, ?, ?)`,
      [`ts_${epic}`, JSON.stringify({ epic_id: epic, status: "active" }), changed, changed]
    );
    await db.run(
      `INSERT INTO memory (id, repo, tier, type, content, sources, weight, created, last_reinforced)
       VALUES (?, '', 'stm', 'episode', ?, '[]', 0.05, ?, ?)`,
      [`ep_${epic}`, JSON.stringify({ epic_id: epic }), changed, changed]
    );
  }

  // WHY: 56 plans of one store were "active" with no change for 14 days or more. Nobody worked on them,
  // but they and their episodes were exempt for ever.
  it("an active plan with no change for 14 days decays, and its episodes go", async () => {
    const db = await open();
    await insPlan(db, "live", ago(13));
    await insPlan(db, "old", ago(15));
    await decaySweep({ db, now: () => now });
    expect(await db.all("SELECT id, weight FROM memory ORDER BY id")).toEqual([
      { id: "ep_live", weight: 0.05 },
      { id: "ts_live", weight: 1 },
      { id: "ts_old", weight: 0.98 },
    ]);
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
