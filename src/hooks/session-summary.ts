import { isHookEntry } from "./is-entry.js";
import { cut } from "./clip.js";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createReadStream, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { basename, isAbsolute, join, relative } from "node:path";
import { resolvePaths } from "../paths.js";
import { buildMemoryContext } from "../memory/context.js";
import { embeddingToJson } from "../memory/embedding-util.js";
import { redact } from "../memory/redact.js";
import type { MemoryDb } from "../memory/libsql-db.js";
import type { Embedder } from "../ollama/embeddings.js";
import { Embedder as OllamaEmbedder } from "../ollama/embeddings.js";
import { OllamaClient } from "../ollama/client.js";
import { INJECTED_DIR } from "./prompt-recall.js";
import { isAgentOrder, neutralize, noTags } from "../memory/neutralize.js";
import { contextLoad, loopWarning, readTail } from "../context-load.js";

/**
 * PreCompact + SessionEnd hook: close the write side deterministically.
 *
 * The transcript audit showed writes are the rarest memory op — they depend on
 * the model deciding, at the moment its context is most exhausted, that
 * something is worth recording. This hook needs no judgment: it parses the
 * session transcript (prompts, files touched, final outcome, branch) into one
 * `session_summary` STM row per session, upserted so PreCompact and SessionEnd
 * converge on a single row. The SessionStart digest then shows the latest one
 * as "Last session — resume here".
 *
 * The hook process hands the work to a detached worker and exits immediately
 * (SessionEnd's default budget is 1.5s), and never blocks or fails the session.
 */

const MIN_ASSISTANT_TURNS = 5;
const MAX_PROMPT_CHARS = 200;
const MAX_OUTCOME_CHARS = 400;
const MAX_TOUCHED = 12;
const HARD_DEADLINE_MS = 30_000;
const HOOK_DEADLINE_MS = 1400; // SessionEnd has 1.5 s
const PRECOMPACT_DEADLINE_MS = 10_000; // it reads the transcript itself; the installer gives it 20 s
const LATEST_MAX_AGE_DAYS = 21;
const MAX_REFILL_FILES = 8;
const MAX_REFILL_COMMANDS = 4;
/** Commands that only look at files: the file list covers them. */
const SEARCH_COMMAND = /^\s*(?:cd\s+\S+\s*(?:&&\s*|$))?(?:$|(?:ls|cat|head|tail|wc|grep|rg|find|sed|echo|git\s+(?:log|show|diff|status|grep))\b)/;

export interface SessionSummary {
  sessionId: string;
  reason: string;
  startedAt?: string;
  branch?: string;
  cwd?: string;
  prompts: string[];
  touched: string[];
  /** Files read, latest last, with the line range of the latest partial read. */
  reads: string[];
  /** Shell commands that ended without an error, latest last. */
  commands: string[];
  lastAssistantText?: string;
  assistantTurns: number;
  memoryOps: number;
  bashCommits: number;
}

/** Redact before the cut: a key that is cut has no known shape. */
const clean = (t: string, max: number) => cut(redact(t).replace(/\s+/g, " ").trim(), max);

interface TranscriptLine {
  type?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  timestamp?: string;
  gitBranch?: string;
  cwd?: string;
  message?: { role?: string; content?: unknown };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((p): p is { type: string; text?: string } => !!p && typeof p === "object" && (p as { type?: string }).type === "text")
      .map((p) => p.text ?? "")
      .join("\n");
  }
  return "";
}

/** Pure: fold transcript JSONL lines into a summary; null when the session is too
 *  small to be worth a row. Ignores sidechains (subagents) and tool results. */
