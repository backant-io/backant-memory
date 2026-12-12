import type { MemoryDb } from "../memory/libsql-db.js";
import type { Embedder } from "../ollama/embeddings.js";
import { embeddingToJson } from "../memory/embedding-util.js";
import { UNTRACKED_CYCLE_ID } from "../memory/constants.js";
import { writeStm } from "../tools/memory/write-stm.js";

/**
 * One current capture per code area. A later answer that cites overlapping
 * files (or asks a similar question about a shared file) replaces the older
 * row, so recall returns that row once instead of several copies.
 *
 * Overlap uses cited files only. The read tail is a map, and the same hub
 * files (app.py, application.js) show up in reads for neighboring areas.
 */

export const CAPTURE_MARK = "capture:stop";
export const CAPTURE_FILE_CAP = 8;
/** Cited-file Jaccard at or above this is the same area. */
export const FILE_JACCARD = 0.5;
/** Question-token Jaccard at or above this, plus one shared cited file. */
export const QUESTION_JACCARD = 0.45;
const MAX_PROMPT_CHARS = 300;
const MAX_ANSWER_CHARS = 1500;

const QUESTION_STOP = new Set([
  "the", "a", "an", "of", "to", "and", "or", "in", "on", "for", "how", "does", "do", "what",
  "when", "where", "which", "why", "is", "are", "it", "with", "that", "this", "from", "by",
  "be", "as", "if", "not", "can", "into", "about", "your", "you", "i", "we", "our", "my",
]);

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);

/** Files a capture names, in order, without the bookkeeping markers. */
export function captureFiles(sources: string[]): string[] {
  return sources.filter((s) => s !== CAPTURE_MARK && !s.startsWith("capture:"));
}

/**
 * How many leading files the answer cited. `capture:n=` is not a path, so
 * recall's path filter hides it. Absent marker: legacy rows, every file counts.
 */
export function citedFromSources(sources: string[]): string[] {
  const files = captureFiles(sources);
  const marker = sources.find((s) => s.startsWith("capture:n="));
  if (!marker) return files;
  const n = Number(marker.slice("capture:n=".length));
  if (!Number.isInteger(n) || n < 0) return files;
  return files.slice(0, Math.min(n, files.length));
}

/** Cited files when the answer named any; otherwise the whole file list. */
export function areaFiles(sources: string[]): string[] {
  const cited = citedFromSources(sources);
  return cited.length > 0 ? cited : captureFiles(sources);
}

/** `files` is cited-first. The marker records that prefix length. */
export function withCaptureMarker(files: string[], cited: string[]): string[] {
  const citedSet = new Set(cited);
  let n = 0;
  while (n < files.length && citedSet.has(files[n]!)) n++;
  return [...files, `capture:n=${n}`, CAPTURE_MARK];
}

export function questionOf(content: string): string {
  const line = content.split("\n", 1)[0] ?? "";
  return line.startsWith("Q: ") ? line.slice(3) : "";
}

export function answerOf(content: string): string {
  const i = content.indexOf("\nA: ");
  if (i >= 0) return content.slice(i + 4);
  return content.startsWith("A: ") ? content.slice(3) : content;
}

function bareQuestion(q: string): string {
  return (q.split(" | earlier:")[0] ?? q).trim();
}

function questionTokens(q: string): Set<string> {
  const out = new Set<string>();
  for (const w of bareQuestion(q).toLowerCase().match(/[a-z0-9_]+/g) ?? []) {
    if (w.length > 2 && !QUESTION_STOP.has(w)) out.add(w);
  }
  return out;
}

export function questionJaccard(a: string, b: string): number {
  const ta = questionTokens(a);
  const tb = questionTokens(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / (ta.size + tb.size - inter);
}

export function fileJaccard(aSources: string[], bSources: string[]): number {
  const A = new Set(areaFiles(aSources));
  const B = new Set(areaFiles(bSources));
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const f of A) if (B.has(f)) inter++;
  if (inter === 0) return 0;
  return inter / (A.size + B.size - inter);
}

export function sameCaptureArea(aSources: string[], bSources: string[], aContent = "", bContent = ""): boolean {
  const A = areaFiles(aSources);
  const B = areaFiles(bSources);
  if (A.length === 0 || B.length === 0) return false;
  const setB = new Set(B);
  let inter = 0;
  for (const f of A) if (setB.has(f)) inter++;
  if (inter === 0) return false;
  if (fileJaccard(aSources, bSources) >= FILE_JACCARD) return true;
  const qa = questionOf(aContent);
  const qb = questionOf(bContent);
  return qa.length > 0 && qb.length > 0 && questionJaccard(qa, qb) >= QUESTION_JACCARD;
}

