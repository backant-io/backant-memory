import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

/**
 * A captured row goes stale when the lines it cited change, not when some other
 * line in the same file does. File-level checks mark the whole row out of date
 * on any edit; that fired on about 36% of hits and sent the agent back to read
 * files whose cited lines were still the same.
 */

/** Same character set as capture's path check: a source path is shown again later. */
export const SAFE_PATH = /^[\w./-]+$/;

const FILE_RE = /(?:^|[\s`'"(\[])((?:[\w.-]+\/)*[\w.-]+\.(?:ts|tsx|js|mjs|cjs|jsx|rs|swift|py|go|rb|java|kt|md|json|toml|ya?ml|sh|sql|html|css))(?::(\d+)(?:-(\d+))?)?/g;

const MAX_SPAN_LINES = 40;
/** Every citation the parser keeps. A cap of 8 dropped real line changes on DEV. */
export const MAX_SPAN_ANCHORS = 32;
const MAX_FILE_CHARS = 1_500_000;
const HASH_LEN = 16;

export type StaleMode = "span" | "file" | "off";

export interface Citation {
  path: string;
  /** 1-based inclusive. Null when the answer named the file and no line. */
  start: number | null;
  end: number | null;
}

export function staleModeFromEnv(env: NodeJS.ProcessEnv = process.env): StaleMode {
  const m = env.BACKANT_STALE_MODE;
  if (m === "file" || m === "off" || m === "span") return m;
  return "span";
}

/** File paths an answer cites, with line ranges when it gave them. */
export function citedSpans(answer: string): Citation[] {
  const out: Citation[] = [];
  const seen = new Set<string>();
  for (const m of answer.matchAll(FILE_RE)) {
    const path = m[1]!;
    const start = m[2] ? Number(m[2]) : null;
    let end = m[3] ? Number(m[3]) : start;
    if (start != null && (end == null || end < start)) end = start;
    const key = `${path}:${start ?? ""}:${end ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ path, start, end });
    if (out.length >= 32) break;
  }
  return out;
}

function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function digest(body: string): string {
  return createHash("sha256").update(body).digest("hex").slice(0, HASH_LEN);
}

/** Hash of the cited lines, or null when the range is missing or too wide to be a citation. */
export function lineHash(text: string, start: number, end: number): string | null {
  if (start < 1 || end < start || end - start + 1 > MAX_SPAN_LINES) return null;
  const lines = splitLines(text);
  if (end > lines.length) return null;
  const body = lines.slice(start - 1, end).map((l) => l.trimEnd()).join("\n");
  return digest(body);
}

/** Hash of the whole file bytes. The file-level baseline, not the shipped check. */
export function fileHash(text: string): string {
  return digest(text);
}

function windowHash(lines: string[], i0: number, n: number): string {
  return digest(lines.slice(i0, i0 + n).map((l) => l.trimEnd()).join("\n"));
}

/**
 * True when the cited text is still in the file. The original line numbers are
 * tried first; a same-sized window elsewhere still counts, so an insertion
 * above the citation does not mark the row stale.
 */
export function spanPresent(text: string, start: number, end: number, hash: string): boolean {
  const n = end - start + 1;
  if (n < 1 || n > MAX_SPAN_LINES) return false;
  const lines = splitLines(text);
  const at = start - 1;
  if (text.length > MAX_FILE_CHARS) {
    return at >= 0 && at + n <= lines.length && windowHash(lines, at, n) === hash;
  }
  if (at >= 0 && at + n <= lines.length && windowHash(lines, at, n) === hash) return true;
  for (let i = 0; i + n <= lines.length; i++) {
    if (i !== at && windowHash(lines, i, n) === hash) return true;
  }
  return false;
}

export function formatSpanSource(path: string, start: number, end: number, hash: string): string {
  return `span:${path}:${start}-${end}:${hash}`;
}

export function formatBlobSource(path: string, hash: string): string {
  return `blob:${path}:${hash}`;
}

const SPAN_SRC = /^span:([\w./-]+):(\d+)-(\d+):([0-9a-f]{8,64})$/;
const BLOB_SRC = /^blob:([\w./-]+):([0-9a-f]{8,64})$/;