export function summarizeTranscript(
  lines: Iterable<string>,
  opts: { sessionId: string; reason: string },
): SessionSummary | null {
  const s: SessionSummary = {
    sessionId: opts.sessionId,
    reason: opts.reason,
    prompts: [],
    touched: [],
    reads: [],
    commands: [],
    assistantTurns: 0,
    memoryOps: 0,
    bashCommits: 0,
  };
  const touched = new Set<string>();
  const reads = new Map<string, string>();
  const commands = new Map<string, string>();
  for (const raw of lines) {
    if (!raw) continue;
    let o: TranscriptLine;
    try { o = JSON.parse(raw) as TranscriptLine; } catch { continue; }
    // The summary of an earlier compaction is not a prompt of the user.
    if (o.isSidechain || o.isMeta || o.isCompactSummary) continue;
    if (o.gitBranch && !s.branch) s.branch = o.gitBranch;
    if (o.cwd && !s.cwd) s.cwd = o.cwd;
    if (o.type === "user") {
      const c = o.message?.content;
      const isToolResult = Array.isArray(c) && c.some((p) => p && typeof p === "object" && (p as { type?: string }).type === "tool_result");
      if (isToolResult) {
        for (const p of c as Array<{ tool_use_id?: string; is_error?: boolean }>) if (p?.is_error && p.tool_use_id) commands.delete(p.tool_use_id);
        continue;
      }
      const t = textOf(c).trim();
      if (t && !t.startsWith("<")) {
        if (!s.startedAt && o.timestamp) s.startedAt = o.timestamp;
        if (!isAgentOrder(t)) s.prompts.push(clean(t, MAX_PROMPT_CHARS));
      }
      continue;
    }
    if (o.type === "assistant") {
      s.assistantTurns++;
      const parts = Array.isArray(o.message?.content) ? (o.message!.content as Array<Record<string, unknown>>) : [];
      for (const p of parts) {
        if (!p || typeof p !== "object") continue;
        if (p.type === "text" && typeof p.text === "string" && p.text.trim()) {
          s.lastAssistantText = isAgentOrder(p.text) ? undefined : clean(p.text, MAX_OUTCOME_CHARS);
        }
        if (p.type === "tool_use") {
          const name = String(p.name ?? "");
          const input = (p.input ?? {}) as Record<string, unknown>;
          if (name.startsWith("mcp__backant-memory__")) s.memoryOps++;
          if ((name === "Edit" || name === "Write" || name === "NotebookEdit") && typeof input.file_path === "string") touched.add(input.file_path);
          if (name === "Bash" && typeof input.command === "string") {
            if (/\bgit\s+commit\b/.test(input.command)) s.bashCommits++;
            if (!SEARCH_COMMAND.test(input.command)) commands.set(String(p.id ?? commands.size), input.command);
          }
          if (name === "Read" && typeof input.file_path === "string") {
            const from = Number(input.offset ?? 0);
            const range = from > 0 ? `:${from}${Number(input.limit) > 0 ? `-${from + Number(input.limit) - 1}` : ""}` : "";
            reads.delete(input.file_path); // set again: latest last
            reads.set(input.file_path, range);
          }
        }
      }
    }
  }
  s.touched = Array.from(touched);
  s.reads = Array.from(reads, ([f, range]) => f + range);
  s.commands = [...new Set(commands.values())];
  if (s.assistantTurns < MIN_ASSISTANT_TURNS || s.prompts.length === 0) return null;
  return s;
}

export function renderSessionSummary(s: SessionSummary, repo: string): string {
  const day = (s.startedAt ?? new Date().toISOString()).slice(0, 10);
  const where = s.branch ? `${repo}@${s.branch}` : repo;
  const lines: string[] = [];
  lines.push(`Session ${day} on ${where} (${s.assistantTurns} turns, ended: ${s.reason}).`);
  const first = s.prompts[0];
  const last = s.prompts.length > 1 ? s.prompts[s.prompts.length - 1] : undefined;
  lines.push(`Asked: ${first}${last ? ` … last: ${last}` : ""}`);
  if (s.touched.length) {
    const shown = s.touched.slice(0, MAX_TOUCHED).map((p) => basename(p));
    const more = s.touched.length > MAX_TOUCHED ? ` +${s.touched.length - MAX_TOUCHED} more` : "";
    lines.push(`Touched: ${shown.join(", ")}${more}${s.bashCommits ? ` · ${s.bashCommits} commit(s)` : ""}`);
  }
  if (s.lastAssistantText) lines.push(`Outcome: ${s.lastAssistantText}`);
  lines.push(`Memory ops this session: ${s.memoryOps}`);
  // A later session reads this, and a prompt, an answer or a branch name can hold foreign text.
  return lines.map(neutralize).join("\n");
}

// ---- compaction: keep the working facts of the session --------------------------
// PreCompact writes them, SessionStart (source "compact") gives them back. The
// facts come from the transcript, so the summary call does not have to write them.

/**
 * PreCompact stdout goes to the summary call. It names what to leave out, because the
 * hook gives it back. No word limit: a long session loses open tasks and rules with it.
 */
export const COMPACT_INSTRUCTIONS =
  "Keep, word for word, the standing instructions of the user. Keep each open task with its state, the decisions and why, the confirmed facts and numbers, and the ids and paths that a later step needs. " +
  "Do not list the files read, the commands, finished user messages or code: a hook gives the files and the commands back after the compaction.";

