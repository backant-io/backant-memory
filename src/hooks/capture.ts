import { isHookEntry } from "./is-entry.js";
import { spawn } from "node:child_process";
import { resolvePaths } from "../paths.js";
import { buildMemoryContext } from "../memory/context.js";
import { writeStm } from "../tools/memory/write-stm.js";
import { CAPTURE_ROW_CAP, captureIdsToArchive } from "../memory/decay.js";
import type { MemoryDb } from "../memory/libsql-db.js";
import { Embedder } from "../ollama/embeddings.js";
import { OllamaClient } from "../ollama/client.js";
import { readStashedPrompt } from "./prompt-recall.js";
import { appendFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join, normalize, relative } from "node:path";

export const SAFE_PATH = /^[\w./-]+$/;

/**
 * Stop hook: learn from doing. When a turn ends with an answer that names repo
 * files, store "question + answer + cited files" as an observation, so a later
 * session on the same code finds it through per-prompt recall. Code decides,
 * not the model: no extra model turns, no tool calls, no instruction to save.
 * The hook hands off to a detached worker so the session is never held up.
 */

const MAX_PROMPT_CHARS = 300;
const MAX_ANSWER_CHARS = 1500;
const MIN_ANSWER_CHARS = 200;
const MAX_SOURCES = 8;
const FILE_RE = /(?:^|[\s`'"(\[])((?:[\w.-]+\/)*[\w.-]+\.(?:ts|tsx|js|mjs|cjs|jsx|rs|swift|py|go|rb|java|kt|md|json|toml|ya?ml|sh|sql|html|css))(?::(\d+)(?:-\d+)?)?/g;

/**
 * Question and answer can quote untrusted text. Neutralize the characters that
 * markup and the recall line format use, and keep each part on one line, so a
 * stored row cannot imitate tags or another recall entry.
 */
export function neutralize(s: string): string {
  return s.replace(/</g, "‹").replace(/>/g, "›").replace(/\[/g, "⟦").replace(/\]/g, "⟧").replace(/\s+/g, " ").trim();
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);

/** File paths an answer cites, in order, deduplicated by path. */
export function citedFiles(answer: string): string[] {
  const out: string[] = [];
  for (const m of answer.matchAll(FILE_RE)) {
    const f = m[1]!;
    if (!f.includes("/") && !m[2]) continue; // a bare name like "README.md" without a line is too vague
    if (!out.includes(f)) out.push(f);
    if (out.length >= MAX_SOURCES) break;
  }
  return out;
}

// ---- files the task read (PostToolUse on Read/Grep/Glob) ------------------------
// The answer cites only some files; the files read are the map a later task in
// the same area needs. Recorded per session, merged into the Stop capture.

const readsPath = (dir: string, sessionId: string) => join(dir, ".prompt-recall", sessionId.replace(/[^A-Za-z0-9_-]/g, "_") + ".reads");

/** Repo-relative path a Read/Grep/Glob call touched, or null. */
export function touchedPath(cwd: string, tool: string, input: Record<string, unknown>): string | null {
  // Only files read: a Grep/Glob path is a folder or pattern, not a place to go back to.
  if (tool !== "Read") return null;
  const raw = input.file_path as string | undefined;
  if (!raw || typeof raw !== "string") return null;
  const rel = normalize(isAbsolute(raw) ? relative(cwd, raw) : raw);
  // A file name is untrusted text that recall shows later: plain path characters only.
  return rel && !rel.startsWith("..") && !isAbsolute(rel) && SAFE_PATH.test(rel) ? rel : null;
}

export function recordRead(dir: string, sessionId: string, path: string): void {
  try { mkdirSync(join(dir, ".prompt-recall"), { recursive: true }); appendFileSync(readsPath(dir, sessionId), path + "\n"); } catch { /* best-effort */ }
}

export function takeReads(dir: string, sessionId: string): string[] {
  try {
    const p = readsPath(dir, sessionId);
    const out = [...new Set(readFileSync(p, "utf8").split("\n").filter(Boolean))];
    rmSync(p, { force: true });
    return out;
  } catch { return []; }
}

/**
 * Archive older auto-captures so one repo keeps at most `cap` of them.
 * The periodic decay sweep never runs on the learn-from-doing path, so without
 * this the store grows by one row every finished task.
 */
export async function enforceCaptureCap(
  db: MemoryDb,
  repo: string,
  keepId: string,
  cap = CAPTURE_ROW_CAP,
): Promise<string[]> {
  const rows = await db.all<{ id: string; created: string }>(
    `SELECT id, created FROM memory
      WHERE repo = ? AND type = 'observation' AND sources LIKE '%"capture:stop"%'`,
    [repo],
  );
  const drop = captureIdsToArchive(rows, cap, keepId);
  if (drop.length === 0) return [];
  await db.batch(drop.flatMap((id) => [
    { sql: "DELETE FROM memory_fts WHERE rowid = (SELECT rowid FROM memory WHERE id = ?)", args: [id] },
    { sql: "DELETE FROM memory WHERE id = ?", args: [id] },
  ]));
  return drop;
}

/** The memory row for one finished task, or null when the answer holds no repo knowledge. */
export function buildCapture(prompt: string | null, answer: string, reads: string[] = []): { content: string; sources: string[] } | null {
  const a = neutralize(answer);
  if (a.length < MIN_ANSWER_CHARS) return null;
  const cited = citedFiles(answer);
  if (cited.length === 0 && reads.length === 0) return null;
  // Cited files first (they hold the answer), then the other files the task read.
  const all = [...new Set([...cited, ...reads])];
  // "calendar.ts" adds nothing next to "src/calendar.ts".
  const files = all.filter((f) => f.includes("/") || !all.some((g) => g !== f && g.endsWith("/" + f))).slice(0, MAX_SOURCES);
  const q = prompt ? `Q: ${clip(neutralize(prompt), MAX_PROMPT_CHARS)}\n` : "";
  return { content: `${q}A: ${clip(a, MAX_ANSWER_CHARS)}`, sources: [...files, "capture:stop"] };
}

interface StopInput { session_id?: string; cwd?: string; last_assistant_message?: string; stop_hook_active?: boolean; hook_event_name?: string; tool_name?: string; tool_input?: Record<string, unknown> }

async function work(input: StopInput): Promise<void> {
  if (input.stop_hook_active || !input.last_assistant_message) return;
  const paths = resolvePaths();
  const sid = input.session_id ?? "unknown";
  const row = buildCapture(readStashedPrompt(paths.dbDir, sid), input.last_assistant_message, takeReads(paths.dbDir, sid));
  if (!row) return;
  const cwd = input.cwd ?? process.cwd();
  const ctx = await buildMemoryContext({ workspaceCwd: cwd, embeddingModel: paths.embeddingModel, forceLocal: true, kairosHome: paths.home });
  const embedder = new Embedder({ client: new OllamaClient({ baseUrl: paths.ollamaUrl }), model: paths.embeddingModel });
  const written = await writeStm({ db: ctx.db, embedder, input: { type: "observation", content: row.content, sources: row.sources } });
  await enforceCaptureCap(ctx.db, ctx.repo, written.id);
  await ctx.db.close();
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let d = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (d += c));
    process.stdin.on("end", () => resolve(d));
    process.stdin.on("error", () => resolve(d));
  });
}

if (isHookEntry("capture")) {
  void (async () => {
    if (process.argv.includes("--worker")) {
      const deadline = setTimeout(() => process.exit(0), 30_000);
      deadline.unref();
      try { await work(JSON.parse(process.env.BACKANT_CAPTURE_INPUT ?? "{}") as StopInput); } catch { /* best-effort */ }
      process.exit(0);
    }
    try {
      const raw = (await readStdin()) || "{}";
      const input = JSON.parse(raw) as StopInput;
      // PostToolUse: only note the path (fast, in-process), no worker.
      if (input.hook_event_name === "PostToolUse") {
        const p = touchedPath(input.cwd ?? process.cwd(), input.tool_name ?? "", input.tool_input ?? {});
        if (p) recordRead(resolvePaths().dbDir, input.session_id ?? "unknown", p);
        process.exit(0);
      }
      const child = spawn(process.execPath, [process.argv[1]!, "--worker"], { detached: true, stdio: "ignore", env: { ...process.env, BACKANT_CAPTURE_INPUT: raw } });
      child.unref();
    } catch { /* never fail the hook */ }
    process.exit(0);
  })();
}
