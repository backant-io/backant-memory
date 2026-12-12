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
// Recall shows ~900 characters of a row. Steps go before the answer so a later
// task still sees the commands; a long answer would otherwise cut them off.
const MAX_STEPS = 4;
const MAX_STEP_CHARS = 140;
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

// ---- commands that worked (PostToolUse on the shell tool) -----------------------
// A later task in the same area should repeat the search or test that already
// succeeded, not explore again. Grok's PostToolUse delivers only the shell
// tool, including when the exit code is non-zero, so failures must be dropped
// here. Off unless BACKANT_CAPTURE_PROCEDURES=1, so the plain capture stays put.

const SHELL_TOOLS = new Set(["bash", "shell", "run_terminal_cmd", "run_terminal_command"]);
// Search, test, and build only. ls/pwd/cat are not a procedure.
const PROCEDURE_CMD = /^(git\s+(grep|show)\b|rg\b|grep\b|npm\s+(test|run)\b|pnpm\s+(test|run)\b|yarn\s+(test|run)\b|pytest\b|python\s+-m\s+pytest\b|cargo\s+(test|build|check)\b|go\s+test\b|make\b|ctest\b|bun\s+test\b)/;

export function proceduresEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BACKANT_CAPTURE_PROCEDURES === "1";
}

/** True when a shell result is a success. A missing body counts as success:
 *  a zero exit is often omitted, while failures carry a code or a failure object. */
export function shellSucceeded(response: unknown): boolean {
  if (response == null || response === "") return true;
  if (typeof response === "string") {
    const m = response.match(/\bexit(?:[ _-]?code)?:\s*(-?\d+)/i);
    if (m) return Number(m[1]) === 0;
    if (/\b(command not found|permission denied|no such file)\b/i.test(response)) return false;
    return true;
  }
  if (typeof response !== "object") return false;
  const r = response as Record<string, unknown>;
  if (r.is_error === true || r.isError === true || r.type === "error") return false;
  const result = r.result && typeof r.result === "object" ? r.result as Record<string, unknown> : null;
  if (result?.failure || result?.spawnError) return false;
  const success = result?.success && typeof result.success === "object" ? result.success as Record<string, unknown> : null;
  const code = r.exit_code ?? r.exitCode ?? result?.exit_code ?? result?.exitCode ?? success?.exitCode ?? success?.exit_code;
  if (typeof code === "number") return code === 0;
  if (typeof code === "string" && /^-?\d+$/.test(code)) return Number(code) === 0;
  return true;
}

/** One shell command worth recalling, or null. Quoted regexes may contain `|`;
 *  an unquoted pipe, `;`, or `&&` is a second command and is not stored. */