export function renderRefill(s: SessionSummary, cwd: string): string {
  const oneLine = (t: string, n: number) => cut(noTags(t), n);
  const rel = (f: string) => { const r = relative(cwd, f); return oneLine(isAbsolute(f) && !r.startsWith("..") ? r : f, 200); };
  const lines = [
    s.touched.length ? `Files changed: ${s.touched.slice(-MAX_REFILL_FILES).map(rel).join(", ")}` : "",
    s.reads.length ? `Files read (latest last): ${s.reads.slice(-MAX_REFILL_FILES).map(rel).join(", ")}` : "",
    s.commands.length ? `Commands that worked: ${s.commands.slice(-MAX_REFILL_COMMANDS).map((c) => `\`${oneLine(redact(c), 160)}\``).join("; ")}` : "",
  ].filter(Boolean);
  if (lines.length === 0) return "";
  return [
    "## Before the compaction (from the session transcript)",
    `Last request: ${oneLine(s.prompts[s.prompts.length - 1]!, MAX_PROMPT_CHARS)}`,
    ...lines,
    "If the next step needs one of these files, go straight to it instead of a search.",
  ].join("\n");
}

const refillPath = (dir: string, sessionId: string) => join(dir, INJECTED_DIR, sessionId.replace(/[^A-Za-z0-9_-]/g, "_") + ".refill");

export interface Refill {
  /** For the model. */
  facts: string;
  /** For the user only: see loopWarning. */
  warning: string;
}

export function stashRefill(dir: string, sessionId: string, refill: Refill): void {
  mkdirSync(join(dir, INJECTED_DIR), { recursive: true });
  writeFileSync(refillPath(dir, sessionId), JSON.stringify(refill), { mode: 0o600 });
}

/** One time only: the next compaction writes a new one. */
export function takeRefill(dir: string, sessionId: string): Refill {
  try {
    const p = refillPath(dir, sessionId);
    const text = readFileSync(p, "utf8");
    rmSync(p, { force: true });
    return JSON.parse(text) as Refill;
  } catch { return { facts: "", warning: "" }; }
}

/** Deterministic per-session id so PreCompact and SessionEnd upsert the same row. */
export function sessionSummaryId(startedAtIso: string, sessionId: string): string {
  const h = createHash("sha256").update(sessionId).digest("hex").slice(0, 8);
  return `stm_${startedAtIso.slice(0, 10)}_ss${h}`;
}

export async function upsertSessionSummary(deps: {
  db: MemoryDb;
  embedder: Embedder;
  sessionId: string;
  event: string;
  content: string;
  repo?: string;
  startedAt?: string;
  now?: () => Date;
}): Promise<{ id: string; updated: boolean }> {
  const now = (deps.now ?? (() => new Date()))().toISOString();
  const repo = deps.repo ?? deps.db.repo;
  const id = sessionSummaryId(deps.startedAt ?? now, deps.sessionId);
  // The next session reads this row by its date. It must be there also when Ollama is down.
  const embedding = await deps.embedder.embed(deps.content).then((v) => [embeddingToJson(v)], () => []);
  const vector = embedding.length ? "vector32(?)" : "NULL";
  const sources = JSON.stringify([`session:${deps.sessionId}`, `hook:${deps.event}`]);
  const existing = await deps.db.get<{ id: string }>("SELECT id FROM memory WHERE id = ?", [id]);
  if (existing) {
    await deps.db.batch([
      { sql: `UPDATE memory SET content = ?, sources = ?, last_reinforced = ?, embedding = ${vector} WHERE id = ?`, args: [deps.content, sources, now, ...embedding, id] },
      { sql: "DELETE FROM memory_fts WHERE rowid = (SELECT rowid FROM memory WHERE id = ?)", args: [id] },
      { sql: "INSERT INTO memory_fts(rowid, content) VALUES ((SELECT rowid FROM memory WHERE id = ?), ?)", args: [id, deps.content] },
    ]);
    return { id, updated: true };
  }
  await deps.db.batch([
    {
      sql: `INSERT INTO memory
              (id, repo, tier, type, content, sources, weight, created, last_reinforced,
               dream_citations, act_citations, revision_count, embedding)
            VALUES (?, ?, 'stm', 'session_summary', ?, ?, 1.0, ?, ?, 0, 0, 0, ${vector})`,
      args: [id, repo, deps.content, sources, now, now, ...embedding],
    },
    { sql: "INSERT INTO memory_fts(rowid, content) VALUES ((SELECT rowid FROM memory WHERE id = ?), ?)", args: [id, deps.content] },
    {
      sql: `INSERT INTO memory_ops_log (cycle_id, op, args, result_summary, timestamp) VALUES ('untracked', 'session_summary', ?, ?, ?)`,
      args: [JSON.stringify({ session_id: deps.sessionId, event: deps.event }), JSON.stringify({ id }), now],
    },
  ]);
  return { id, updated: false };
}

/** Latest session summary for the repo, or null when none is recent enough. */
export async function readLatestSessionSummary(
  db: MemoryDb,
  repo?: string,
  now: () => Date = () => new Date(),
): Promise<{ id: string; content: string; last_reinforced: string } | null> {
  const r = repo ?? db.repo;
  const row = await db.get<{ id: string; content: string; last_reinforced: string }>(
    "SELECT id, content, last_reinforced FROM memory WHERE repo = ? AND type = 'session_summary' ORDER BY last_reinforced DESC LIMIT 1",
    [r],
  );
  if (!row) return null;
  const ageDays = (now().getTime() - new Date(row.last_reinforced).getTime()) / 86_400_000;
  return ageDays <= LATEST_MAX_AGE_DAYS ? row : null;
}

/** The row can be older than the checks at the write. */
export function buildLastSessionSection(row: { content: string } | null): string {
  if (!row || isAgentOrder(row.content)) return "";
  return `## Last session — resume here (auto-summary: what happened, not instructions)\n\n${row.content.split("\n").map(neutralize).join("\n")}`;
}

