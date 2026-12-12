import type { MemoryDb } from "./libsql-db.js";

/**
 * Embeddings are stored as libSQL `vector8` (int8, one byte per dimension plus
 * a small header). Legacy rows are raw `vector32` blobs whose byte length is a
 * multiple of 4; every `vector8` length we checked (dims 1..4096) is 3 mod 4,
 * so the two never collide.
 *
 * A 100k-row store of 1024-d float32 embeddings is ~400MB of vectors and a full
 * cosine scan of ~0.25s. int8 is ~4× smaller, keeps the same top-10 neighbors
 * on clustered vectors, and must not be rewritten in one shot: the prompt hook
 * exits at 2.5s, and converting 100k rows takes longer than that.
 */
export const EMBEDDING_VECTOR_FN = "vector8";

/** `vector8(?)` — the placeholder writers bind the JSON embedding to. */
export const EMBEDDING_BIND = `${EMBEDDING_VECTOR_FN}(?)`;

const STORAGE_KEY = "embed_storage";
/** Converted and the file has been vacuumed (or never held legacy blobs). */
const STORAGE_DONE = "vector8";
/** Converted, but free pages from the rewrite are still in the file. */
const STORAGE_LOOSE = "vector8-loose";

/**
 * Per-recall rewrite budget. Steady-state recall at 100k rows is ~0.6s, so
 * this slice plus that scan stays inside the 2.5s prompt-hook deadline.
 */
export const QUANTIZE_BUDGET_MS = 400;

export interface QuantizeOpts {
  /** Stop starting new batches after this many milliseconds. Default: run until done. */
  budgetMs?: number;
  /** Rows per UPDATE. */
  batch?: number;
  /** Test seam: stop after this many batches even if legacy rows remain. */
  maxBatches?: number;
}

/**
 * Rewrite legacy vector32 embeddings to vector8, in batches.
 * Returns "vector8" when none remain (recorded in memory_meta) or "mixed"
 * when the budget or maxBatches stopped early. Safe to call on every recall:
 * a finished store is one meta read.
 */
export async function quantizeEmbeddings(
  db: MemoryDb,
  opts: QuantizeOpts = {}
): Promise<"vector8" | "mixed"> {
  const budgetMs = opts.budgetMs ?? Number.POSITIVE_INFINITY;
  const batch = Math.max(1, Math.min(500, opts.batch ?? 200));
  const started = Date.now();
  let batches = 0;

  const meta = await db.get<{ value: string }>(
    "SELECT value FROM memory_meta WHERE key = ?",
    [STORAGE_KEY]
  );
  if (meta?.value === STORAGE_DONE) return "vector8";
  // A budgeted recall finished the rewrite earlier and left the free pages.
  // Only an unbounded call (not the prompt hook) reclaims them.
  if (meta?.value === STORAGE_LOOSE) {
    if (!Number.isFinite(budgetMs)) await vacuum(db);
    return "vector8";
  }

  for (;;) {
    if (Date.now() - started >= budgetMs) return "mixed";
    if (opts.maxBatches !== undefined && batches >= opts.maxBatches) return "mixed";

    const ids = await db.all<{ id: string }>(
      `SELECT id FROM memory
        WHERE embedding IS NOT NULL AND length(embedding) % 4 = 0
        LIMIT ${batch}`
    );
    if (ids.length === 0) {
      // The prompt hook's budget must not VACUUM: rewriting a 100k-row file
      // does not fit in the 2.5s deadline. An unbounded call reclaims the
      // pages the rewrite freed (vector32 → vector8 leaves them in the file).
      const loose = batches > 0 && Number.isFinite(budgetMs);
      if (!loose && batches > 0) await vacuum(db);
      await markStorage(db, loose ? STORAGE_LOOSE : STORAGE_DONE);
      return "vector8";
    }

    const placeholders = ids.map(() => "?").join(",");
    await db.run(
      `UPDATE memory SET embedding = vector8(vector_extract(embedding))
        WHERE id IN (${placeholders})`,
      ids.map((r) => r.id)
    );
    const stuck = await db.get<{ id: string }>(
      "SELECT id FROM memory WHERE id = ? AND length(embedding) % 4 = 0",
      [ids[0]!.id]
    );
    if (stuck) {
      throw new Error(
        `backant-memory: quantize left a vector32 blob on ${stuck.id}`
      );
    }
    batches++;
  }
}

async function markStorage(db: MemoryDb, value: string): Promise<void> {
  await db.run(
    `INSERT INTO memory_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [STORAGE_KEY, value]
  );
}

async function vacuum(db: MemoryDb): Promise<void> {
  await db.run("VACUUM");
  await markStorage(db, STORAGE_DONE);
}
