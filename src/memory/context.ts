import { homedir } from "node:os";
import { join } from "node:path";
import { openMemoryDb, type MemoryDb, type OpenOpts } from "./libsql-db.js";
import { deriveIdentity, GIT_FAST_MS, readOrigin } from "./repo-identity.js";
import { assignKnownRows } from "./local-rows.js";
import { resolveConnection } from "./provision.js";
import { assertEmbeddingModel } from "./embedding-consistency.js";
import { loadCredentials } from "../auth/credentials.js";

export interface MemoryContext {
  db: MemoryDb;
  repo: string;
  namespace: string;
  isLocalOnly: boolean;
}

/**
 * Resolve the repo-scoped memory store for a workspace: derive owner/repo from
 * git origin, provision (create-if-absent) the owner namespace via the backant
 * backend, open the embedded replica, and enforce embedding-model consistency.
 * No github.com origin → a loud local-only fallback that never provisions a
 * remote: one local file, with a key for each repo or folder.
 *
 * Lives in its own module (no CLI entrypoint guard) so it can be imported by the
 * MCP server, the CLI, and the SessionStart hook without dragging an entrypoint
 * side-effect into their bundles.
 */
export async function buildMemoryContext(opts: {
  workspaceCwd: string;
  originUrl?: string | null;
  token?: string | null;
  kairosHome?: string;
  embeddingModel?: string;
  embeddingDim?: number;
  fetchImpl?: typeof fetch;
  /** Test/offline mode: open the local replica file only, skip remote sync. */
  forceLocal?: boolean;
  /** Lock wait and retries (see FAIL_FAST); the store defaults when absent. */
  busy?: Pick<OpenOpts, "busyTimeoutMs" | "busyRetries">;
}): Promise<MemoryContext> {
  // undefined → derive from the workspace; explicit null → treat as no origin.
  const timeout = opts.busy && GIT_FAST_MS; // a user waits
  const origin = opts.originUrl !== undefined ? opts.originUrl : readOrigin(opts.workspaceCwd, timeout);
  const identity = deriveIdentity(origin, opts.workspaceCwd, timeout);
  const kairosHome = opts.kairosHome ?? join(homedir(), ".claude/kairos");
  const token = opts.token ?? loadCredentials()?.access_token ?? null;

  // With forceLocal each store is local, so there is nothing to warn about.
  if (identity.isLocalOnly && !opts.forceLocal) {
    process.stderr.write(
      "[kairos] WARNING: no github.com origin for this workspace — memory is LOCAL-ONLY " +
        "(not cross-device, not provisioned). Add an 'origin' remote to enable shared memory.\n"
    );
  }

  const conn = identity.isLocalOnly || opts.forceLocal
    ? { localPath: join(kairosHome, "memory", `ns-${identity.namespace}.db`), namespace: identity.namespace, syncUrl: undefined, authToken: undefined }
    : await resolveConnection({ identity, kairosHome, token, fetchImpl: opts.fetchImpl });

  const db = await openMemoryDb({
    localPath: conn.localPath,
    repo: identity.repoKey,
    syncUrl: opts.forceLocal ? undefined : conn.syncUrl,
    authToken: opts.forceLocal ? undefined : conn.authToken,
    syncIntervalSeconds: conn.syncUrl ? 30 : undefined,
    ...opts.busy,
  });

  await assertEmbeddingModel(
    db,
    opts.embeddingModel ?? "qwen3-embedding:0.6b",
    opts.embeddingDim ?? 1024
  );

  // Not on the paths that a user waits for: it asks git about each source folder.
  if (identity.isLocalOnly && !opts.busy) {
    try {
      const left = await assignKnownRows(db);
      if (left > 0) process.stderr.write(`[backant-memory] ${left} older rows have no known repo. 'backant-memory adopt' lists them and gives them to a repo.\n`);
    } catch { /* the rows stay as they are; the next open tries again */ }
  }

  return { db, repo: identity.repoKey, namespace: conn.namespace, isLocalOnly: identity.isLocalOnly };
}