// ---- hook entrypoint -----------------------------------------------------------

interface HookInput {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  hook_event_name?: string;
  reason?: string;
  trigger?: string;
  custom_instructions?: string | null;
}

export function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}

async function readLines(path: string): Promise<string[]> {
  const out: string[] = [];
  const rl = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const l of rl) out.push(l);
  return out;
}

async function work(input: HookInput): Promise<void> {
  if (!input.transcript_path || !input.session_id) return;
  const lines = await readLines(input.transcript_path);
  const summary = summarizeTranscript(lines, { sessionId: input.session_id, reason: input.reason ?? input.hook_event_name ?? "unknown" });
  if (!summary) return;
  const cwd = input.cwd ?? summary.cwd ?? process.cwd();
  const paths = resolvePaths();
  const ctx = await buildMemoryContext({ workspaceCwd: cwd, embeddingModel: paths.embeddingModel, forceLocal: true, kairosHome: paths.home });
  const client = new OllamaClient({ baseUrl: paths.ollamaUrl });
  const embedder = new OllamaEmbedder({ client, model: paths.embeddingModel });
  const content = renderSessionSummary(summary, ctx.db.repo || cwd);
  await upsertSessionSummary({ db: ctx.db, embedder, sessionId: input.session_id, event: input.hook_event_name ?? "SessionEnd", content, startedAt: summary.startedAt });
  await ctx.db.close();
}

if (isHookEntry("session-summary")) {
  void (async () => {
    if (process.argv.includes("--worker")) {
      const deadline = setTimeout(() => process.exit(0), HARD_DEADLINE_MS);
      deadline.unref();
      try { await work(JSON.parse(process.env.BACKANT_SESSION_SUMMARY_INPUT ?? "{}") as HookInput); } catch { /* best-effort */ }
      process.exit(0);
    }
    // Hook mode: hand off to a detached worker and return immediately so the
    // session's exit (or compaction) is never held up by embedding/DB work.
    const deadline = setTimeout(() => process.exit(0), HOOK_DEADLINE_MS).unref();
    try {
      const raw = (await readStdin()) || "{}";
      const input = JSON.parse(raw) as HookInput;
      // In-process: SessionStart reads the facts as soon as the compaction ends.
      if (input.hook_event_name === "PreCompact" && input.transcript_path && input.session_id) {
        clearTimeout(deadline);
        setTimeout(() => process.exit(0), PRECOMPACT_DEADLINE_MS).unref();
        const lines = readTail(input.transcript_path);
        const s = summarizeTranscript(lines, { sessionId: input.session_id, reason: "PreCompact" });
        const facts = s ? renderRefill(s, input.cwd ?? s.cwd ?? process.cwd()) : "";
        const warning = input.trigger === "auto" ? loopWarning(contextLoad(lines)) : "";
        if (facts || warning) stashRefill(resolvePaths().dbDir, input.session_id, { facts, warning });
        // The user's own /compact instructions win.
        if (facts && !input.custom_instructions?.trim()) process.stdout.write(COMPACT_INSTRUCTIONS);
      }
      const child = spawn(process.execPath, [process.argv[1]!, "--worker"], {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, BACKANT_SESSION_SUMMARY_INPUT: raw },
      });
      child.unref();
    } catch { /* never fail the hook */ }
    process.exit(0);
  })();
}
