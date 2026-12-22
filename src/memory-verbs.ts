import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolvePaths } from "./paths.js";
import { buildMemoryContext } from "./memory/context.js";
import { openMemoryDb, type MemoryDb } from "./memory/libsql-db.js";
import { forgottenKey } from "./memory/statements.js";
import { deriveIdentity, readOrigin, SHARED_LOCAL_KEY } from "./memory/repo-identity.js";
import { copyRows, giveRows, newId, oldId, oldLocalRows, type OldRow } from "./memory/local-rows.js";
import { Embedder } from "./ollama/embeddings.js";
import { OllamaClient } from "./ollama/client.js";
import { recall, type RecallHit } from "./tools/memory/recall.js";
import { reinforce } from "./tools/memory/reinforce.js";
import { writeStm } from "./tools/memory/write-stm.js";
import { writeLtm } from "./tools/memory/write-ltm.js";
import { writeEpisode } from "./tools/memory/write-episode.js";
import { UNTRACKED_CYCLE_ID } from "./memory/constants.js";
export { CLI_MEMORY_VERBS } from "./constants.js";
import {
  ACTION_TYPES,
  EPISODE_OUTCOMES,
  type ActionType,
  type EpisodeExpected,
  type EpisodeOutcome,
} from "./memory/episodic-types.js";
import type { MemoryType, MemoryTier } from "./memory/types.js";


export interface CliStore {
  db: MemoryDb;
  repo: string;
  embedder: Embedder;
}

/**
 * Three of the four verbs embed before they can touch the store, and the bare
 * failure from `fetch` is the words "fetch failed", from a shell that cannot
 * tell a stopped ollama from a missing model from a typo in the URL. Name both,
 * and change nothing else.
 */
function embedderThatSaysWhereItFailed(inner: Embedder, url: string, model: string): Embedder {
  const say = (err: unknown) =>
    new Error(`embedding model unreachable: ${model} at ${url} (${(err as Error).message}); 'backant-memory doctor' shows what is missing`);
  return {
    async embed(text: string) {
      try { return await inner.embed(text); } catch (err) { throw say(err); }
    },
    async embedBatch(texts: string[]) {
      try { return await inner.embedBatch(texts); } catch (err) { throw say(err); }
    },
  } as unknown as Embedder;
}

/**
 * Open the same store `serve` opens for stdio: repo-scoped by the git origin of
 * the cwd, local replica only. BACKANT_MEMORY_DB pins a fixed file, matching the
 * escape hatch `serve` already honours, so a test can point both surfaces at one
 * store and see one verb's write through the other's recall.
 */
export async function openCliStore(cwd: string = process.cwd()): Promise<CliStore> {
  const paths = resolvePaths();
  const embedder = embedderThatSaysWhereItFailed(
    new Embedder({
      client: new OllamaClient({ baseUrl: paths.ollamaUrl }),
      model: paths.embeddingModel,
    }),
    paths.ollamaUrl,
    paths.embeddingModel
  );
  const override = process.env.BACKANT_MEMORY_DB;
  if (override) {
    const repo = deriveIdentity(readOrigin(cwd), cwd).repoKey;
    const db = await openMemoryDb({ localPath: override, repo });
    return { db, repo, embedder };
  }
  // Same home as `serve` and the hooks. Without kairosHome the verbs write
  // ~/.claude/kairos while BACKANT_MEMORY_HOME points the hooks at an empty
  // store, so a CLI write is invisible to recall.
  const ctx = await buildMemoryContext({
    workspaceCwd: cwd,
    embeddingModel: paths.embeddingModel,
    forceLocal: true,
    kairosHome: paths.home,
  });
  return { db: ctx.db, repo: ctx.repo, embedder };
}

