import { existsSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type { InArgs, MemoryDb } from "./libsql-db.js";
import { deriveIdentity, gitCommonDir, readOrigin, sanitizeNamespace, SHARED_LOCAL_KEY } from "./repo-identity.js";

/**
 * Up to 0.4.1 all repos without a github.com origin wrote their rows with one
 * key, `__local__`, thus a repo saw the rows of the others. Each repo has its own
 * key now. The old rows stay in the file: a row goes to its repo when a source
 * names it, or when the user says so (`backant-memory adopt`). No row is deleted.
 */
const DONE = "local_rows_assigned";
/** taskStateId() of the old key: the id of a task_state row holds the repo. */
const OLD_TASK_ID = `ts_${SHARED_LOCAL_KEY}_`;
const taskId = (repo: string) => `ts_${sanitizeNamespace(repo)}_`;
export const newId = (id: string, repo: string) => (id.startsWith(OLD_TASK_ID) ? taskId(repo) + id.slice(OLD_TASK_ID.length) : id);
export const oldId = (id: string, repo: string) => (id.startsWith(taskId(repo)) ? OLD_TASK_ID + id.slice(taskId(repo).length) : id);

export interface OldRow { id: string; type: string; tier: string; content: string; sources: string; created: string; last_reinforced: string }
export const oldLocalRows = (db: MemoryDb) => db.all<OldRow>("SELECT * FROM memory WHERE repo = ? ORDER BY created", [SHARED_LOCAL_KEY]);

/** Give old rows of this store to a repo. */
export async function giveRows(db: MemoryDb, ids: string[], repo: string): Promise<void> {
  const stmts: { sql: string; args: InArgs }[] = ids.flatMap((id) => [
    { sql: "UPDATE memory_edges SET repo = ? WHERE from_id = ? AND repo = ?", args: [repo, id, SHARED_LOCAL_KEY] },
    { sql: "UPDATE memory SET repo = ? WHERE id = ? AND repo = ?", args: [repo, id, SHARED_LOCAL_KEY] },
    // OR IGNORE: if the repo has a plan with this epic already, the row keeps its old id.
    ...(newId(id, repo) === id ? [] : [{ sql: "UPDATE OR IGNORE memory SET id = ? WHERE id = ?", args: [newId(id, repo), id] }]),
  ]);
  if (stmts.length) await db.batch(stmts);
}

/** Copy old rows to the store of a repo that has a github.com origin now. The originals stay. */
export async function copyRows(to: MemoryDb, rows: OldRow[], repo: string): Promise<void> {
  const stmts = rows.flatMap((r) => {
    const row: Record<string, unknown> = { ...r, repo, id: newId(r.id, repo) };
    const cols = Object.keys(row);
    return [
      { sql: `INSERT OR IGNORE INTO memory (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, args: Object.values(row) as InArgs },
      { sql: "INSERT INTO memory_fts(rowid, content) SELECT rowid, content FROM memory WHERE id = ? AND rowid NOT IN (SELECT rowid FROM memory_fts)", args: [row.id as string] },
    ];
  });
  if (stmts.length) await to.batch(stmts);
}

/** The local repo that an absolute path is in, or null: no repo, a github.com repo, or a folder that is gone. */
function repoOfPath(path: string): string | null {
  const dir = dirname(path);
  if (!existsSync(dir) || !gitCommonDir(dir)) return null;
  const id = deriveIdentity(readOrigin(dir), dir);
  return id.isLocalOnly ? id.repoKey : null;
}

/** One time for each store: give each old row to the repo that its sources name. Returns the number of rows with no known repo. */
export async function assignKnownRows(db: MemoryDb): Promise<number> {
  const rows = await oldLocalRows(db);
  if (rows.length === 0 || (await db.get("SELECT value FROM memory_meta WHERE key = ?", [DONE]))) return rows.length;
  const repoOf = new Map<string, string | null>();
  const owned = new Map<string, string[]>();
  for (const { id, sources } of rows) {
    const repos = new Set<string>();
    for (const s of JSON.parse(sources) as unknown[]) {
      if (typeof s !== "string" || !isAbsolute(s)) continue;
      const path = s.replace(/:\d+(?:-\d+)?$/, "");
      const dir = dirname(path);
      if (!repoOf.has(dir)) repoOf.set(dir, repoOfPath(path));
      const repo = repoOf.get(dir);
      if (repo) repos.add(repo);
    }
    // Sources in two repos: not known.
    if (repos.size === 1) for (const repo of repos) owned.set(repo, [...(owned.get(repo) ?? []), id]);
  }
  for (const [repo, ids] of owned) await giveRows(db, ids, repo);
  await db.run("INSERT OR IGNORE INTO memory_meta (key, value) VALUES (?, '1')", [DONE]);
  return rows.length - [...owned.values()].flat().length;
}
