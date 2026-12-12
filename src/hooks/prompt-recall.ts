import { isHookEntry } from "./is-entry.js";
import { peekReads } from "./session-reads.js";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolvePaths } from "../paths.js";
import { buildMemoryContext } from "../memory/context.js";
import { recall, type RecallHit } from "../tools/memory/recall.js";
import { Embedder } from "../ollama/embeddings.js";
import { OllamaClient } from "../ollama/client.js";

/**
 * UserPromptSubmit hook: ambient recall. Every prompt is a cue — the hits are
 * injected as `additionalContext` so recall no longer depends on the model
 * remembering to call `memory_recall` (transcript audit: ~1 call per 1,000
 * assistant turns when left to model judgment). Code decides, not the model.
 *
 * Warm path: the daemon's authenticated `/recall`. Cold path: open the local
 * replica. Either way the process ALWAYS exits 0 within a hard deadline so a
 * prompt is never held up; on any failure it injects nothing.
 *
 * Register in ~/.claude/settings.json under hooks.UserPromptSubmit (done by
 * `backant-memory install`).
 */

const MIN_PROMPT_CHARS = 12;
const MAX_CUE_CHARS = 600;
const K = 4;
// Durable rows average ~770 chars (live store, 2026-12-11); 280 cut most answers off.
const MAX_CONTENT_CHARS = 900;
const MAX_SOURCES = 3;
const WARM_BUDGET_MS = 900;
const HARD_DEADLINE_MS = 2500;
const INJECTED_DIR = ".prompt-recall";
const INJECTED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Rows injected at session start (or with no embedding) — never re-inject per prompt. */
const SKIP_TYPES = new Set(["handoff_brief", "task_state", "session_summary"]);
const TRIVIAL = new Set(["y", "yes", "no", "ok", "okay", "go", "continue", "proceed", "next", "thanks", "thank you", "done", "sure"]);

export function shouldRecallPrompt(prompt: string): boolean {
  const p = prompt.trim();
  if (!p || p.startsWith("/") || p.startsWith("!")) return false;
  if (p.length < MIN_PROMPT_CHARS) return false;
  if (TRIVIAL.has(p.toLowerCase().replace(/[.!]+$/, ""))) return false;
  return true;
}

/** Collapse whitespace and cap length so a pasted log doesn't become a 5k-token embedding. */
export function cueFromPrompt(prompt: string): string {
  return prompt.replace(/\s+/g, " ").trim().slice(0, MAX_CUE_CHARS);
}

export function formatAge(iso: string | undefined, now: Date): string {
  if (!iso) return "?";
  const ms = now.getTime() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return "?";
  const d = Math.floor(ms / 86_400_000);
  if (d <= 0) return "today";
  if (d < 14) return `${d}d`;
  if (d < 60) return `${Math.floor(d / 7)}w`;
  return `${Math.floor(d / 30)}mo`;
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s;
}

/** Episodes are JSON; render situation → outcome instead of dumping the object. */
function renderContent(h: RecallHit): string {
  if (h.type === "episode") {
    try {
      const e = JSON.parse(h.content) as { situation?: string; action_taken?: string; outcome?: string; evidence?: string };
      const parts = [e.situation ?? "", e.action_taken ? `→ ${e.action_taken}` : "", e.outcome ? `(outcome: ${e.outcome}${e.evidence ? `; ${e.evidence}` : ""})` : ""];
      return truncate(parts.filter(Boolean).join(" ").replace(/\s+/g, " "), MAX_CONTENT_CHARS);
    } catch { /* fall through to raw */ }
  }
  return truncate(h.content.replace(/\s+/g, " "), MAX_CONTENT_CHARS);
}

/** Cited files let the model confirm a hit with one targeted read instead of a search. */
function renderSources(h: RecallHit): string {
  // Sources are shown inside the recall line: plain path-like strings only.
  const all = (h.sources ?? []).filter((x) => typeof x === "string" && /^[\w.\/:@-]+$/.test(x) || x === "capture:stop");
  // A captured answer is model output, not verified knowledge: say so.
  const captured = all.includes("capture:stop");
  // A captured row's files are a map of where the earlier task looked: show more of them.
  const src = all.filter((x) => x !== "capture:stop").slice(0, captured ? 6 : MAX_SOURCES);
  const label = captured ? "auto-captured answer (unverified)" : "";
  const parts = [label, src.length ? `src: ${src.join(", ")}` : ""].filter(Boolean);
  return parts.length ? ` [${parts.join("; ")}]` : "";
}