export function parseSpanSource(s: string): { path: string; start: number; end: number; hash: string } | null {
  const m = SPAN_SRC.exec(s);
  if (!m || !SAFE_PATH.test(m[1]!)) return null;
  return { path: m[1]!, start: Number(m[2]), end: Number(m[3]), hash: m[4]! };
}

export function parseBlobSource(s: string): { path: string; hash: string } | null {
  const m = BLOB_SRC.exec(s);
  if (!m || !SAFE_PATH.test(m[1]!)) return null;
  return { path: m[1]!, hash: m[2]! };
}

/**
 * Anchors stored next to the capture's file list. `paths` is that list
 * (including `capture:stop`). Span anchors come only from cited line ranges;
 * blob anchors are the whole-file baseline a file-mode recall can still use.
 */
export function anchorSources(answer: string, files: ReadonlyMap<string, string>, paths: readonly string[]): string[] {
  const out: string[] = [];
  let spans = 0;
  for (const c of citedSpans(answer)) {
    if (c.start == null || c.end == null) continue;
    if (!paths.includes(c.path)) continue;
    const text = files.get(c.path);
    if (text == null) continue;
    const hash = lineHash(text, c.start, c.end);
    if (!hash) continue;
    const src = formatSpanSource(c.path, c.start, c.end, hash);
    if (!out.includes(src)) out.push(src);
    spans++;
    if (spans >= MAX_SPAN_ANCHORS) break;
  }
  for (const p of paths) {
    if (p === "capture:stop" || !SAFE_PATH.test(p)) continue;
    const text = files.get(p);
    if (text == null) continue;
    out.push(formatBlobSource(p, fileHash(text)));
  }
  return out;
}

function dedupe(xs: string[]): string[] {
  const out: string[] = [];
  for (const x of xs) if (!out.includes(x)) out.push(x);
  return out;
}

/** Labels to show when this row's anchors no longer match `files`. Missing file = stale. */
export function staleLabels(sources: readonly string[], files: ReadonlyMap<string, string | null>, mode: StaleMode): string[] {
  if (mode === "off") return [];
  if (mode === "file") {
    const labels: string[] = [];
    for (const s of sources) {
      const b = parseBlobSource(s);
      if (!b) continue;
      const text = files.get(b.path);
      if (text == null || fileHash(text) !== b.hash) labels.push(b.path);
    }
    return dedupe(labels);
  }
  const labels: string[] = [];
  for (const s of sources) {
    const sp = parseSpanSource(s);
    if (!sp) continue;
    const text = files.get(sp.path);
    if (text == null || !spanPresent(text, sp.start, sp.end, sp.hash)) labels.push(`${sp.path}:${sp.start}-${sp.end}`);
  }
  return dedupe(labels);
}

/** Repo-relative text file, or null when the path is unsafe, missing, or binary. */
export function readRepoText(cwd: string, rel: string): string | null {
  if (!SAFE_PATH.test(rel) || rel.split("/").includes("..")) return null;
  const root = resolve(cwd);
  const abs = resolve(root, rel);
  const back = relative(root, abs);
  if (!back || back.startsWith("..") || isAbsolute(back)) return null;
  try {
    const buf = readFileSync(abs);
    if (buf.includes(0)) return null;
    return buf.toString("utf8");
  } catch {
    return null;
  }
}

export function applyStaleness<T extends { sources?: string[] }>(cwd: string, hits: T[], mode: StaleMode = staleModeFromEnv()): T[] {
  if (mode === "off" || hits.length === 0) return hits;
  const cache = new Map<string, string | null>();
  const need = new Set<string>();
  for (const h of hits) for (const s of h.sources ?? []) {
    const sp = mode === "span" ? parseSpanSource(s) : null;
    const b = mode === "file" ? parseBlobSource(s) : null;
    if (sp) need.add(sp.path);
    if (b) need.add(b.path);
  }
  for (const p of need) cache.set(p, readRepoText(cwd, p));
  return hits.map((h) => {
    const labels = staleLabels(h.sources ?? [], cache, mode).slice(0, 4);
    if (labels.length === 0) return h;
    return { ...h, sources: [...(h.sources ?? []), ...labels.map((l) => `stale:${l}`)] };
  });
}
