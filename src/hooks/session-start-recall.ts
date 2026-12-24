import { isHeadless, isHookEntry } from "./is-entry.js";
import { clip } from "./clip.js";
import { daemonGet } from "./daemon-get.js";
import { readFileSync } from "node:fs";
import { resolvePaths } from "../paths.js";
import { buildMemoryContext } from "../memory/context.js";
import { recall, type RecallHit } from "../tools/memory/recall.js";
import { taskStateRead } from "../tools/memory/task-state-read.js";
import { Embedder } from "../ollama/embeddings.js";
import { FAIL_FAST, type MemoryDb } from "../memory/libsql-db.js";
import { readLatestHandoffBrief, buildHandoffSection } from "../memory/handoff-brief.js";
import { readLatestSessionSummary, buildLastSessionSection, readStdin, takeRefill, type Refill } from "./session-summary.js";
import { warmUp } from "./prefetch.js";
import { forgetInjected } from "./prompt-recall.js";
import { deriveDecisionCues, type TaskStateForCues } from "./decision-cues.js";
import { embedClient } from "../ollama/openai.js";

/**
 * SessionStart hook for interactive Claude Code: derive the repo, open the
 * repo-scoped memory replica, recall the durable project knowledge, and print a
 * compact digest to stdout so the harness injects it into the session — the
 * no-relearn bridge for non-daemon sessions.
 *
 * The digest itself is built by {@link buildDigestForCwd}, shared with the
 * daemon's `/digest` route: an always-on daemon answers over HTTP (the warm
 * path); when it is down the hook opens the local replica directly (the cold
 * path). Either way the process ALWAYS exits 0 within a hard deadline so session
 * start is never blocked (spec §8.4).
 *
 * Register in ~/.claude/settings.json:
 *   "hooks": { "SessionStart": [{ "hooks": [
 *     { "type": "command", "command": "node <dist>/hooks/session-start-recall.js" }
 *   ] }] }
 */

const STARTUP_CUES = [
  "codebase architecture",
  "operating philosophy",
  "open priorities",
  "deployment health check command",
  "known pitfalls and failure signatures",
];

/**
 * Cues for the semantic digest. With an active epic in task_state we derive
 * live cues (title, active plan step, touched files) and still append the fixed
 * cues for breadth; with no active epic we use the fixed cues alone.
 *
 * (Per the Task C0 trace-evidence gate: PROCEED-additive. If the gate chose
 * PROCEED-replace, return `dynamic` alone when it is non-empty.)
 */
export function chooseCues(taskState: TaskStateForCues | null): string[] {
  if (!taskState) return [...STARTUP_CUES];
  const dynamic = deriveDecisionCues({ taskState, boardCandidates: [] });
  const merged = [...dynamic];
  for (const c of STARTUP_CUES) if (!merged.includes(c)) merged.push(c);
  return merged;
}

/** Row types that get their own digest section (or are never embedded) and so
 *  must not also compete for the cue-recall lines. */
const DIGEST_EXCLUDED_TYPES = new Set(["session_summary", "handoff_brief", "task_state", "user_said"]);

const DIGEST_MAX_ROWS = 6;
const DIGEST_MAX_CHARS = 300;

export function buildRecallDigest(repo: string, hits: RecallHit[]): string {
  // The digest calls its rows durable knowledge. A captured answer is not verified: per-prompt recall shows it, with a label.
  hits = hits.filter((h) => !DIGEST_EXCLUDED_TYPES.has(h.type) && !h.sources?.includes("capture:stop"));
  if (hits.length === 0) return "";
  // Kept small on purpose: the digest is re-read on every turn of the session,
  // and per-prompt recall brings the rows a task needs (eval 2026-12-11: the
  // 12 full rows cost ~4K tokens per task and added no correct answers).
  const lines = dedupeById(hits)
    .slice(0, DIGEST_MAX_ROWS)
    .map((h) => `- (${h.type}) ${clip(h.content.replace(/\s+/g, " "), DIGEST_MAX_CHARS)}`);
  return `## Project memory — ${repo}\n\nRecalled durable knowledge for this repo (do not relearn):\n${lines.join("\n")}`;
}

export function dedupeById(hits: RecallHit[]): RecallHit[] {
  const seen = new Set<string>();
  const out: RecallHit[] = [];
  for (const h of hits) {
    if (seen.has(h.id)) continue;
    seen.add(h.id);
    out.push(h);
  }
  return out.sort((a, b) => b.score - a.score);
}

/**
 * Read the first active epic's plan state as cue inputs. Ported from the kairos
 * hook body: task_state_read with no epic_id lists every active epic; take the
 * first (null when none). The tool being unavailable falls back to fixed cues.
 */
async function readActiveTaskState(db: MemoryDb): Promise<TaskStateForCues | null> {
  try {
    const { active } = await taskStateRead({ db, input: {} });
    const epic = active[0];
    // plan and touched are optional in the task_state schema: default them here,
    // the one reader every digest goes through.
    if (epic) return { title: epic.title ?? "", plan: epic.plan ?? [], touched: epic.touched ?? [] };
  } catch {
    /* Layer 1 task_state tool unavailable — fall back to fixed cues */
  }
  return null;
}

