/**
 * Flag-rate measurement for line-range staleness vs a whole-file hash.
 *
 * Citations are the evidence lines of eval/tasks/public-dev.jsonl (the lines a
 * correct answer depends on). Anchors are taken at the pinned commit. A later
 * tree is either that pin N first-parent commits earlier (real edits between
 * the two trees) or a synthetic edit of the pinned file. One hit = one task.
 *
 *   node --experimental-strip-types eval/staleness/drift.ts
 *
 * Writes a JSON report to stdout. Does not change the eval scorer or tasks.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { MAX_SPAN_ANCHORS, fileHash, lineHash, staleLabels } from "../../src/memory/staleness.ts";

const REPOS: Record<string, { dir: string; sha: string }> = {
  flask: { dir: "/tmp/staleness-repos/flask", sha: "49943b5a94413a530761350f04e896f76e8d620e" },
  express: { dir: "/tmp/staleness-repos/express", sha: "43fca52d28a422c8be48fd489cbd4f2d6152bab6" },
  ripgrep: { dir: "/tmp/staleness-repos/ripgrep", sha: "3e85c6c148fdce38a99ceeb9d2780dc7b03b4a4f" },
  cobra: { dir: "/tmp/staleness-repos/cobra", sha: "27be41434d8149d6d08273b751ec070ad9bf6479" },
};

const DISTANCES = [1, 5, 10, 20, 40, 80];

interface Ev { path: string; line: number }
interface Task { id: string; repo: string; evidence: Ev[] }

function git(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

const blobCache = new Map<string, string | null>();
function fileAt(dir: string, rev: string, path: string): string | null {
  const key = `${dir}\0${rev}\0${path}`;
  if (blobCache.has(key)) return blobCache.get(key)!;
  let text: string | null = null;
  try { text = git(dir, ["show", `${rev}:${path}`]); } catch { text = null; }
  blobCache.set(key, text);
  return text;
}

function loadTasks(): Task[] {
  const out: Task[] = [];
  for (const line of readFileSync("eval/tasks/public-dev.jsonl", "utf8").split("\n")) {
    if (!line.trim()) continue;
    const t = JSON.parse(line) as { id: string; repo_dir: string; evidence: string[] };
    const evidence: Ev[] = [];
    for (const e of t.evidence) {
      const m = /^(.+):(\d+)$/.exec(e);
      if (!m) continue;
      evidence.push({ path: m[1]!, line: Number(m[2]) });
    }
    out.push({ id: t.id, repo: t.repo_dir, evidence });
  }
  return out;
}

function anchorsAt(dir: string, rev: string, evidence: Ev[]): { sources: string[]; files: Map<string, string>; dupLines: number; lines: number } {
  const files = new Map<string, string>();
  for (const e of evidence) {
    if (files.has(e.path)) continue;
    const text = fileAt(dir, rev, e.path);
    if (text != null) files.set(e.path, text);
  }
  const sources: string[] = [];
  let dupLines = 0;
  let lines = 0;
  for (const e of evidence) {
    const text = files.get(e.path);
    if (text == null) continue;
    const hash = lineHash(text, e.line, e.line);
    if (!hash) continue;
    lines++;
    const body = splitLines(text).map((l) => l.trimEnd());
    const cited = body[e.line - 1];
    if (cited != null && body.filter((l) => l === cited).length > 1) dupLines++;
    sources.push(`span:${e.path}:${e.line}-${e.line}:${hash}`);
  }
  for (const [p, text] of files) sources.push(`blob:${p}:${fileHash(text)}`);
  return { sources, files, dupLines, lines };
}

function flags(sources: string[], files: Map<string, string | null>, mode: "span" | "file"): boolean {
  return staleLabels(sources, files, mode).length > 0;
}

/** Blob anchors stay. Span anchors follow the capture cap. */
function capSpans(sources: string[], n: number): string[] {
  let kept = 0;
  const out: string[] = [];
  for (const s of sources) {
    if (s.startsWith("span:")) {
      if (kept >= n) continue;
      kept++;
    }
    out.push(s);
  }
  return out;
}