export function formatPromptRecall(repo: string, hits: RecallHit[], now: Date): string {
  const usable = hits.filter((h) => !SKIP_TYPES.has(h.type) && h.content.trim().length > 0);
  if (usable.length === 0) return "";
  const lines = usable.map((h) => `- [${h.tier} · ${h.type} · ${formatAge(h.last_reinforced ?? h.created, now)}] ${renderContent(h)}${renderSources(h)} (${h.id})`);
  return [
    `## Memory recall — ${repo} (automatic, backant-memory)`,
    "Stored knowledge for this prompt, best match first; age = last reinforced. Use the hits as a map: go straight to their cited files instead of searching, and read those files before you answer.",
    ...lines,
    "If one of these proves right, call memory_reinforce(id, 1.2, \"act-cite\"). Record new verified learnings with memory_write_ltm / memory_write_episode.",
  ].join("\n");
}

// ---- the session's latest question, for the Stop capture hook ---------------------

function promptStashPath(dir: string, sessionId: string): string {
  return join(dir, INJECTED_DIR, sessionId.replace(/[^A-Za-z0-9_-]/g, "_") + ".prompt");
}

/** Keep the latest real question of a session; the Stop hook pairs it with the answer. */
export function stashPrompt(dir: string, sessionId: string, prompt: string): void {
  try {
    mkdirSync(join(dir, INJECTED_DIR), { recursive: true });
    writeFileSync(promptStashPath(dir, sessionId), prompt);
  } catch { /* best-effort */ }
}

export function readStashedPrompt(dir: string, sessionId: string): string | null {
  try { return readFileSync(promptStashPath(dir, sessionId), "utf8"); } catch { return null; }
}

// ---- per-session injected-id memory -------------------------------------------

function injectedPath(dir: string, sessionId: string): string {
  return join(dir, INJECTED_DIR, sessionId.replace(/[^A-Za-z0-9_-]/g, "_") + ".json");
}

function readInjected(dir: string, sessionId: string): Set<string> {
  try {
    const p = injectedPath(dir, sessionId);
    if (!existsSync(p)) return new Set();
    return new Set(JSON.parse(readFileSync(p, "utf8")) as string[]);
  } catch {
    return new Set();
  }
}

/** Drop hits already injected earlier in this session — the model has seen them. */
export function filterAlreadyInjected(dir: string, sessionId: string, hits: RecallHit[]): RecallHit[] {
  const seen = readInjected(dir, sessionId);
  return hits.filter((h) => !seen.has(h.id));
}

export function rememberInjected(dir: string, sessionId: string, hits: RecallHit[]): void {
  try {
    const seen = readInjected(dir, sessionId);
    for (const h of hits) seen.add(h.id);
    const p = injectedPath(dir, sessionId);
    mkdirSync(join(dir, INJECTED_DIR), { recursive: true });
    writeFileSync(p, JSON.stringify(Array.from(seen)));
    sweepInjected(join(dir, INJECTED_DIR));
  } catch {
    /* best-effort */
  }
}

/** Compaction dropped the turns that already showed these hits. The next prompt may inject them again. */
export function forgetInjected(dir: string, sessionId: string): void {
  try { unlinkSync(injectedPath(dir, sessionId)); } catch { /* none yet */ }
}

// ---- refill after compaction --------------------------------------------------
// A short map of files this session already opened. Four is the top of the range
// that still points the model at the right place; a longer list makes it read more.

export const REFILL_MAX_FILES = 4;

function refillPath(dir: string, sessionId: string): string {
  return join(dir, INJECTED_DIR, sessionId.replace(/[^A-Za-z0-9_-]/g, "_") + ".refill");
}

/** Most recently read distinct paths, oldest first, capped. */
export function recentReads(files: string[], max = REFILL_MAX_FILES): string[] {
  const out: string[] = [];
  for (let i = files.length - 1; i >= 0 && out.length < max; i--) {
    const f = files[i];
    if (f && !out.includes(f)) out.push(f);
  }
  return out.reverse();
}

/**
 * Map wording, not an answer: compaction removed the earlier turns, so name the
 * files already found and still have the model read one before it relies on it.
 * Empty when nothing was read — there is no map to give.
 */
export function formatCompactRefill(files: string[]): string {
  const shown = recentReads(files);
  if (shown.length === 0) return "";
  return [
    "## After compaction — files already located",
    "Compaction dropped the earlier turns. These files were already found. Go straight to them instead of searching the repo, and read a file before you rely on it.",
    ...shown.map((f) => `- ${f}`),
  ].join("\n");
}

export function stashRefill(dir: string, sessionId: string, text: string): void {
  try {
    mkdirSync(join(dir, INJECTED_DIR), { recursive: true });
    writeFileSync(refillPath(dir, sessionId), text);
  } catch { /* best-effort */ }
}

/** One-shot: the next prompt or tool result consumes the map. */
export function takeRefill(dir: string, sessionId: string): string {
  try {
    const p = refillPath(dir, sessionId);
    const text = readFileSync(p, "utf8").trim();
    unlinkSync(p);
    return text;
  } catch { return ""; }
}