export function procedureStep(tool: string, input: Record<string, unknown> | null | undefined, response?: unknown): string | null {
  if (!SHELL_TOOLS.has(tool.toLowerCase())) return null;
  if (!shellSucceeded(response)) return null;
  const raw = input?.command ?? input?.cmd;
  if (typeof raw !== "string") return null;
  let cmd = raw.replace(/\s+/g, " ").trim();
  const cd = cmd.match(/^cd\s+\S+\s+&&\s+(.+)$/);
  if (cd) cmd = cd[1]!.trim();
  const bare = cmd.replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""');
  if (/[;&`$<>|]/.test(bare)) return null;
  if (!PROCEDURE_CMD.test(cmd)) return null;
  return clip(cmd, MAX_STEP_CHARS);
}

export function formatSteps(steps: string[]): string {
  const out: string[] = [];
  for (const s of steps) {
    const n = clip(neutralize(s), MAX_STEP_CHARS);
    if (n && !out.includes(n)) out.push(n);
    if (out.length >= MAX_STEPS) break;
  }
  return out.length ? `Steps: ${out.join(" ; ")}` : "";
}

const cmdsPath = (dir: string, sessionId: string) => join(dir, ".prompt-recall", sessionId.replace(/[^A-Za-z0-9_-]/g, "_") + ".cmds");

export function recordCommand(dir: string, sessionId: string, command: string): void {
  try { mkdirSync(join(dir, ".prompt-recall"), { recursive: true }); appendFileSync(cmdsPath(dir, sessionId), command + "\n"); } catch { /* best-effort */ }
}

export function takeCommands(dir: string, sessionId: string): string[] {
  try {
    const p = cmdsPath(dir, sessionId);
    const out = readFileSync(p, "utf8").split("\n").map((s) => s.trim()).filter(Boolean);
    rmSync(p, { force: true });
    return out;
  } catch { return []; }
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

/** The memory row for one finished task, or null when the answer holds no repo knowledge. */
export function buildCapture(prompt: string | null, answer: string, reads: string[] = [], steps: string[] = []): { content: string; sources: string[] } | null {
  const a = neutralize(answer);
  if (a.length < MIN_ANSWER_CHARS) return null;
  const cited = citedFiles(answer);
  if (cited.length === 0 && reads.length === 0) return null;
  // Cited files first (they hold the answer), then the other files the task read.
  const all = [...new Set([...cited, ...reads])];
  // "calendar.ts" adds nothing next to "src/calendar.ts".
  const files = all.filter((f) => f.includes("/") || !all.some((g) => g !== f && g.endsWith("/" + f))).slice(0, MAX_SOURCES);
  const parts: string[] = [];
  if (prompt) parts.push(`Q: ${clip(neutralize(prompt), MAX_PROMPT_CHARS)}`);
  const stepLine = formatSteps(steps);
  // Steps before the answer: recall keeps the front of the row.
  if (stepLine) parts.push(stepLine);
  parts.push(`A: ${clip(a, MAX_ANSWER_CHARS)}`);
  return { content: parts.join("\n"), sources: [...files, "capture:stop"] };
}

interface StopInput {
  session_id?: string;
  cwd?: string;
  last_assistant_message?: string;
  stop_hook_active?: boolean;
  hook_event_name?: string;
  hookEventName?: string;
  reason?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
  toolResult?: unknown;
  steps?: string[];
}

function isPostToolUse(input: StopInput): boolean {
  return input.hook_event_name === "PostToolUse" || input.hookEventName === "postToolUse";
}

async function work(input: StopInput): Promise<void> {
  if (input.stop_hook_active || !input.last_assistant_message) return;
  // Grok also fires Stop at session end (channel_closed / shutdown). That second
  // write would be a newer row without the commands the turn-end write stored.
  if (input.reason && input.reason !== "end_turn") return;
  const paths = resolvePaths();
  const sid = input.session_id ?? "unknown";
  const steps = Array.isArray(input.steps)
    ? input.steps.filter((s): s is string => typeof s === "string")
    : (proceduresEnabled() ? takeCommands(paths.dbDir, sid) : []);
  const row = buildCapture(readStashedPrompt(paths.dbDir, sid), input.last_assistant_message, takeReads(paths.dbDir, sid), steps);
  if (!row) return;
  const cwd = input.cwd ?? process.cwd();
  const ctx = await buildMemoryContext({ workspaceCwd: cwd, embeddingModel: paths.embeddingModel, forceLocal: true, kairosHome: paths.home });
  const embedder = new Embedder({ client: new OllamaClient({ baseUrl: paths.ollamaUrl }), model: paths.embeddingModel });
  await writeStm({ db: ctx.db, embedder, input: { type: "observation", content: row.content, sources: row.sources } });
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
      const paths = resolvePaths();
      const sid = input.session_id ?? "unknown";
      // PostToolUse: note the path, and (when enabled) a shell command that
      // succeeded. Fast, in-process, no worker. Print nothing: stdout would
      // replace the tool result the model sees.
      if (isPostToolUse(input)) {
        const p = touchedPath(input.cwd ?? process.cwd(), input.tool_name ?? "", input.tool_input ?? {});
        if (p) recordRead(paths.dbDir, sid, p);
        if (proceduresEnabled()) {
          const step = procedureStep(input.tool_name ?? "", input.tool_input ?? {}, input.tool_response ?? input.toolResult);
          if (step) recordCommand(paths.dbDir, sid, step);
        }
        process.exit(0);
      }
      // Leave the command list for the real turn end. A continuation
      // (stop_hook_active) or the session-end Stop must not consume it.
      if (input.stop_hook_active || (input.reason && input.reason !== "end_turn") || !input.last_assistant_message) process.exit(0);
      if (proceduresEnabled()) input.steps = takeCommands(paths.dbDir, sid);
      const child = spawn(process.execPath, [process.argv[1]!, "--worker"], { detached: true, stdio: "ignore", env: { ...process.env, BACKANT_CAPTURE_INPUT: JSON.stringify(input) } });
      child.unref();
    } catch { /* never fail the hook */ }
    process.exit(0);
  })();
}