/** Newest citations first, then older files, capped. One up-to-date map. */
export function mergeCaptureSources(prevSources: string[], nextSources: string[]): string[] {
  const cited: string[] = [];
  for (const f of [...citedFromSources(nextSources), ...citedFromSources(prevSources)]) {
    if (!cited.includes(f)) cited.push(f);
  }
  const reads: string[] = [];
  for (const f of [...captureFiles(nextSources), ...captureFiles(prevSources)]) {
    if (!cited.includes(f) && !reads.includes(f)) reads.push(f);
  }
  const files = [...cited, ...reads].slice(0, CAPTURE_FILE_CAP);
  const n = files.filter((f) => cited.includes(f)).length;
  return [...files, `capture:n=${n}`, CAPTURE_MARK];
}

/** Previous question chain to keep, without repeating the new question. */
function earlierTail(prevQ: string, nextBare: string): string {
  if (bareQuestion(prevQ) === nextBare) {
    const i = prevQ.indexOf(" | earlier:");
    return i >= 0 ? prevQ.slice(i) : "";
  }
  return ` | earlier: ${prevQ}`;
}

/**
 * The new answer is the row. Earlier questions stay on the Q line, clipped
 * from the oldest end, so a later prompt can still find the row in full text.
 */
export function mergeCaptureContent(prev: string, next: string): string {
  const prevQ = questionOf(prev).trim();
  const nextQ = bareQuestion(questionOf(next));
  if (!prevQ || !nextQ) return next;
  const tail = earlierTail(prevQ, nextQ);
  if (!tail) return next;
  return `Q: ${clip(nextQ + tail, MAX_PROMPT_CHARS)}\nA: ${clip(answerOf(next), MAX_ANSWER_CHARS)}`;
}

interface StoredCapture {
  id: string;
  content: string;
  sources: string;
  revision_count: number;
  created: string;
}

function parseSources(raw: string): string[] {
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];
  } catch {
    return [];
  }
}

export async function storeCapture(deps: {
  db: MemoryDb;
  embedder: Embedder;
  repo?: string;
  content: string;
  sources: string[];
  now?: () => Date;
}): Promise<{ id: string; action: "insert" | "replace"; invalidated: string[] }> {
  const now = (deps.now ?? (() => new Date()))().toISOString();
  const repo = deps.repo ?? deps.db.repo;
  const rows = await deps.db.all<StoredCapture>(
    `SELECT id, content, sources, revision_count, created
     FROM memory
     WHERE repo = ? AND tier = 'stm' AND type = 'observation' AND valid_to IS NULL
       AND instr(sources, ?) > 0`,
    [repo, CAPTURE_MARK]
  );

  const matches = rows
    .map((row) => ({ row, sources: parseSources(row.sources) }))
    .filter((m) => sameCaptureArea(deps.sources, m.sources, deps.content, m.row.content))
    .map((m) => ({ ...m, score: fileJaccard(deps.sources, m.sources) }))
    .sort((a, b) => b.score - a.score || (a.row.created < b.row.created ? 1 : -1));

  if (matches.length === 0) {
    const written = await writeStm({
      db: deps.db,
      embedder: deps.embedder,
      repo,
      now: () => new Date(now),
      input: { type: "observation", content: deps.content, sources: deps.sources },
    });
    return { id: written.id, action: "insert", invalidated: [] };
  }

  const survivor = matches[0]!;
  const rest = matches.slice(1);
  const content = mergeCaptureContent(survivor.row.content, deps.content);
  const sources = mergeCaptureSources(survivor.sources, deps.sources);
  const embedding = await deps.embedder.embed(content);
  const invalidated = rest.map((m) => m.row.id);

  const stmts: { sql: string; args: (string | number)[] }[] = [
    {
      sql: `UPDATE memory
            SET content = ?, sources = ?, last_reinforced = ?, revision_count = ?, embedding = vector32(?)
            WHERE id = ?`,
      args: [content, JSON.stringify(sources), now, Number(survivor.row.revision_count) + 1, embeddingToJson(embedding), survivor.row.id],
    },
    {
      sql: "DELETE FROM memory_fts WHERE rowid = (SELECT rowid FROM memory WHERE id = ?)",
      args: [survivor.row.id],
    },
    {
      sql: "INSERT INTO memory_fts(rowid, content) VALUES ((SELECT rowid FROM memory WHERE id = ?), ?)",
      args: [survivor.row.id, content],
    },
  ];
  for (const id of invalidated) {
    stmts.push({
      sql: "UPDATE memory SET valid_to = ? WHERE id = ? AND valid_to IS NULL",
      args: [now, id],
    });
    stmts.push({
      sql: "DELETE FROM memory_fts WHERE rowid = (SELECT rowid FROM memory WHERE id = ?)",
      args: [id],
    });
  }
  stmts.push({
    sql: `INSERT INTO memory_ops_log (cycle_id, op, args, result_summary, timestamp)
          VALUES (?, 'capture_dedupe', ?, ?, ?)`,
    args: [
      UNTRACKED_CYCLE_ID,
      JSON.stringify({ id: survivor.row.id, invalidated, content_len: content.length }),
      JSON.stringify({ id: survivor.row.id, action: "replace" }),
      now,
    ],
  });
  await deps.db.batch(stmts);
  return { id: survivor.row.id, action: "replace", invalidated };
}