function filesAt(dir: string, rev: string, paths: string[]): Map<string, string | null> {
  const m = new Map<string, string | null>();
  for (const p of paths) m.set(p, fileAt(dir, rev, p));
  return m;
}

/** Edit every evidence file without touching cited lines. Null when no such line exists. */
function unrelated(text: string, cited: Set<number>): string | null {
  const lines = splitLines(text);
  for (let i = 0; i < lines.length; i++) {
    if (cited.has(i + 1)) continue;
    if (!lines[i]!.trim()) continue;
    lines[i] = `${lines[i]} /*drift*/`;
    return lines.join("\n") + "\n";
  }
  return null;
}

function shifted(text: string): string {
  return `\n${text.endsWith("\n") ? text : text + "\n"}`;
}

function citedEdited(text: string, cited: Set<number>): string {
  const lines = splitLines(text);
  for (const n of cited) {
    const i = n - 1;
    if (i < 0 || i >= lines.length) continue;
    lines[i] = `DRIFT ${lines[i]}`;
  }
  return lines.join("\n") + "\n";
}

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

/** Same LCG as eval/run.mjs so a rate interval is reproducible. */
function bootstrapCI(xs: number[], n = 4000): [number, number] {
  let seed = 42;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const vals = Array.from({ length: n }, () => mean(Array.from({ length: xs.length }, () => xs[Math.floor(rnd() * xs.length)]!))).sort((a, b) => a - b);
  return [vals[Math.floor(0.025 * n)]!, vals[Math.floor(0.975 * n)]!];
}

function rate(rows: { file: boolean; span: boolean }[]) {
  const file = rows.map((r) => (r.file ? 1 : 0));
  const span = rows.map((r) => (r.span ? 1 : 0));
  const [flo, fhi] = bootstrapCI(file);
  const [slo, shi] = bootstrapCI(span);
  return {
    n: rows.length,
    file: mean(file),
    file_ci: [flo, fhi],
    span: mean(span),
    span_ci: [slo, shi],
    span_also_when_file: file.some(Boolean) ? mean(rows.filter((r) => r.file).map((r) => (r.span ? 1 : 0))) : null,
  };
}

function revAt(dir: string, sha: string, n: number): string | null {
  try { return git(dir, ["rev-parse", `${sha}~${n}`]).trim(); } catch { return null; }
}

const tasks = loadTasks();
for (const [name, r] of Object.entries(REPOS)) {
  const head = git(r.dir, ["rev-parse", "HEAD"]).trim();
  if (!head.startsWith(r.sha)) throw new Error(`${name} HEAD ${head} is not pin ${r.sha}`);
}

interface Hit {
  id: string;
  repo: string;
  sources: string[];
  paths: string[];
  dupLines: number;
  lines: number;
  evidence: Ev[];
}

const hits: Hit[] = [];
for (const t of tasks) {
  const repo = REPOS[t.repo]!;
  const a = anchorsAt(repo.dir, repo.sha, t.evidence);
  hits.push({ id: t.id, repo: t.repo, sources: a.sources, paths: [...a.files.keys()], dupLines: a.dupLines, lines: a.lines, evidence: t.evidence });
}

const dupLines = hits.reduce((s, h) => s + h.dupLines, 0);
const anchoredLines = hits.reduce((s, h) => s + h.lines, 0);

function compare(filesFor: (h: Hit) => Map<string, string | null> | null): { file: boolean; span: boolean }[] {
  const rows: { file: boolean; span: boolean }[] = [];
  for (const h of hits) {
    const files = filesFor(h);
    if (!files) continue;
    rows.push({ file: flags(h.sources, files, "file"), span: flags(h.sources, files, "span") });
  }
  return rows;
}

