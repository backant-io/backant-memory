import { isHookEntry } from "./is-entry.js";
import { SAFE_PATH } from "./safe-path.js";
import { clip } from "./clip.js";
import { spawn } from "node:child_process";
import { resolvePaths } from "../paths.js";
import { buildMemoryContext } from "../memory/context.js";
import { redact } from "../memory/redact.js";
import { writeStm } from "../tools/memory/write-stm.js";
import { Embedder } from "../ollama/embeddings.js";
import { OllamaClient } from "../ollama/client.js";
import { takeStashedPrompt } from "./prompt-recall.js";
import { isAgentOrder, neutralize } from "../memory/neutralize.js";
import { anchors, type Citation } from "../memory/staleness.js";
import { appendFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join, normalize, relative } from "node:path";

export { SAFE_PATH };

/**
 * Stop hook: learn from doing. When a turn ends with an answer that names repo
 * files, store "question + answer + cited files" as an observation, so a later
 * session on the same code finds it through per-prompt recall. Code decides,
 * not the model: no extra model turns, no tool calls, no instruction to save.
 * The hook hands off to a detached worker so the session is never held up.
 * Registered on SubagentStop, it does the same for the work of a subagent.
 */

const MAX_PROMPT_CHARS = 300;
const MAX_ANSWER_CHARS = 1500;
const MIN_ANSWER_CHARS = 200;
const MAX_SOURCES = 8;
const HOOK_DEADLINE_MS = 2000;
const FILE_RE = /(?:^|[\s`'"(\[⟦])((?:[\w.-]+\/)*[\w.-]+\.(?:ts|tsx|js|mjs|cjs|jsx|rs|swift|py|go|rb|java|kt|md|json|toml|ya?ml|sh|sql|html|css))(?::(\d+)(?:[-–](\d+))?)?/g;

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

/** Each place a text cites, with its lines when the text gives them. */
export function citations(text: string): Citation[] {
  return [...text.matchAll(FILE_RE)].map((m) => ({ path: m[1]!, ...(m[2] ? { start: Number(m[2]), end: Number(m[3] ?? m[2]) } : {}) }));
}

// ---- files the task read (PostToolUse on Read/Grep/Glob) ------------------------
// The answer cites only some files; the files read are the map a later task in
// the same area needs. Recorded per session, merged into the Stop capture.

const readsPath = (dir: string, sessionId: string) => join(dir, ".prompt-recall", sessionId.replace(/[^A-Za-z0-9_-]/g, "_") + ".reads");

/** Repo-relative path a Read/Grep/Glob call touched, or null. */
export function touchedPath(cwd: string, tool: string, input: Record<string, unknown>): string | null {
  // Only files read: a Grep/Glob path is a folder or pattern, not a place to go back to.
  // Claude reports Read/file_path. The headless runner reports read_file/path.
  if (tool !== "Read" && tool !== "read_file") return null;
  const raw = (input.file_path ?? input.path) as string | undefined;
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

/** The memory row for one finished task, or null when the answer holds no repo knowledge. */
export function buildCapture(prompt: string | null, answer: string, reads: string[] = []): { content: string; sources: string[] } | null {
  // Redact before the clip: a key that is cut has no known shape.
  const a = neutralize(redact(answer));
  if (a.length < MIN_ANSWER_CHARS) return null;
  // An answer that holds an order to an agent was in contact with hostile text: keep nothing of it.
  if (isAgentOrder(`${prompt ?? ""}\n${answer}`)) return null;
  const cited = citedFiles(answer);
  if (cited.length === 0 && reads.length === 0) return null;
  // Cited files first (they hold the answer), then the other files the task read.
  const all = [...new Set([...cited, ...reads])];
  // "calendar.ts" adds nothing next to "src/calendar.ts".
  const files = all.filter((f) => f.includes("/") || !all.some((g) => g !== f && g.endsWith("/" + f))).slice(0, MAX_SOURCES);
  const q = prompt ? `Q: ${clip(neutralize(redact(prompt)), MAX_PROMPT_CHARS)}\n` : "";
  return { content: `${q}A: ${clip(a, MAX_ANSWER_CHARS)}`, sources: [...files, "capture:stop"] };
}

/**
 * Prompt and files read of one subagent, from its own transcript. The session's
 * stashed prompt belongs to the main agent. The rows and the code that our PreToolUse
 * hook added are removed, or a row would store them again.
 */
export function subagentTask(transcript: string, cwd: string): Task {
  let prompt: string | null = null;
  const reads = new Set<string>();
  for (const line of transcript.split("\n")) {
    try {
      const { type, message } = JSON.parse(line) as { type?: string; message?: { content?: unknown } };
      const c = message?.content;
      if (prompt === null && type === "user" && typeof c === "string") prompt = c.split(/\n\n## (?:Memory recall — |Current code for this prompt)/)[0]!;
      for (const b of Array.isArray(c) ? c : []) {
        const p = b?.type === "tool_use" ? touchedPath(cwd, b.name, b.input ?? {}) : null;
        if (p) reads.add(p);
      }
    } catch { /* blank or cut line */ }
  }
  return { prompt, reads: [...reads] };
}

interface Task { prompt: string | null; reads: string[] }
interface StopInput { task?: Task; agent_type?: string; agent_transcript_path?: string; session_id?: string; cwd?: string; last_assistant_message?: string; stop_hook_active?: boolean; hook_event_name?: string; tool_name?: string; tool_input?: Record<string, unknown> }

async function work(input: StopInput): Promise<void> {
  if (input.stop_hook_active || !input.last_assistant_message) return;
  const paths = resolvePaths();
  const cwd = input.cwd ?? process.cwd();
  let task: Task = input.task ?? { prompt: null, reads: [] };
  if (input.hook_event_name === "SubagentStop") {
    // No type: an internal agent of Claude Code. A fork: its transcript starts with the parent's prompt.
    if (!input.agent_type || input.agent_type === "fork") return;
    let transcript = "";
    try { transcript = readFileSync(input.agent_transcript_path ?? "", "utf8"); } catch { /* session not saved */ }
    task = subagentTask(transcript, cwd);
  }
  const row = buildCapture(task.prompt, input.last_assistant_message, task.reads);
  if (!row) return;
  row.sources.push(...anchors(cwd, citations(row.content), row.sources));
  const ctx = await buildMemoryContext({ workspaceCwd: cwd, embeddingModel: paths.embeddingModel, forceLocal: true, kairosHome: paths.home });
  const embedder = new Embedder({ client: new OllamaClient({ baseUrl: paths.ollamaUrl }), model: paths.embeddingModel });
  await writeStm({ db: ctx.db, embedder, input: { type: "observation", content: row.content, sources: row.sources } });
  await ctx.db.close();
}

/**
 * Question and files of the turn that ends now. The hook itself takes them, before
 * it lets the session continue: the worker starts later, and the next prompt can be
 * in the stash by then. Taken, not read: an answer to "yes" must not get the question
 * of the turn before.
 */
export function takeTask(dir: string, input: StopInput): Task | undefined {
  // The question is for the answer of the main agent, which is not complete when a subagent stops.
  if (input.hook_event_name === "SubagentStop") return undefined;
  const sid = input.session_id ?? "unknown";
  // buildCapture keeps MAX_SOURCES, and that many of these at most are cited files again.
  return { prompt: takeStashedPrompt(dir, sid), reads: takeReads(dir, sid).slice(0, 2 * MAX_SOURCES) };
}

/** One environment string is limited to 128 KB on Linux: a longer answer made the spawn fail and lost the row. */
export function workerInput(input: StopInput, task?: Task): string {
  const { cwd, stop_hook_active, last_assistant_message, hook_event_name, agent_type, agent_transcript_path } = input;
  return JSON.stringify({ task, cwd, stop_hook_active, hook_event_name, agent_type, agent_transcript_path, last_assistant_message: last_assistant_message?.slice(0, 20_000) });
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
    setTimeout(() => process.exit(0), HOOK_DEADLINE_MS).unref();
    try {
      const input = JSON.parse((await readStdin()) || "{}") as StopInput;
      // PostToolUse: only note the path (fast, in-process), no worker.
      if (input.hook_event_name === "PostToolUse") {
        const p = touchedPath(input.cwd ?? process.cwd(), input.tool_name ?? "", input.tool_input ?? {});
        if (p) recordRead(resolvePaths().dbDir, input.session_id ?? "unknown", p);
        process.exit(0);
      }
      const child = spawn(process.execPath, [process.argv[1]!, "--worker"], { detached: true, stdio: "ignore", env: { ...process.env, BACKANT_CAPTURE_INPUT: workerInput(input, takeTask(resolvePaths().dbDir, input)) } });
      child.unref();
    } catch { /* never fail the hook */ }
    process.exit(0);
  })();
}