/** A coarse age, because a months-old note must not read like yesterday's. */
export function humanAge(iso: string | undefined, nowMs: number = Date.now()): string {
  if (!iso) return "unknown";
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return "unknown";
  const secs = Math.max(0, Math.round((nowMs - then) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d`;
  const months = Math.round(days / 30);
  if (months < 12) return `${months}mo`;
  return `${Math.round(months / 12)}y`;
}

/** One JSON object per line, carrying exactly the five fields the skill documents. */
export function recallLines(hits: Pick<RecallHit, "id" | "tier" | "type" | "content" | "created" | "last_reinforced">[], nowMs: number = Date.now()): string[] {
  return hits.map((h) =>
    JSON.stringify({
      id: h.id,
      tier: h.tier,
      type: h.type,
      age: humanAge(h.created ?? h.last_reinforced, nowMs),
      content: h.content,
    })
  );
}

function nonEmpty(value: string, flag: string): string {
  const v = (value ?? "").trim();
  if (!v) throw new Error(`${flag} must not be empty`);
  return v;
}

function oneOf<T extends string>(value: string, allowed: readonly T[], flag: string): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`${flag} must be one of ${allowed.join("|")} (got ${JSON.stringify(value)})`);
  }
  return value as T;
}

export async function runRecall(
  store: CliStore,
  opts: { cue: string; k?: number; tier?: string; crossRepo?: boolean }
): Promise<string[]> {
  const hits = await recall({
    db: store.db,
    embedder: store.embedder,
    repo: store.repo,
    caller: "cli",
    input: {
      cue: opts.cue,
      k: opts.k ?? 10,
      tier: oneOf(opts.tier ?? "any", ["any", "stm", "ltm"] as const, "--tier"),
      cross_repo: opts.crossRepo ?? false,
    },
  });
  return recallLines(hits);
}

/** What the hooks and the backfill saved of the words of the user in this repo, newest first. */
export async function runSaid(store: CliStore, k: number): Promise<string[]> {
  return recallLines(await store.db.all<Parameters<typeof recallLines>[0][number]>(
    "SELECT id, tier, type, content, created, last_reinforced FROM memory WHERE repo = ? AND type = 'user_said' AND valid_to IS NULL ORDER BY created DESC, rowid DESC LIMIT ?",
    [store.repo, k]
  ));
}

export async function runReinforce(
  store: CliStore,
  opts: { id: string; reason?: string; factor?: number }
): Promise<{ id: string; new_weight: number }> {
  // Same defaults the MCP handler uses, so the two surfaces move a row the same
  // way. `reason` is a CATEGORY, not a note: only act-cite and dream-cite raise
  // verdict_boost, and weight is capped at 1.0, so reinforcing a fresh write
  // moves the citation counters rather than the number.
  return reinforce({
    db: store.db,
    id: opts.id,
    factor: opts.factor ?? 1.2,
    reason: opts.reason ?? "act-cite",
  });
}

export async function runWrite(
  store: CliStore,
  opts: { tier: string; type: string; content: string; source: string; reason?: string }
): Promise<{ id: string; weight: number }> {
  const tier = oneOf(opts.tier, ["stm", "ltm"] as const satisfies readonly MemoryTier[], "--tier");
  // `type` is deliberately NOT a closed set here: the MCP memory_write schema
  // leaves it a free string (its description ends in "..."), and live rows carry
  // types outside the MemoryType union, `gotcha` among them. A CLI stricter than
  // the tool it mirrors would refuse writes the same store already holds.
  const type = nonEmpty(opts.type, "--type") as MemoryType;
  const sources = [opts.source];
  if (tier === "ltm") {
    const reason = (opts.reason ?? "").trim();
    if (!reason) {
      throw new Error("ltm writes require a reason (why this is durable, verified knowledge)");
    }
    return writeLtm({
      db: store.db,
      embedder: store.embedder,
      repo: store.repo,
      input: { type, content: opts.content, sources, reason },
    });
  }
  const written = await writeStm({
    db: store.db,
    embedder: store.embedder,
    repo: store.repo,
    input: { type, content: opts.content, sources },
  });
  return { id: written.id, weight: written.weight };
}

export async function runEpisode(
  store: CliStore,
  opts: {
    situation: string;
    action: string;
    expected: string;
    outcome: string;
    evidence?: string;
    actionType?: string;
    epicId?: string;
    source?: string;
  }
): Promise<{ id: string; weight: number }> {
  const expected = oneOf(opts.expected, ["success", "failure"] as const, "--expected") as EpisodeExpected;
  const outcome = oneOf(opts.outcome, EPISODE_OUTCOMES, "--outcome") as EpisodeOutcome;
  const actionType = oneOf(opts.actionType ?? "other", ACTION_TYPES, "--action-type") as ActionType;
  const written = await writeEpisode({
    db: store.db,
    embedder: store.embedder,
    repo: store.repo,
    ...(opts.source ? { source: opts.source } : {}),
    input: {
      situation: opts.situation,
      action_type: actionType,
      action_taken: opts.action,
      expected,
      outcome,
      evidence: opts.evidence ?? "",
      epic_id: opts.epicId ?? "adhoc",
      cycle_id: UNTRACKED_CYCLE_ID,
    },
  });
  return { id: written.id, weight: written.weight };
}

const fileOf = async (db: MemoryDb) => (await db.get<{ file: string }>("PRAGMA database_list"))?.file;

/**
 * Rows that 0.4.1 wrote for a repo without a github.com origin and that name no
 * repo. Without ids and `all`: list them. With them: they belong to this repo now.
 */
export async function runAdopt(store: CliStore, opts: { ids?: string[]; all?: boolean }, dbDir = resolvePaths().dbDir): Promise<{ rows: OldRow[]; adopted: number | null }> {
  const file = join(dbDir, `ns-${SHARED_LOCAL_KEY}.db`);
  if (!existsSync(file)) return { rows: [], adopted: opts.all || opts.ids?.length ? 0 : null };
  const old = await openMemoryDb({ localPath: file, repo: SHARED_LOCAL_KEY });
  try {
    const rows = await oldLocalRows(old);
    if (!opts.all && !opts.ids?.length) return { rows, adopted: null };
    const unknown = (opts.ids ?? []).filter((id) => !rows.some((r) => r.id === id));
    if (unknown.length) throw new Error(`no older row without a repo has the id ${unknown.join(", ")}`);
    const chosen = opts.all ? rows : rows.filter((r) => opts.ids!.includes(r.id));
    if ((await fileOf(store.db)) === (await fileOf(old))) await giveRows(old, chosen.map((r) => r.id), store.repo);
    else await copyRows(store.db, chosen, store.repo);
    return { rows: chosen, adopted: chosen.length };
  } finally { await old.close(); }
}

/** Free text outside `memory`. An edge keeps its row and loses the reason; the others lose the row. */
const FREE_TEXT: { table: string; columns: string[]; perRepo?: boolean; key?: string }[] = [
  { table: "ltm_history", columns: ["old_content", "new_content", "reason"] },
  { table: "memory_edges", columns: ["reason"], perRepo: true },
  { table: "dream_bucket", columns: ["hypothesis", "sources", "score_breakdown", "verdict_reason"], perRepo: true },
  { table: "dream_rejected", columns: ["hypothesis", "sources", "reason"] },
  { table: "recall_trace", columns: ["cue", "filters", "results", "misses"] },
  { table: "memory_ops_log", columns: ["args", "result_summary"] },
  { table: "recall_cache", columns: ["result"], key: "cue_hash" },
];

/**
 * Empty the WAL file: it holds the old pages. The PRAGMA does not throw when
 * another process blocks it, it reports busy = 1.
 */
async function emptyWal(db: MemoryDb): Promise<boolean> {
  for (const delay of [100, 300, 900, 0]) {
    const r = await db.get<{ busy: number }>("PRAGMA wal_checkpoint(TRUNCATE)");
    if (Number(r?.busy) === 0) return true;
    await new Promise((done) => setTimeout(done, delay));
  }
  return false;
}

/**
 * Delete rows for good: the row with its vector, the FTS row, the revision
 * history and the edges. With `match`, also the text in the other tables.
 * `match` without `yes` deletes nothing and only names and counts the rows.
 */
export async function runForget(store: CliStore, opts: ForgetOptions): Promise<Forgotten> {
  const done = await purge(store, opts);
  if (opts.id && done.ids.length === 0) throw new Error(`no memory with id ${opts.id}`);
  return done;
}

interface ForgetOptions { id?: string; match?: string; yes?: boolean }
interface Forgotten { ids: string[]; other_rows: Record<string, number>; deleted: boolean }

async function purge(store: CliStore, opts: ForgetOptions): Promise<Forgotten> {
  if (Boolean(opts.id) === Boolean(opts.match)) throw new Error("forget needs an <id> or --match <text>, not both");
  const { db } = store;
  // Find with all(), delete by id: run() and batch() redact what they bind, so a
  // secret given as --match would not be found there.
  // repo = '' is the column default: rows from writers that did not name the repo.
  // SHARED_LOCAL_KEY: rows of 0.4.1 with no known repo.
  const find = (table: string, columns: string[], perRepo = false, key = "id") =>
    db.all<{ id: string | number }>(
      `SELECT ${key} AS id FROM ${table} WHERE (${columns.map((c) => `instr(${c}, @text) OR instr(${c}, @json)`).join(" OR ")})${perRepo ? " AND (repo IN (@repo, '', @old))" : ""}`,
      { text: opts.match!, json: JSON.stringify(opts.match).slice(1, -1), ...(perRepo ? { repo: store.repo, old: SHARED_LOCAL_KEY } : {}) }
    );
  const rows = opts.id
    ? await db.all<{ id: string }>("SELECT id FROM memory WHERE id = ?", [opts.id])
    : await find("memory", ["content", "sources"], true);
  const ids = rows.map((r) => String(r.id));

  const other_rows: Record<string, number> = {};
  const clean: { sql: string; args: (string | number)[] }[] = [];
  for (const { table, columns, perRepo, key = "id" } of opts.match ? FREE_TEXT : []) {
    const found = await find(table, columns, perRepo, key);
    if (found.length) other_rows[table] = found.length;
    const sql = table === "memory_edges" ? "UPDATE memory_edges SET reason = NULL WHERE id = ?" : `DELETE FROM ${table} WHERE ${key} = ?`;
    clean.push(...found.map((r) => ({ sql, args: [r.id] })));
  }
  if (opts.match && !opts.yes) return { ids, other_rows, deleted: false };

  const said = ids.length ? await db.all<{ repo: string; content: string }>(`SELECT repo, content FROM memory WHERE type = 'user_said' AND id IN (${ids.map(() => "?").join(",")})`, ids) : [];

  // Also when no row was found: the cache and the FTS segments can hold copies of
  // a row that went before, and this is what a second run is for.
  // Without secure_delete the text stays in free pages of the file. It belongs
  // to the connection and a retry opens a new one, so it is part of the batch.
  // The second statement breaks NOT NULL, and with it the batch, when it is off.
  // Not VACUUM: it can renumber the rowids that connect memory_fts to memory.
  await db.batch([
    { sql: "PRAGMA secure_delete=ON" },
    { sql: "INSERT INTO memory_meta (key, value) SELECT 'secure_delete', NULL FROM pragma_secure_delete WHERE secure_delete <> 1" },
    ...ids.flatMap((id) => [
      { sql: "DELETE FROM memory_fts WHERE rowid = (SELECT rowid FROM memory WHERE id = ?)", args: [id] },
      { sql: "DELETE FROM memory WHERE id = ?", args: [id] },
      { sql: "DELETE FROM ltm_history WHERE ltm_id = ?", args: [id] },
      { sql: "DELETE FROM memory_edges WHERE from_id = ? OR to_id = ?", args: [id, id] },
    ]),
    ...clean,
    ...said.map((r) => ({ sql: "INSERT OR REPLACE INTO memory_meta (key, value) VALUES (?, '1')", args: [forgottenKey(r.repo, r.content)] })),
    { sql: "DELETE FROM recall_cache" }, // holds copies of the content
    { sql: "INSERT INTO memory_fts(memory_fts) VALUES ('optimize')" }, // drops the terms of deleted rows
  ]).catch((err: Error) => {
    throw /memory_meta\.value/.test(err.message) ? new Error("secure_delete could not be set; nothing was deleted") : err;
  });
  if (!(await emptyWal(db))) {
    throw new Error(
      `deleted: ${ids.join(", ") || "no memory row"}. But another process uses the store, so the old text can stay in its -wal file. Run the same command again.`
    );
  }
  return { ids, other_rows, deleted: true };
}

/** The same for the shared file of 0.4.1: an adopted row has its original there, and a secret can be in an old row. */
export async function runForgetAll(store: CliStore, opts: ForgetOptions, dbDir = resolvePaths().dbDir): Promise<Forgotten & { old_store?: Omit<Forgotten, "deleted"> }> {
  const file = join(dbDir, `ns-${SHARED_LOCAL_KEY}.db`);
  if (!existsSync(file)) return runForget(store, opts);
  const db = await openMemoryDb({ localPath: file, repo: SHARED_LOCAL_KEY });
  try {
    if ((await fileOf(store.db)) === (await fileOf(db))) return await runForget(store, opts);
    const old = { ...store, db, repo: SHARED_LOCAL_KEY };
    // Both files, also when only one has the row or the first one fails: a cache or a search index can hold its text.
    const done = await Promise.allSettled([purge(store, opts), purge(old, opts)]);
    const errors = done.flatMap((r) => (r.status === "rejected" ? [(r.reason as Error).message] : []));
    const [here, there] = done.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    // The copy of a plan has a different id. It can also be the plan of another repo with the same epic: name it, do not delete it.
    for (const [s, id] of opts.id ? ([[store, newId(opts.id, store.repo)], [old, oldId(opts.id, store.repo)]] as const) : []) {
      if (id !== opts.id && (await s.db.get("SELECT 1 AS x FROM memory WHERE id = ?", [id]))) {
        errors.push(`deleted: ${opts.id}. But a plan with the same epic is stored as ${id}. If it is a copy, run forget with that id too.`);
      }
    }
    if (errors.length) throw new Error([...new Set(errors)].join("\n"));
    if (opts.id && !here!.ids.length && !there!.ids.length) throw new Error(`no memory with id ${opts.id}`);
    return { ...here!, old_store: { ids: there!.ids, other_rows: there!.other_rows } };
  } finally { await db.close(); }
}
