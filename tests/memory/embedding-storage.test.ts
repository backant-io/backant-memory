import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openMemoryDb } from "../../src/memory/libsql-db.js";
import { embeddingToJson } from "../../src/memory/embedding-util.js";
import { quantizeEmbeddings } from "../../src/memory/embedding-storage.js";
import { writeLtm } from "../../src/tools/memory/write-ltm.js";
import { recall } from "../../src/tools/memory/recall.js";
import type { Embedder } from "../../src/ollama/embeddings.js";

let tempDir: string;
afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

const VEC = new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]);
const embedder = { async embed() { return VEC; } } as unknown as Embedder;

async function legacyRow(db: Awaited<ReturnType<typeof openMemoryDb>>, id: string, content: string) {
  await db.run(
    `INSERT INTO memory (id,repo,tier,type,content,sources,weight,created,last_reinforced,embedding)
     VALUES (?,?,?,?,?,?,?,?,?, vector32(?))`,
    [id, "o/r", "ltm", "fact", content, "[]", 1, "2026-01-01", "2026-01-01", embeddingToJson(VEC)]
  );
  await db.run(
    "INSERT INTO memory_fts(rowid, content) VALUES ((SELECT rowid FROM memory WHERE id = ?), ?)",
    [id, content]
  );
}

describe("vector8 embedding storage", () => {
  it("writes new rows as vector8 (length not divisible by 4)", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "emb-v8-"));
    const db = await openMemoryDb({ localPath: join(tempDir, "mem.db") });
    const { id } = await writeLtm({
      db, embedder, repo: "o/r",
      input: { type: "fact", content: "ship cold email first", sources: ["x"], reason: "r" },
    });
    const row = await db.get<{ n: number }>("SELECT length(embedding) AS n FROM memory WHERE id = ?", [id]);
    expect(Number(row!.n) % 4).toBe(3);
    const hits = await recall({ db, embedder, repo: "o/r", input: { cue: "ship cold email", k: 4 } });
    expect(hits.map((h) => h.id)).toContain(id);
    await db.close();
  });

  it("opening a store does not rewrite legacy vector32 blobs", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "emb-v8-"));
    const path = join(tempDir, "mem.db");
    const db = await openMemoryDb({ localPath: path });
    await legacyRow(db, "old", "legacy fact about postal");
    await db.close();
    const again = await openMemoryDb({ localPath: path });
    const row = await again.get<{ n: number }>("SELECT length(embedding) AS n FROM memory WHERE id = 'old'");
    expect(Number(row!.n) % 4).toBe(0);
    await again.close();
  });

  it("quantizes a legacy blob and recall still returns it", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "emb-v8-"));
    const db = await openMemoryDb({ localPath: join(tempDir, "mem.db") });
    await legacyRow(db, "old", "legacy fact about postal");
    await legacyRow(db, "other", "unrelated gardening notes");
    const done = await quantizeEmbeddings(db);
    expect(done).toBe("vector8");
    const row = await db.get<{ n: number }>("SELECT length(embedding) AS n FROM memory WHERE id = 'old'");
    expect(Number(row!.n) % 4).toBe(3);
    const hits = await recall({
      db, embedder, repo: "o/r", bypassCache: true,
      input: { cue: "legacy fact about postal", k: 2 },
    });
    expect(hits[0]?.id).toBe("old");
    const meta = await db.get<{ value: string }>("SELECT value FROM memory_meta WHERE key = 'embed_storage'");
    expect(meta?.value).toBe("vector8");
    await db.close();
  });

  it("stops after maxBatches and finishes on the next call", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "emb-v8-"));
    const db = await openMemoryDb({ localPath: join(tempDir, "mem.db") });
    await legacyRow(db, "a", "alpha postal");
    await legacyRow(db, "b", "beta postal");
    await legacyRow(db, "c", "gamma postal");
    const mid = await quantizeEmbeddings(db, { batch: 1, maxBatches: 1 });
    expect(mid).toBe("mixed");
    const left = await db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM memory WHERE length(embedding) % 4 = 0"
    );
    expect(Number(left!.n)).toBe(2);
    expect(await quantizeEmbeddings(db)).toBe("vector8");
    const none = await db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM memory WHERE embedding IS NOT NULL AND length(embedding) % 4 = 0"
    );
    expect(Number(none!.n)).toBe(0);
    await db.close();
  });
});
