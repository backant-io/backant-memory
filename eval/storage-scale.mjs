#!/usr/bin/env node
/**
 * Storage-scale recall bench (synthetic captures).
 *
 * Seeds one repo with N capture-sized rows (1024-d vectors, ~700 char text,
 * FTS), then times the vector scan, the FTS scan, and recall() itself.
 * The prompt hook's hard deadline is 2500 ms (src/hooks/prompt-recall.ts).
 *
 *   node eval/storage-scale.mjs --rows 10000 --queries 25
 *   node eval/storage-scale.mjs --rows 100000 --queries 20 --keep
 *
 * Embeddings are local random unit vectors. No model call, no network.
 * recall() uses a stub embedder so the number is store time, not embed time.
 */
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemoryDb, quantizeEmbeddings } from "../dist/index.js";
import { recall } from "../dist/tools/index.js";

const HARD_DEADLINE_MS = 2500;
const DIM = 1024;
const REPO = "scale/repo";

const args = process.argv.slice(2);
function flag(name, fallback) {
  const i = args.indexOf(name);
  if (i === -1) return fallback;
  return args[i + 1];
}
const ROWS = Number(flag("--rows", "10000"));
const QUERIES = Number(flag("--queries", "20"));
const KEEP = args.includes("--keep");
const BATCH = Number(flag("--batch", "25"));

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function unitVec(seed) {
  const rnd = lcg(seed || 1);
  const v = new Float32Array(DIM);
  let norm = 0;
  for (let i = 0; i < DIM; i++) {
    const x = rnd() * 2 - 1;
    v[i] = x;
    norm += x * x;
  }
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < DIM; i++) v[i] /= norm;
  return v;
}

function vecJson(v) {
  let s = "[";
  for (let i = 0; i < v.length; i++) {
    if (i) s += ",";
    s += v[i].toString();
  }
  return s + "]";
}

// Every capture is English prose (function words in every row) plus a few rare
// symbols. That is the shape that makes an OR of the whole cue scan the corpus:
// "the" matches every row, while file names and tokens match a handful.
function contentFor(i) {
  const area = `area${i % 40}`;
  const file = `src/${area}/file${i % 17}.ts`;
  const symbol = `fn${i % 200}`;
  const prose =
    "the answer is in the file and it is the result of the change to the function " +
    "with the test for the session and the prompt ";
  const body = `${prose.repeat(4)} ${symbol} ${file} token${i}${i === 0 ? " zebracue" : ""}`;
  return body.slice(0, 770);
}

