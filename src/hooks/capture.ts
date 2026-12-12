import { isHookEntry } from "./is-entry.js";
import { spawn } from "node:child_process";
import { resolvePaths } from "../paths.js";
import { buildMemoryContext } from "../memory/context.js";
import { writeStm } from "../tools/memory/write-stm.js";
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

/** File paths an answer or a prompt cites, in order, deduplicated by path. */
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

/** Repo-relative path a Read call touched, or null. */
export function touchedPath(cwd: string, tool: string, input: Record<string, unknown>): string | null {
  // Only files read: a Grep/Glob path is a folder or pattern, not a place to go back to.
  // read_file is the same call under the headless runner's tool list.
  if (tool !== "Read" && tool !== "read_file") return null;
  const raw = [input.file_path, input.filePath, input.path, input.target_file].find((v) => typeof v === "string") as string | undefined;
  if (!raw) return null;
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

// A prompt that already names the error, or says the attempt failed.
const FAILURE_PROMPT = /\bfailed attempt\b|\berror:/i;

/** True when the user is describing a failed attempt, not a plain question. */
export function isFailurePrompt(prompt: string | null): boolean {
  return !!prompt && FAILURE_PROMPT.test(prompt);
}

/** The error phrase after "Error:" (or the failed-attempt sentence). */
export function extractFailureError(prompt: string): string {
  const m = prompt.match(/\berror:\s*(.+?)(?:\.\s|$)/i);
  if (m?.[1]) return m[1].trim();
  const f = prompt.match(/\bfailed attempt:\s*(.+?)(?:\.\s|$)/i);
  return f?.[1]?.trim() ?? "";
}

/**
 * Paths the prompt names that the answer did not cite.
 * Those reads were the dead end; a later task should not open them again.
 */
export function failureAvoidPaths(prompt: string, cited: string[]): string[] {
  const keep = new Set(cited);
  const out: string[] = [];
  for (const p of citedFiles(prompt)) {
    if (keep.has(p) || out.includes(p)) continue;
    out.push(p);
    if (out.length >= 3) break;
  }
  return out;
}

/** Last user text in a session transcript (JSONL or one JSON object per line). */
export function promptFromTranscriptText(raw: string): string | null {
  let last: string | null = null;
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    let j: unknown;
    try { j = JSON.parse(t); } catch { continue; }
    const text = userTurnText(j);
    if (text?.trim()) last = text.trim();
  }
  return last;
}

