import { createHash } from "node:crypto";
import type { MemoryDb } from "./libsql-db.js";

export interface CacheKeyInput {
  cue: string;
  tier?: string;
  types?: string[];
  not_types?: string[];
  min_score?: number;
  repo?: string;
  /** Hit count of the call: the cached list is cut to it, so a larger k needs its own entry. */
  k?: number;
}

export function cacheKey(input: CacheKeyInput): string {
  const norm = {
    cue: input.cue,
    tier: input.tier ?? "any",
    types: [...(input.types ?? [])].sort(),
    ...(input.not_types?.length && { not_types: [...input.not_types].sort() }),
    min_score: input.min_score,
    repo: input.repo ?? "",
    k: input.k,
  };
  return createHash("sha256").update(JSON.stringify(norm)).digest("hex");
}

export async function currentMemorySeq(db: MemoryDb): Promise<number> {
  const r = await db.get<{ s: number }>("SELECT change_seq as s FROM memory_state WHERE id = 1");
  return Number(r?.s ?? 0);
}

export async function readCache(db: MemoryDb, key: string): Promise<{
  result: unknown;
  memory_seq_at_recall: number;
} | null> {
  const row = await db.get<{ result: string; memory_seq_at_recall: number }>(
    "SELECT result, memory_seq_at_recall FROM recall_cache WHERE cue_hash = ?",
    [key]
  );
  if (!row) return null;
  return { result: JSON.parse(row.result), memory_seq_at_recall: Number(row.memory_seq_at_recall) };
}

/** Old rows deleted by each cache write. A slice, not all: the first delete in a
 *  store with 80 MB of old rows must stay inside the prompt hook's time limit. */
const STALE_SLICE = 200;

/**
 * Store one result and delete a slice of the rows that can never be served
 * again: recall serves a row only at the change_seq it was written with, and
 * change_seq only increases. Without the delete, each new cue leaves its full
 * result in the file for all time.
 */
export async function writeCache(
  db: MemoryDb,
  key: string,
  result: unknown,
  memory_seq: number
): Promise<void> {
  const now = new Date().toISOString();
  await db.batch([
    {
      sql: `INSERT INTO recall_cache (cue_hash, result, memory_seq_at_recall, created)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(cue_hash) DO UPDATE SET
       result = excluded.result,
       memory_seq_at_recall = excluded.memory_seq_at_recall,
       created = excluded.created`,
      args: [key, JSON.stringify(result), memory_seq, now],
    },
    {
      sql: `DELETE FROM recall_cache WHERE cue_hash IN
              (SELECT cue_hash FROM recall_cache WHERE memory_seq_at_recall < ? LIMIT ${STALE_SLICE})`,
      args: [memory_seq],
    },
  ]);
}