/** PostCompact: the model no longer has the hits it was shown, and may need the file map. */
export function noteCompaction(dir: string, sessionId: string, files: string[]): void {
  forgetInjected(dir, sessionId);
  const text = formatCompactRefill(files);
  if (text) stashRefill(dir, sessionId, text);
  else {
    try { unlinkSync(refillPath(dir, sessionId)); } catch { /* no stale map */ }
  }
}

export function isPostCompactEvent(event: string): boolean {
  return event === "PostCompact" || event === "postCompact";
}

export function isPostToolEvent(event: string): boolean {
  return event === "PostToolUse" || event === "postToolUse";
}

/** Opportunistic cleanup: session files older than the TTL are removed. */
function sweepInjected(injDir: string): void {
  try {
    const cutoff = Date.now() - INJECTED_TTL_MS;
    for (const f of readdirSync(injDir)) {
      const p = join(injDir, f);
      if (statSync(p).mtimeMs < cutoff) unlinkSync(p);
    }
  } catch { /* ignore */ }
}

// ---- hook entrypoint -----------------------------------------------------------

interface HookInput {
  session_id?: string;
  sessionId?: string;
  cwd?: string;
  prompt?: string;
  hook_event_name?: string;
  hookEventName?: string;
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}

function emit(context: string, hookEventName: string): void {
  if (!context) return;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName, additionalContext: context },
  }));
}

function sessionOf(input: HookInput): string {
  return input.session_id ?? input.sessionId ?? "unknown";
}

if (isHookEntry("prompt-recall")) {
  void (async () => {
    const deadline = setTimeout(() => process.exit(0), HARD_DEADLINE_MS);
    deadline.unref();
    let heldRefill = "";
    try {
      const input = JSON.parse((await readStdin()) || "{}") as HookInput;
      const event = input.hook_event_name ?? input.hookEventName ?? "";
      const paths = resolvePaths();
      const sessionId = sessionOf(input);
      // Compaction dropped the turns that already contained these hits and the
      // files the session opened. Remember that, and hand the map to the next
      // prompt or tool result. This path does no embedding.
      if (isPostCompactEvent(event)) {
        noteCompaction(paths.dbDir, sessionId, peekReads(paths.dbDir, sessionId));
        process.exit(0);
      }
      if (isPostToolEvent(event)) {
        emit(takeRefill(paths.dbDir, sessionId), "PostToolUse");
        process.exit(0);
      }

      const prompt = input.prompt ?? "";
      const refill = takeRefill(paths.dbDir, sessionId);
      heldRefill = refill;
      if (!shouldRecallPrompt(prompt)) {
        heldRefill = "";
        emit(refill, "UserPromptSubmit");
        process.exit(0);
      }
      const cwd = input.cwd ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
      const cue = cueFromPrompt(prompt);
      stashPrompt(paths.dbDir, sessionId, cue);
      const now = new Date();

      let hits: RecallHit[] | null = null;
      let repo = cwd;
      // Warm path: daemon /recall (bearer required — it exposes memory content).
      try {
        const token = readFileSync(paths.tokenPath, "utf8").trim();
        const url = `http://127.0.0.1:${paths.port}/recall?cwd=${encodeURIComponent(cwd)}&cue=${encodeURIComponent(cue)}&k=${K}&caller=prompt`;
        const res = await fetch(url, { signal: AbortSignal.timeout(WARM_BUDGET_MS), headers: { Authorization: `Bearer ${token}` } });
        if (res.ok) {
          const j = (await res.json()) as { repo?: string; hits?: RecallHit[] };
          hits = j.hits ?? [];
          repo = j.repo ?? repo;
        }
      } catch { /* daemon down or slow → cold path */ }

      if (hits === null) {
        const ctx = await buildMemoryContext({ workspaceCwd: cwd, embeddingModel: paths.embeddingModel, forceLocal: true, kairosHome: paths.home });
        const client = new OllamaClient({ baseUrl: paths.ollamaUrl });
        const embedder = new Embedder({ client, model: paths.embeddingModel });
        hits = await recall({ db: ctx.db, embedder, caller: "prompt", input: { cue, k: K } });
        repo = ctx.db.repo || cwd;
      }

      const fresh = filterAlreadyInjected(paths.dbDir, sessionId, hits);
      const context = [refill, formatPromptRecall(repo, fresh, now)].filter(Boolean).join("\n\n");
      if (context) {
        emit(context, "UserPromptSubmit");
        rememberInjected(paths.dbDir, sessionId, fresh);
      }
      heldRefill = "";
    } catch {
      // Recall can fail (no store, no embedder). The compaction map is still worth injecting.
      if (heldRefill) emit(heldRefill, "UserPromptSubmit");
    }
    process.exit(0);
  })();
}