function userTurnText(j: unknown): string | null {
  if (!j || typeof j !== "object") return null;
  const o = j as Record<string, unknown>;
  const msg = (o.message && typeof o.message === "object") ? o.message as Record<string, unknown> : o;
  const isUser = o.type === "user" || o.role === "user" || msg.role === "user";
  if (!isUser) return null;
  const c = msg.content ?? o.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return null;
  const parts = c.map((p) => {
    if (typeof p === "string") return p;
    if (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string") return (p as { text: string }).text;
    return "";
  }).filter(Boolean);
  return parts.length ? parts.join("\n") : null;
}

/** Full task text for this process, then the stashed cue, then the transcript. */
export function resolveTaskPrompt(opts: { fromEnv?: string; stashed: string | null; transcript: string | null }): string | null {
  const env = opts.fromEnv?.trim();
  if (env) return env;
  const stashed = opts.stashed?.trim();
  if (stashed) return stashed;
  return opts.transcript?.trim() || null;
}

/**
 * Rewrite one capture so a later task does not repeat the failed attempt.
 * Avoid and Fail stay in front: recall keeps only the first 900 characters.
 */
export function applyFailureLesson(
  row: { content: string; sources: string[] },
  prompt: string | null,
  answer: string,
): { content: string; sources: string[]; failure: boolean } {
  if (!isFailurePrompt(prompt) || !prompt) return { content: row.content, sources: row.sources, failure: false };
  const avoid = failureAvoidPaths(prompt, citedFiles(answer));
  const err = extractFailureError(prompt);
  const head = [
    avoid.length ? `Avoid dead-end files (do not read again): ${avoid.join(", ")}` : "",
    err ? `Fail: ${clip(neutralize(err), 220)}` : "",
  ].filter(Boolean);
  if (head.length === 0) return { content: row.content, sources: row.sources, failure: false };
  const q = row.content.split("\n").find((l) => l.startsWith("Q:")) ?? "";
  const a = row.content.split("\n").find((l) => l.startsWith("A:")) ?? "";
  return {
    content: [...head, q, a].filter(Boolean).join("\n"),
    sources: row.sources.filter((s) => !avoid.includes(s)),
    failure: true,
  };
}

interface StopInput {
  session_id?: string;
  sessionId?: string;
  cwd?: string;
  last_assistant_message?: string;
  stop_hook_active?: boolean;
  hook_event_name?: string;
  hookEventName?: string;
  tool_name?: string;
  toolName?: string;
  tool_input?: Record<string, unknown>;
  toolInput?: Record<string, unknown>;
  transcript_path?: string;
  transcriptPath?: string;
  /** grok fires Stop again at session end; only the completed turn is a capture. */
  reason?: string;
}

/** A finished turn with an answer. The session-end Stop (reason channel_closed / shutdown) is not one. */
export function shouldCaptureStop(input: { stop_hook_active?: boolean; last_assistant_message?: string; reason?: string }): boolean {
  if (input.stop_hook_active || !input.last_assistant_message) return false;
  if (input.reason && input.reason !== "end_turn") return false;
  return true;
}

function transcriptPrompt(input: StopInput): string | null {
  const p = input.transcript_path ?? input.transcriptPath;
  if (!p) return null;
  try { return promptFromTranscriptText(readFileSync(p, "utf8")); } catch { return null; }
}

async function work(input: StopInput): Promise<void> {
  if (!shouldCaptureStop(input) || !input.last_assistant_message) return;
  const answer = input.last_assistant_message;
  const paths = resolvePaths();
  const sid = input.session_id ?? input.sessionId ?? "unknown";
  const reads = takeReads(paths.dbDir, sid);
  const prompt = resolveTaskPrompt({
    fromEnv: process.env.BACKANT_CAPTURE_PROMPT,
    stashed: readStashedPrompt(paths.dbDir, sid),
    transcript: transcriptPrompt(input),
  });
  const base = buildCapture(prompt, answer, reads);
  if (!base) return;
  const lesson = process.env.BACKANT_CAPTURE_FAILURES === "1"
    ? applyFailureLesson(base, prompt, answer)
    : { ...base, failure: false };
  const cwd = input.cwd ?? process.cwd();
  const ctx = await buildMemoryContext({ workspaceCwd: cwd, embeddingModel: paths.embeddingModel, forceLocal: true, kairosHome: paths.home });
  try {
    const embedder = new Embedder({ client: new OllamaClient({ baseUrl: paths.ollamaUrl }), model: paths.embeddingModel });
    await writeStm({
      db: ctx.db,
      embedder,
      input: { type: lesson.failure ? "failure_signature" : "observation", content: lesson.content, sources: lesson.sources },
    });
  } finally {
    await ctx.db.close();
  }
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
      const event = input.hook_event_name ?? input.hookEventName;
      if (event === "PostToolUse" || event === "postToolUse") {
        const p = touchedPath(input.cwd ?? process.cwd(), input.tool_name ?? input.toolName ?? "", input.tool_input ?? input.toolInput ?? {});
        if (p) recordRead(resolvePaths().dbDir, input.session_id ?? input.sessionId ?? "unknown", p);
        process.exit(0);
      }
      // The next pass starts as soon as this process exits. Waiting here is what
      // makes the row visible; the default path stays detached so a user turn is not held.
      if (process.env.BACKANT_CAPTURE_INLINE === "1") {
        try { await work(input); } catch { /* best-effort */ }
        process.exit(0);
      }
      const child = spawn(process.execPath, [process.argv[1]!, "--worker"], { detached: true, stdio: "ignore", env: { ...process.env, BACKANT_CAPTURE_INPUT: raw } });
      child.unref();
    } catch { /* never fail the hook */ }
    process.exit(0);
  })();
}
