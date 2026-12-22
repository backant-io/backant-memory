import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * The fixed part of a Claude Code context: system prompt, tools and session-start
 * text. A compaction cannot remove it. When it fills most of the window, the
 * session compacts again after a few calls (2026-12-14: 407 tools, about 350K
 * tokens, 169 compactions in one session).
 *
 * Reads the transcript only. Nothing here goes into the context of the model.
 */

/** The 407 tools had 1.19M characters and took about 350K tokens. Simple text has
 *  more characters for each token: contextLoad limits the estimate with real calls. */
const CHARS_PER_TOKEN = 3.4;
/** Real sessions, 14 days: with this limit and a fixed part of half the context or
 *  more, only the looping session matches. Shorter gaps alone also match normal work. */
const LOOP_MAX_CALLS = 20;
const NEWEST_SESSIONS = 10;
/** The best window in money in the replay of real sessions: see setCompactWindow. */
const BEST_WINDOW = 250_000;
const LARGE_WINDOW = 300_000;
const READ_MAX_BYTES = 32 * 1024 * 1024;

export interface ContextLoad {
  /** Context tokens of the first and of the latest call. */
  firstCall: number;
  lastCall: number;
  /** Tool definitions in the latest prompt. */
  tools: number;
  toolTokens: number;
  /** Tools and system prompt. */
  fixedTokens: number;
  /** Calls between two compactions, oldest first. The last one ends now. */
  gaps: number[];
}

/** Pure: fold transcript lines of one session. */
export function contextLoad(lines: Iterable<string>): ContextLoad {
  const load: ContextLoad = { firstCall: 0, lastCall: 0, tools: 0, toolTokens: 0, fixedTokens: 0, gaps: [] };
  let calls = 0;
  let compacted = false;
  let smallest = Infinity; // the smallest call since the tool list grew: it holds the full fixed part
  let lastId: string | undefined;
  for (const raw of lines) {
    if (!/"compact_boundary"|"prompt_snapshot"|"usage"/.test(raw)) continue;
    let o: any;
    try { o = JSON.parse(raw); } catch { continue; }
    if (o.isSidechain) continue;
    if (o.subtype === "compact_boundary") {
      if (compacted) load.gaps.push(calls);
      compacted = true;
      calls = 0;
    } else if (o.attachment?.type === "prompt_snapshot" && Array.isArray(o.attachment.tools)) {
      const { tools, systemPrompt } = o.attachment;
      const toolTokens = Math.round(JSON.stringify(tools).length / CHARS_PER_TOKEN);
      if (toolTokens > load.toolTokens) smallest = Infinity;
      load.tools = tools.length;
      load.toolTokens = toolTokens;
      load.fixedTokens = load.toolTokens + Math.round([systemPrompt ?? ""].flat().join("").length / CHARS_PER_TOKEN);
    } else if (o.type === "assistant" && o.message?.id !== lastId) {
      // One call writes one line for each part of its answer.
      const u = o.message?.usage ?? {};
      const tokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      if (!tokens) continue;
      lastId = o.message.id;
      calls++;
      load.firstCall ||= tokens;
      load.lastCall = tokens;
      smallest = Math.min(smallest, tokens);
    }
  }
  load.toolTokens = Math.min(load.toolTokens, smallest);
  load.fixedTokens = Math.min(load.fixedTokens, smallest);
  if (compacted) load.gaps.push(calls);
  return load;
}

const k = (tokens: number) => `${Math.round(tokens / 1000)}K`;
const toolText = (t: { tools: number; toolTokens: number }) => (t.tools ? `${t.tools} tools with about ${k(t.toolTokens)} tokens` : "tool list not in the transcript");
/** The best window, or a larger one when the fixed part needs it. */
const adviceWindow = (fixed: number) => Math.max(BEST_WINDOW, Math.ceil((2 * fixed) / 10_000) * 10_000);

/** One sentence for the user at the first compaction of a loop, else "". */
export function loopWarning(load: ContextLoad): string {
  const [before, now] = [load.gaps.at(-2), load.gaps.at(-1)];
  if (now === undefined || now >= LOOP_MAX_CALLS) return "";
  if (before !== undefined && before < LOOP_MAX_CALLS) return ""; // said before
  if (load.fixedTokens < load.lastCall / 2) return "";
  return `backant-memory: this session compacts again after ${now} call${now === 1 ? "" : "s"}, because ${load.tools} tools (about ${k(load.toolTokens)} tokens) stay in the context: switch off MCP servers that you do not use, or set autoCompactWindow to ${adviceWindow(load.fixedTokens)} or more.`;
}

