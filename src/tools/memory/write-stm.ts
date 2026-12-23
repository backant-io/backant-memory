import { randomBytes } from "node:crypto";
import type { MemoryDb } from "../../memory/libsql-db.js";
import type { Embedder } from "../../ollama/embeddings.js";
import type { MemoryType } from "../../memory/types.js";
import { vectorForSave } from "../../memory/late-vectors.js";
import { UNTRACKED_CYCLE_ID } from "../../memory/constants.js";

/** A later session obeys the words of the user, so an agent (or a page that it read) must not write or change such a row. */
export function refuseUserSaid(type: string): void {
  if (type === "user_said") throw new Error("the type user_said is only for the words of the user, and the hook saves them. Use another type");
}

export interface WriteStmInput {
  type: MemoryType;
  content: string;
  sources: string[];
}

export interface WriteStmDeps {
  db: MemoryDb;
  embedder: Embedder;
  /** Repo key (owner/repo) to stamp; defaults to db.repo. */
  repo?: string;
  cycleId?: string;
  /** Only the hook and the backfill set it: the text is what the user said. */
  fromUser?: boolean;
  input: WriteStmInput;
  now?: () => Date;
}

export async function writeStm(deps: WriteStmDeps): Promise<{
  id: string;
  weight: number;
  note?: string;
}> {
  if (!deps.fromUser) refuseUserSaid(deps.input.type);
  const now = (deps.now ?? (() => new Date()))().toISOString();
  const date = now.slice(0, 10);
  const id = `stm_${date}_${randomBytes(4).toString("hex")}`;
  const cycleId = deps.cycleId ?? UNTRACKED_CYCLE_ID;
  const repo = deps.repo ?? deps.db.repo;

  const vector = await vectorForSave(deps.db, deps.embedder, deps.input.content);

  await deps.db.batch([
    {
      sql: `INSERT INTO memory
              (id, repo, tier, type, content, sources, weight, created, last_reinforced,
               dream_citations, act_citations, revision_count, embedding)
            VALUES (?, ?, 'stm', ?, ?, ?, 1.0, ?, ?, 0, 0, 0, ${vector.sql})`,
      args: [
        id,
        repo,
        deps.input.type,
        deps.input.content,
        JSON.stringify(deps.input.sources),
        now,
        now,
        ...vector.args,
      ],
    },
    {
      sql: "INSERT INTO memory_fts(rowid, content) VALUES ((SELECT rowid FROM memory WHERE id = ?), ?)",
      args: [id, deps.input.content],
    },
    {
      sql: `INSERT INTO memory_ops_log (cycle_id, op, args, result_summary, timestamp)
            VALUES (?, 'write_stm', ?, ?, ?)`,
      args: [
        cycleId,
        JSON.stringify({ type: deps.input.type, content_len: deps.input.content.length }),
        JSON.stringify({ id }),
        now,
      ],
    },
  ]);

  return { id, weight: 1.0, ...(vector.note && { note: vector.note }) };
}