const history: Record<string, ReturnType<typeof rate>> = {};
const historyCap8: Record<string, ReturnType<typeof rate>> = {};
const historyProduct: Record<string, ReturnType<typeof rate>> = {};
for (const n of DISTANCES) {
  const filesFor = (h: Hit) => {
    const repo = REPOS[h.repo]!;
    const rev = revAt(repo.dir, repo.sha, n);
    if (!rev) return null;
    return filesAt(repo.dir, rev, h.paths);
  };
  history[`pin~${n}`] = rate(compare(filesFor));
  const atCap = (nCap: number) => hits.flatMap((h) => {
    const files = filesFor(h);
    if (!files) return [];
    const sources = capSpans(h.sources, nCap);
    return [{ file: flags(sources, files, "file"), span: flags(sources, files, "span") }];
  });
  historyCap8[`pin~${n}`] = rate(atCap(8));
  historyProduct[`pin~${n}`] = rate(atCap(MAX_SPAN_ANCHORS));
}

function synth(edit: "unrelated" | "shift" | "cited") {
  return compare((h) => {
    const repo = REPOS[h.repo]!;
    const citedByPath = new Map<string, Set<number>>();
    for (const e of h.evidence) {
      if (!citedByPath.has(e.path)) citedByPath.set(e.path, new Set());
      citedByPath.get(e.path)!.add(e.line);
    }
    const files = new Map<string, string | null>();
    let changed = false;
    for (const p of h.paths) {
      const text = fileAt(repo.dir, repo.sha, p);
      if (text == null) { files.set(p, null); continue; }
      const cited = citedByPath.get(p) ?? new Set<number>();
      if (edit === "unrelated") {
        const next = unrelated(text, cited);
        files.set(p, next ?? text);
        if (next) changed = true;
      } else if (edit === "shift") {
        files.set(p, shifted(text));
        changed = true;
      } else {
        files.set(p, citedEdited(text, cited));
        changed = true;
      }
    }
    return changed ? files : null;
  });
}

const synthetic = {
  unrelated_line: rate(synth("unrelated")),
  insert_above: rate(synth("shift")),
  cited_line: rate(synth("cited")),
};

// Edit only lines past the shipped cap. Round 1's cap was 8.
let capMiss = 0;
let capTasks = 0;
for (const h of hits) {
  const spanSrc = h.sources.filter((s) => s.startsWith("span:"));
  if (spanSrc.length <= MAX_SPAN_ANCHORS) continue;
  capTasks++;
  const dropped = spanSrc.slice(MAX_SPAN_ANCHORS);
  const citedByPath = new Map<string, Set<number>>();
  for (const s of dropped) {
    const m = /^span:([\w./-]+):(\d+)-\d+:/.exec(s);
    if (!m) continue;
    if (!citedByPath.has(m[1]!)) citedByPath.set(m[1]!, new Set());
    citedByPath.get(m[1]!)!.add(Number(m[2]));
  }
  const repo = REPOS[h.repo]!;
  const files = new Map<string, string | null>();
  for (const p of h.paths) {
    const text = fileAt(repo.dir, repo.sha, p);
    const cited = citedByPath.get(p);
    files.set(p, text == null || !cited ? text : citedEdited(text, cited));
  }
  const full = staleLabels(spanSrc, files, "span").length > 0;
  const capped = staleLabels(spanSrc.slice(0, MAX_SPAN_ANCHORS), files, "span").length > 0;
  if (full && !capped) capMiss++;
}

const report = {
  tasks: hits.length,
  anchored_lines: anchoredLines,
  duplicate_line_texts: dupLines,
  duplicate_line_rate: anchoredLines ? dupLines / anchoredLines : null,
  span_anchor_cap: MAX_SPAN_ANCHORS,
  tasks_over_8: hits.filter((h) => h.sources.filter((s) => s.startsWith("span:")).length > 8).length,
  tasks_over_cap: capTasks,
  cap_would_miss_task_when_only_later_lines_change: capMiss,
  history,
  history_cap8: historyCap8,
  history_product_cap: historyProduct,
  synthetic,
  per_task_history_pin_40: hits.map((h) => {
    const repo = REPOS[h.repo]!;
    const rev = revAt(repo.dir, repo.sha, 40);
    const files = rev ? filesAt(repo.dir, rev, h.paths) : new Map<string, string | null>();
    return { id: h.id, repo: h.repo, lines: h.lines, dup: h.dupLines, file: flags(h.sources, files, "file"), span: flags(h.sources, files, "span") };
  }),
};

console.log(JSON.stringify(report, null, 2));
