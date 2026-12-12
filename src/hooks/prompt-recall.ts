import { isHookEntry } from "./is-entry.js";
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
// Best hit keeps a full answer. Durable rows average ~770 chars (2026-12-11); 280 cut most answers off.
const MAX_CONTENT_CHARS = 900;
// Weaker hits share one pool, split by score. Four full rows were ~3.6k chars per prompt.
const REST_POOL_CHARS = 420;
const REST_MIN_CHARS = 140;
const REST_MAX_CHARS = 280;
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

/**
 * Characters of body text per hit, best hit first. The top hit always gets
 * MAX_CONTENT_CHARS. Every other hit takes a share of REST_POOL_CHARS in
 * proportion to its score (an even split when scores are missing or zero),
 * clamped to [REST_MIN_CHARS, REST_MAX_CHARS]. Cited files are rendered
 * outside this budget, so a short hit still names where to read.
 */
export function contentBudgets(hits: { score: number }[]): number[] {
  if (hits.length === 0) return [];
  const budgets = [MAX_CONTENT_CHARS];
  const rest = hits.slice(1);
  if (rest.length === 0) return budgets;
  const weights = rest.map((h) => (Number.isFinite(h.score) && h.score > 0 ? h.score : 0));
  const sum = weights.reduce((a, b) => a + b, 0);
  const shares = sum > 0 ? weights.map((w) => w / sum) : rest.map(() => 1 / rest.length);
  for (const share of shares) {
    const raw = Math.round(REST_POOL_CHARS * share);
    budgets.push(Math.min(REST_MAX_CHARS, Math.max(REST_MIN_CHARS, raw)));
  }
  return budgets;
}

/** Highest score first. Ties keep input order so equal matches do not shuffle. */
function orderByScore(hits: RecallHit[]): RecallHit[] {
  return hits
    .map((h, i) => ({ h, i }))
    .sort((a, b) => (b.h.score - a.h.score) || (a.i - b.i))
    .map((x) => x.h);
}

/** Episodes are JSON; render situation → outcome instead of dumping the object. */
function renderContent(h: RecallHit, maxChars: number): string {
  if (h.type === "episode") {
    try {
      const e = JSON.parse(h.content) as { situation?: string; action_taken?: string; outcome?: string; evidence?: string };
      const parts = [e.situation ?? "", e.action_taken ? `→ ${e.action_taken}` : "", e.outcome ? `(outcome: ${e.outcome}${e.evidence ? `; ${e.evidence}` : ""})` : ""];
      return truncate(parts.filter(Boolean).join(" ").replace(/\s+/g, " "), maxChars);
    } catch { /* fall through to raw */ }
  }
  return truncate(h.content.replace(/\s+/g, " "), maxChars);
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
  const usable = orderByScore(hits.filter((h) => !SKIP_TYPES.has(h.type) && h.content.trim().length > 0));
  if (usable.length === 0) return "";
  const budgets = contentBudgets(usable);
  const lines = usable.map((h, i) => `- [${h.tier} · ${h.type} · ${formatAge(h.last_reinforced ?? h.created, now)}] ${renderContent(h, budgets[i] ?? MAX_CONTENT_CHARS)}${renderSources(h)} (${h.id})`);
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
  cwd?: string;
  prompt?: string;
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

function emit(context: string): void {
  if (!context) return;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: context },
  }));
}

if (isHookEntry("prompt-recall")) {
  void (async () => {
    const deadline = setTimeout(() => process.exit(0), HARD_DEADLINE_MS);
    deadline.unref();
    try {
      const input = JSON.parse((await readStdin()) || "{}") as HookInput;
      const prompt = input.prompt ?? "";
      if (!shouldRecallPrompt(prompt)) process.exit(0);
      const cwd = input.cwd ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
      const sessionId = input.session_id ?? "unknown";
      const cue = cueFromPrompt(prompt);
      const paths = resolvePaths();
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
      const context = formatPromptRecall(repo, fresh, now);
      if (context) {
        emit(context);
        rememberInjected(paths.dbDir, sessionId, fresh);
      }
    } catch {
      /* never block a prompt */
    }
    process.exit(0);
  })();
}