function pct(sorted, p) {
  if (sorted.length === 0) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

function summarize(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const sum = s.reduce((a, b) => a + b, 0);
  return {
    n: s.length,
    min: s[0] ?? null,
    p50: pct(s, 50),
    p95: pct(s, 95),
    max: s[s.length - 1] ?? null,
    mean: s.length ? Math.round((sum / s.length) * 10) / 10 : null,
  };
}

const CUE =
  "where is the session start recall hook deadline registered in src/hooks/prompt-recall.ts zebracue";

function ftsQuery(cue) {
  return cue
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.replace(/["']/g, ""))
    .map((w) => `"${w}"`)
    .join(" OR ");
}

const dir = mkdtempSync(join(tmpdir(), "storage-scale-"));
const dbPath = join(dir, "mem.db");
const db = await openMemoryDb({ localPath: dbPath, repo: REPO });

const queryVec = unitVec(42_000);
const queryJson = vecJson(queryVec);
const planted = unitVec(1);
// Row 0 is the planted neighbor: identical to a vector we will query on the
// vector-only probe. recall() queries with queryVec; row 0's text has zebracue.

const tSeed = Date.now();
for (let b = 0; b < ROWS; b += BATCH) {
  const stmts = [];
  const end = Math.min(ROWS, b + BATCH);
  for (let i = b; i < end; i++) {
    const id = `stm_scale_${i}`;
    const text = contentFor(i);
    const now = "2026-12-12T00:00:00.000Z";
    const vec = i === 0 ? planted : unitVec(i + 1);
    stmts.push({
      sql: `INSERT INTO memory
              (id, repo, tier, type, content, sources, weight, created, last_reinforced,
               dream_citations, act_citations, revision_count, embedding)
            VALUES (?, ?, 'stm', 'observation', ?, ?, 1.0, ?, ?, 0, 0, 0, vector32(?))`,
      args: [id, REPO, text, JSON.stringify([`src/area${i % 40}/file${i % 17}.ts`, "capture:stop"]), now, now, vecJson(vec)],
    });
    stmts.push({
      sql: "INSERT INTO memory_fts(rowid, content) VALUES ((SELECT rowid FROM memory WHERE id = ?), ?)",
      args: [id, text],
    });
  }
  await db.batch(stmts);
  if ((b / BATCH) % 40 === 0) process.stderr.write(`seeded ${end}/${ROWS}\n`);
}
const seedMs = Date.now() - tSeed;
await db.run("PRAGMA wal_checkpoint(TRUNCATE)");
const bytes = statSync(dbPath).size;
const counts = await db.get("SELECT COUNT(*) AS n FROM memory");
const ftsCount = await db.get("SELECT COUNT(*) AS n FROM memory_fts");

function vecSql(fn) {
  return `SELECT m.id, vector_distance_cos(m.embedding, ${fn}(?)) AS distance
  FROM memory m
  WHERE m.embedding IS NOT NULL AND m.repo = ? AND m.valid_to IS NULL
  ORDER BY distance ASC LIMIT 50`;
}
const ftsSql = `SELECT m.id, bm25(memory_fts) AS bm25_score
  FROM memory_fts JOIN memory m ON m.rowid = memory_fts.rowid
  WHERE memory_fts MATCH ? AND m.repo = ? AND m.valid_to IS NULL
  ORDER BY bm25(memory_fts) ASC LIMIT 50`;
const ftsArg = ftsQuery(CUE);
const rareArg = ftsQuery("zebracue");

const planVec = await db.all(`EXPLAIN QUERY PLAN ${vecSql("vector32")}`, [queryJson, REPO]);
const planFts = await db.all(`EXPLAIN QUERY PLAN ${ftsSql}`, [ftsArg, REPO]);

async function timeSql(sql, args, n) {
  const samples = [];
  let rows = 0;
  let top = null;
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    const rs = await db.all(sql, args);
    samples.push(performance.now() - t);
    rows = rs.length;
    top = rs[0]?.id ?? null;
  }
  return { ...summarize(samples), rows, top };
}

async function embedBytes() {
  const row = await db.get("SELECT SUM(length(embedding)) AS b FROM memory");
  return Number(row?.b ?? 0);
}

const bytesBefore = bytes;
const embedBytesBefore = await embedBytes();
const vec32 = await timeSql(vecSql("vector32"), [queryJson, REPO], Math.min(QUERIES, 8));
const vec32Ids = (await db.all(vecSql("vector32"), [queryJson, REPO])).map((r) => r.id);
const fts = await timeSql(ftsSql, [ftsArg, REPO], Math.min(QUERIES, 6));
const ftsRare = await timeSql(ftsSql, [rareArg, REPO], Math.min(QUERIES, 4));

const embedder = { async embed() { return queryVec; } };
const hookT = performance.now();
const hookHits = await recall({
  db, embedder, repo: REPO, caller: "prompt", bypassCache: true,
  input: { cue: `${CUE} hook`, k: 4 },
});
const hookMs = performance.now() - hookT;

const tQuant = Date.now();
const quantMode = await quantizeEmbeddings(db);
const quantizeMs = Date.now() - tQuant;
await db.run("PRAGMA wal_checkpoint(TRUNCATE)");
const bytesAfter = statSync(dbPath).size;
const embedBytesAfter = await embedBytes();

const vec8 = await timeSql(vecSql("vector8"), [queryJson, REPO], QUERIES);
const vec8Ids = (await db.all(vecSql("vector8"), [queryJson, REPO])).map((r) => r.id);
const vec8Set = new Set(vec8Ids);
let shared = 0;
for (const id of vec32Ids) if (vec8Set.has(id)) shared++;
const exactId = ROWS > 41999 ? "stm_scale_41999" : null;
const recallSamples = [];
let recallTop = null;
let recallN = 0;
let plantedHit = false;
let exactInTop4 = false;
for (let i = 0; i < QUERIES; i++) {
  const cue = `${CUE} q${i}`;
  const t = performance.now();
  const hits = await recall({
    db,
    embedder,
    repo: REPO,
    caller: "prompt",
    bypassCache: true,
    input: { cue, k: 4 },
  });
  recallSamples.push(performance.now() - t);
  recallN = hits.length;
  recallTop = hits[0]?.id ?? null;
  if (hits.some((h) => h.id === "stm_scale_0")) plantedHit = true;
  if (exactId && hits.some((h) => h.id === exactId)) exactInTop4 = true;
}
const recallStats = summarize(recallSamples);

const openSamples = [];
for (let i = 0; i < 3; i++) {
  const t = performance.now();
  const db2 = await openMemoryDb({ localPath: dbPath, repo: REPO });
  openSamples.push(performance.now() - t);
  await db2.close();
}

const report = {
  rows: Number(counts?.n ?? 0),
  fts_rows: Number(ftsCount?.n ?? 0),
  dim: DIM,
  bytes_before: bytesBefore,
  bytes_after: bytesAfter,
  embed_bytes_before: embedBytesBefore,
  embed_bytes_after: embedBytesAfter,
  bytes_per_row_before: Math.round(bytesBefore / ROWS),
  bytes_per_row_after: Math.round(bytesAfter / ROWS),
  seed_ms: seedMs,
  quantize_ms: quantizeMs,
  quantize_mode: quantMode,
  deadline_ms: HARD_DEADLINE_MS,
  hook_one_recall_ms: Math.round(hookMs * 10) / 10,
  hook_under_deadline: hookMs < HARD_DEADLINE_MS,
  hook_top: hookHits[0]?.id ?? null,
  vec32,
  vec8,
  vec_top50_overlap: shared,
  vec_top1_same: vec32Ids[0] === vec8Ids[0],
  exact_neighbor: exactId,
  exact_neighbor_is_vec8_top: exactId ? vec8Ids[0] === exactId : null,
  fts_stopword_cue: fts,
  fts_rare_cue: ftsRare,
  recall_bypass_cache: {
    ...recallStats,
    rows: recallN,
    top: recallTop,
    planted_in_top4: plantedHit,
    exact_neighbor_in_top4: exactId ? exactInTop4 : null,
  },
  open_ms: summarize(openSamples),
  recall_p95_under_deadline: (recallStats.p95 ?? Infinity) < HARD_DEADLINE_MS,
  plan_vec: planVec.map((p) => p.detail),
  plan_fts: planFts.map((p) => p.detail),
  db_path: KEEP ? dbPath : null,
};
console.log(JSON.stringify(report, null, 2));
await db.close();
if (!KEEP) rmSync(dir, { recursive: true, force: true });