/** The last bytes of a file as whole lines: a long session has hundreds of MB. */
export function readTail(path: string, maxBytes = READ_MAX_BYTES): string[] {
  const { size } = statSync(path);
  return readPart(path, Math.max(0, size - maxBytes), size, size > maxBytes, false);
}

function readPart(path: string, from: number, to: number, cutFirst: boolean, cutLast: boolean): string[] {
  const buf = Buffer.alloc(to - from);
  const fd = openSync(path, "r");
  let n = 0;
  try { n = readSync(fd, buf, 0, buf.length, from); } finally { closeSync(fd); }
  const lines = buf.toString("utf8", 0, n).split("\n");
  return lines.slice(cutFirst ? 1 : 0, cutLast ? -1 : undefined);
}

export interface RecentLoad {
  sessions: number;
  firstCallP50: number;
  tools: number;
  toolTokens: number;
  /** What a compaction cannot remove: the larger of the first call and the newest tool list. */
  fixedTokens: number;
}

/** Fixed part of the newest interactive sessions, or null when there is none. */
export function recentLoad(projectsDir: string, max = NEWEST_SESSIONS): RecentLoad | null {
  const files: Array<{ path: string; mtime: number; size: number }> = [];
  try {
    for (const dir of readdirSync(projectsDir)) {
      let names: string[] = [];
      try { names = readdirSync(join(projectsDir, dir)).filter((f) => f.endsWith(".jsonl")); } catch { continue; }
      for (const f of names) {
        const path = join(projectsDir, dir, f);
        try { const s = statSync(path); files.push({ path, mtime: s.mtimeMs, size: s.size }); } catch { /* removed */ }
      }
    }
  } catch { return null; }
  files.sort((a, b) => b.mtime - a.mtime);
  const firsts: number[] = [];
  let newest: ContextLoad | undefined;
  for (const { path, size } of files) {
    if (firsts.length >= max) break;
    try {
      const headBytes = 4 * 1024 * 1024;
      const head = readPart(path, 0, Math.min(size, headBytes), false, size > headBytes);
      // Agents (`claude -p`, the SDK) start with other tools than the user's sessions.
      if (/"entrypoint":"sdk/.test(head.find((l) => l.includes('"entrypoint"')) ?? "")) continue;
      const load = contextLoad(head);
      if (!load.firstCall) continue;
      firsts.push(load.firstCall);
      // Tools can load after the start: take the latest list of the newest session.
      if (!newest) { const tail = contextLoad(readTail(path)); newest = tail.tools ? tail : load; }
    } catch { /* unreadable */ }
  }
  if (!newest) return null;
  const firstCallP50 = firsts.sort((a, b) => a - b)[firsts.length >> 1]!;
  return { sessions: firsts.length, firstCallP50, tools: newest.tools, toolTokens: newest.toolTokens, fixedTokens: Math.max(firstCallP50, newest.fixedTokens) };
}

/** One line for `doctor`. */
export function contextLine(load: RecentLoad, window: number | undefined): string {
  const tooSmall = window !== undefined && load.fixedTokens > window / 2;
  const large = window === undefined || window > LARGE_WINDOW;
  return `${tooSmall ? "WARN" : "INFO"}  fixed context: first call ${k(load.firstCallP50)} tokens (p50 of the newest ${load.sessions} sessions), ${toolText(load)}; autoCompactWindow ${window ?? "not set"}`
    + (tooSmall ? `. The fixed part is more than half of the window, so sessions compact too often: switch off MCP servers that you do not use, or set the window to ${adviceWindow(load.fixedTokens)}` : large ? `. Advice: ${adviceWindow(load.fixedTokens)}, for fewer tokens` : "");
}

/** Stop a window that would make the session compact again and again. */
export function assertWindowFits(tokens: number, load: RecentLoad | null): void {
  if (!load || tokens >= 2 * load.fixedTokens) return;
  throw new Error(`--compact-window ${tokens} is too small: your sessions have a fixed part of about ${k(load.fixedTokens)} tokens (${toolText(load)}) that a compaction cannot remove. Use ${adviceWindow(load.fixedTokens)}, or switch off MCP servers that you do not use.`);
}