/**
 * Build the repo-scoped recall digest for a workspace. Shared by the daemon
 * `/digest` route and the hook's cold path. Structural `{ db, embedder }` so the
 * hooks bundle never has to import the MCP server (server.ts reads
 * ../package.json relative to its own bundle, which breaks under dist/hooks/).
 * Each cue's recall is best-effort: a cue that errors (e.g. embedder
 * unavailable) is skipped so an empty/offline store yields "" rather than throwing.
 *
 * A handoff brief written by the daemon is prepended as the first section; a
 * store with no `handoff_brief` rows (any standalone install) adds nothing.
 *
 * `briefOnly` gives the handoff brief alone.
 */
/**
 * Headless sessions (`claude -p`, the SDK: agents) get the handoff brief only.
 * Per-prompt recall brings what a task needs, and the digest is re-read on every
 * turn (eval 2026-12-11: without it single tasks used 61% fewer tokens than no
 * memory on memory-relevant tasks, against 57% with it, and control tasks no
 * longer cost more). The brief stays: only an agent daemon writes one, for a
 * headless agent that continues an epic after a reset, and it holds what not to
 * try again. A store without a daemon has no brief, so it costs nothing there.
 */
export function wantsDigest(env: NodeJS.ProcessEnv = process.env): boolean {
  return !isHeadless(env);
}

export async function buildDigestForCwd(
  cwd: string,
  server: { db: MemoryDb; embedder: Embedder },
  briefOnly = false,
  o: { lastSession?: boolean } = {},
): Promise<string> {
  let handoffSection = "";
  try {
    handoffSection = buildHandoffSection(await readLatestHandoffBrief(server.db));
  } catch {
    /* no handoff yet — inject only the recall digest */
  }
  if (briefOnly) return handoffSection;
  const taskState = await readActiveTaskState(server.db);
  const cues = chooseCues(taskState);
  const hits: RecallHit[] = [];
  for (const cue of cues) {
    try {
      hits.push(
        ...(await recall({
          db: server.db,
          embedder: server.embedder,
          caller: "session-start",
          input: { cue, k: 4, not_types: [...DIGEST_EXCLUDED_TYPES] },
        })),
      );
    } catch {
      /* skip a cue that errors (e.g. embedder unavailable) */
    }
  }
  // The deterministic per-session summary written by the PreCompact/SessionEnd
  // hook: the "what was I doing" bridge for repos with no kairos epic.
  let lastSessionSection = "";
  if (o.lastSession !== false) try {
    lastSessionSection = buildLastSessionSection(await readLatestSessionSummary(server.db));
  } catch {
    /* none yet */
  }
  const digest = buildRecallDigest(server.db.repo || cwd, hits);
  return [handoffSection, lastSessionSection, digest].filter(Boolean).join("\n\n");
}

if (isHookEntry("session-start-recall")) {
  void (async () => {
    // Hard deadline: whatever happens, never keep session start waiting > 5s.
    let refill: Refill = { facts: "", warning: "" };
    const finish = (digest = ""): never => {
      const context = [refill.facts, digest].filter(Boolean).join("\n\n");
      // Claude Code shows systemMessage to the user and does not send it to the model.
      if (refill.warning) process.stdout.write(JSON.stringify({ systemMessage: refill.warning, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } }));
      else if (context) process.stdout.write(context);
      process.exit(0);
    };
    const deadline = setTimeout(() => finish(), 5000);
    deadline.unref();
    // A compaction removes what the recall gave before: let it show again.
    try {
      // A caller that never closes stdin must not hold the digest back.
      const raw = process.stdin.isTTY ? "" : await Promise.race([readStdin(), new Promise<string>((r) => setTimeout(() => r(""), 300))]);
      const input = JSON.parse(raw || "{}") as { source?: string; session_id?: string };
      if (input.source === "compact" && input.session_id) {
        const { dbDir } = resolvePaths();
        forgetInjected(dbDir, input.session_id);
        // Also for headless sessions: the facts of this session that PreCompact kept.
        refill = takeRefill(dbDir, input.session_id);
      }
    } catch { /* no hook input */ }
    const cwd = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
    warmUp(cwd);
    const briefOnly = !wantsDigest();

    // Warm path: the always-on daemon answers /digest. That route now requires
    // the bearer token (it exposes memory content), so read the token file and
    // send it. Any failure — unreadable token, daemon down, non-OK — falls
    // through to the cold path. 800ms budget.
    try {
      const paths = resolvePaths();
      const token = readFileSync(paths.tokenPath, "utf8").trim();
      const { digest } = await daemonGet<{ digest?: string }>(paths.port, `/digest?cwd=${encodeURIComponent(cwd)}${briefOnly ? "&brief=1" : ""}`, token, 800);
      finish(digest);
    } catch {
      /* token unreadable, daemon down or not OK (e.g. 401/500) -> cold path */
    }

    // Cold path: open the local replica directly and build the digest here.
    try {
      const paths = resolvePaths();
      const ctx = await buildMemoryContext({
        workspaceCwd: cwd,
        embeddingModel: paths.embeddingModel,
        forceLocal: true,
        kairosHome: paths.home,
        busy: FAIL_FAST,
      });
      const client = embedClient(paths, 1_000);
      const embedder = new Embedder({ client, model: paths.embeddingModel });
      const digest = await buildDigestForCwd(cwd, { db: ctx.db, embedder }, briefOnly);
      finish(digest);
    } catch {
      /* never block session start */
    }
    finish();
  })();
}
