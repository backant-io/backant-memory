import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

/**
 * A captured answer cites code. An anchor keeps a hash of the cited lines, so
 * recall can tell that the code changed after the row was written. The check
 * reads the working tree only: no git call and no dates, so a rebase, a branch
 * change and a folder without git all give the correct result.
 *
 * Anchor, kept in `sources`: "at:<path>" (the file was there), or
 * "at:<path>:<start>-<end>:<copies>:<hash>" (these lines were there).
 */
const ANCHOR = /^at:(?!\/|\S*\.\.)([\w./-]+)(?::(\d+)-(\d+):(\d+):(\d+\.[0-9a-f]{12}))?$/;
const MAX_ANCHORS = 32;
const MAX_FILE_BYTES = 2_000_000;
/** A longer range is a pointer to a file, not to lines: only "the file is there" is checked. */
const MAX_RANGE = 200;
/** The prompt hook has a hard deadline: after this time the other rows stay unchecked. */
const BUDGET_MS = 150;
/** The capture worker is detached, but it must end. */
const CAPTURE_BUDGET_MS = 2000;

export interface Citation { path: string; start?: number; end?: number }

/** Indentation is not content: a new indent level is not a change. */
const splitLines = (text: string) => text.split("\n").map((l) => l.trim());

/** Length of the first line, then the hash of the range. The length finds candidates without a hash of each line. */
const hashAt = (lines: string[], i: number, n: number) =>
  `${lines[i]!.length}.${createHash("sha1").update(lines.slice(i, i + n).join("\n")).digest("hex").slice(0, 12)}`;

/** How many times the range is in the file. Infinity (no flag) when the time is over before the end. */
function copies(lines: string[], n: number, hash: string, stop: number): number {
  const len = parseInt(hash, 10);
  let c = 0;
  for (let i = 0; i + n <= lines.length; i++) {
    if (lines[i]!.length !== len) continue;
    if (Date.now() > stop) return Infinity;
    if (hashAt(lines, i, n) === hash) c++;
  }
  return c;
}

/** The folder that holds .git (a folder, or a file in a worktree), or cwd when there is none. */
export function treeRoot(cwd: string): string {
  for (let d = resolve(cwd); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
    if (dirname(d) === d) return resolve(cwd);
  }
}

const isFile = (p: string) => { try { return statSync(p).isFile(); } catch { return false; } };

/** Lines of a file, "gone", or null when it cannot be checked. */
function load(abs: string): string[] | "gone" | null {
  try {
    const st = statSync(abs);
    if (!st.isFile()) return "gone";
    return st.size > MAX_FILE_BYTES ? null : splitLines(readFileSync(abs, "utf8"));
  } catch (e) {
    return ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "") ? "gone" : null;
  }
}

/** Anchors for the places an answer cites. `files` are the files the row shows. */
export function anchors(cwd: string, cited: Citation[], files: string[], budgetMs = CAPTURE_BUDGET_MS): string[] {
  const stop = Date.now() + budgetMs;
  const root = treeRoot(cwd);
  const out = new Set<string>();
  const cache = new Map<string, ReturnType<typeof load>>();
  for (const c of [...cited, ...files.map((path): Citation => ({ path }))]) {
    // An answer can shorten a path: "mail.ts:12" for "src/mail.ts", which the row also has.
    const long = files.find((f) => f.endsWith("/" + c.path));
    const abs = [resolve(cwd, c.path), resolve(root, c.path), ...(long ? [resolve(cwd, long)] : [])].find(isFile);
    const rel = abs && relative(root, abs);
    if (!abs || !rel || rel.startsWith("..") || isAbsolute(rel) || !ANCHOR.test(`at:${rel}`)) continue;
    const n = (c.end ?? c.start ?? 0) - (c.start ?? 0) + 1;
    if (c.start == null || n > MAX_RANGE) { out.add(`at:${rel}`); continue; }
    if (!cache.has(abs)) cache.set(abs, load(abs));
    const lines = cache.get(abs);
    if (!Array.isArray(lines) || c.start < 1 || n < 1 || c.start - 1 + n > lines.length) continue;
    const hash = hashAt(lines, c.start - 1, n);
    const count = copies(lines, n, hash, stop);
    out.add(count === Infinity ? `at:${rel}` : `at:${rel}:${c.start}-${c.start + n - 1}:${count}:${hash}`);
    if (out.size >= MAX_ANCHORS) break;
  }
  return [...out];
}

/**
 * Take the anchors out of each hit and add `changed`: the cited places whose
 * text is not there any more. Lines that only moved are not a change.
 */
export function checkStale<T extends { sources: string[] }>(cwd: string, hits: T[], budgetMs = BUDGET_MS): (T & { changed?: string[] })[] {
  const stop = Date.now() + budgetMs;
  const cache = new Map<string, ReturnType<typeof load>>();
  let root: string | undefined;
  return hits.map((h) => {
    const marks = (h.sources ?? []).map((s) => ANCHOR.exec(s)).filter((m) => m !== null);
    if (marks.length === 0) return h;
    const lost = new Map<string, string[]>(); // path to the changed lines, or none for a file that is gone
    for (const [, path, start, end, count, hash] of marks) {
      if (Date.now() > stop) break;
      const abs = resolve((root ??= treeRoot(cwd)), path!);
      if (!cache.has(abs)) cache.set(abs, load(abs));
      const lines = cache.get(abs);
      if (lines === "gone") lost.set(path!, []);
      if (!Array.isArray(lines) || !hash) continue;
      const at = Number(start) - 1;
      const n = Number(end) - at;
      if (n < 1 || n > MAX_RANGE || at < 0) continue;
      if (at + n <= lines.length && hashAt(lines, at, n) === hash) continue;
      // Fewer copies than before: the cited copy is the one that changed.
      if (copies(lines, n, hash, stop) < Number(count)) lost.set(path!, [...(lost.get(path!) ?? []), n > 1 ? `${start}-${end}` : start!]);
    }
    const sources = h.sources.filter((s) => !ANCHOR.test(s));
    const changed = [...lost].map(([path, at]) => (at.length ? `${path}:${at.slice(0, 3).join(",")}` : `${path} (gone)`));
    return changed.length ? { ...h, sources, changed } : { ...h, sources };
  });
}
