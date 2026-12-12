// Local quality vs hook-latency bench for the embedding-model track.
// Uses public DEV tasks only. Does not change scoring. Production recall
// (hybrid bm25+cosine, k as returned) and the prompt-recall hook.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCapture } from "../../../dist/hooks/capture.js";
import { buildMemoryContext, embeddingToJson } from "../../../dist/index.js";
import { recall, writeStm } from "../../../dist/tools/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const TASKS = resolve(ROOT, "eval/tasks/public-dev.jsonl");
const HOOK = resolve(ROOT, "dist/hooks/prompt-recall.js");
const OLLAMA = "http://127.0.0.1:11434";

const tasks = readFileSync(TASKS, "utf8").trim().split("\n").map((l) => JSON.parse(l));

function pct(xs, p) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return Math.round(s[i]);
}
const mean = (xs) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
const mean3 = (xs) => (xs.length ? +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(3) : null);

function captureOf(t) {
  const reads = [...new Set((t.evidence ?? []).map((e) => String(e).split(":")[0]))];
  const row = buildCapture(t.prompt, t.gold, reads);
  if (!row) throw new Error(`capture null for ${t.id} gold=${t.gold.length}`);
  return row;
}

const byRepo = new Map();
for (const t of tasks) {
  if (!byRepo.has(t.repo_dir)) byRepo.set(t.repo_dir, []);
  byRepo.get(t.repo_dir).push(t);
}

async function embedCall(model, text, dimensions) {
  const body = { model, input: text };
  if (dimensions) body.dimensions = dimensions;
  const started = performance.now();
  const res = await fetch(`${OLLAMA}/api/embed`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
  });
  const ms = performance.now() - started;
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`embed ${res.status}: ${err.slice(0, 300)}`);
  }
  const json = await res.json();
  const arr = json.embeddings?.[0];
  if (!Array.isArray(arr)) throw new Error("no embedding");
  return { vec: new Float32Array(arr), ms };
}

function stopModel(model) {
  spawnSync("ollama", ["stop", model], { stdio: "ignore" });
}

function gitRepo() {
  const cwd = mkdtempSync(join(tmpdir(), "emb-repo-"));
  spawnSync("git", ["init", "-q"], { cwd });
  spawnSync("git", ["remote", "add", "origin", "https://github.com/pallets/flask.git"], { cwd });
  return cwd;
}

function mapEmbedder(docs, queries) {
  return {
    async embed(text) {
      if (docs.has(text)) return docs.get(text);
      if (queries.has(text)) return queries.get(text);
      throw new Error(`no cached vector for ${JSON.stringify(text).slice(0, 80)}`);
    },
  };
}

async function rankScenario(modelName, dim, rows, queries, docs, qvecs) {
  const home = mkdtempSync(join(tmpdir(), "emb-home-"));
  const cwd = gitRepo();
  const ctx = await buildMemoryContext({
    workspaceCwd: cwd,
    embeddingModel: modelName,
    embeddingDim: dim,
    forceLocal: true,
    kairosHome: home,
  });
  const embedder = mapEmbedder(docs, qvecs);
  const ids = new Map();
  for (const row of rows) {
    const wrote = await writeStm({
      db: ctx.db,
      embedder,
      input: { type: "observation", content: row.content, sources: row.sources },
    });
    ids.set(row.key, wrote.id);
  }
  let n = 0, hit1 = 0, hit4 = 0, mrr = 0, vecHit1 = 0, vecMrr = 0, hybridErr = 0;
  const margins = [];
  for (const q of queries) {
    n++;
    const pos = new Set(q.positiveKeys.map((k) => ids.get(k)).filter(Boolean));
    try {
      const hits = await recall({
        db: ctx.db,
        embedder,
        caller: "prompt",
        bypassCache: true,
        input: { cue: q.cue, k: 10 },
      });
      const rank = hits.findIndex((h) => pos.has(h.id)) + 1;
      if (rank === 1) hit1++;
      if (rank && rank <= 4) hit4++;
      if (rank) mrr += 1 / rank;
      const posScore = hits.find((h) => pos.has(h.id))?.score ?? null;
      const neg = hits.find((h) => !pos.has(h.id));
      if (posScore != null && neg) margins.push(posScore - neg.score);
    } catch (err) {
      hybridErr++;
    }
    const vec = await embedder.embed(q.cue);
    const ranked = await ctx.db.all(
      "SELECT id, vector_distance_cos(embedding, vector32(?)) AS distance FROM memory WHERE embedding IS NOT NULL ORDER BY distance ASC",
      [embeddingToJson(vec)],
    );
    const vrank = ranked.findIndex((r) => pos.has(r.id)) + 1;
    if (vrank === 1) vecHit1++;
    if (vrank) vecMrr += 1 / vrank;
  }
  await ctx.db.close();
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
  return {
    n,
    hit1,
    hit4,
    mrr: n ? +(mrr / n).toFixed(3) : null,
    vec_hit1: vecHit1,
    vec_mrr: n ? +(vecMrr / n).toFixed(3) : null,
    hybrid_errors: hybridErr,
    mean_margin: mean3(margins),
  };
}

function queriesFor(repoTasks, cueKinds, storeKinds) {
  const stored = repoTasks.filter((t) => storeKinds.includes(t.kind));
  const cues = repoTasks.filter((t) => cueKinds.includes(t.kind));
  const rows = stored.map((t) => ({ key: t.id, ...captureOf(t), area: t.area }));
  const queries = cues.map((t) => ({
    key: t.id,
    cue: t.prompt.replace(/\s+/g, " ").trim().slice(0, 600),
    positiveKeys: stored.filter((s) => s.area === t.area).map((s) => s.id),
  }));
  return { rows, queries };
}

async function fill(model, texts, dimensions, prefixFor) {
  const map = new Map();
  const times = [];
  const errors = [];
  for (const text of texts) {
    const input = prefixFor ? prefixFor(text) : text;
    try {
      const { vec, ms } = await embedCall(model, input, dimensions);
      map.set(text, vec);
      times.push(ms);
    } catch (err) {
      errors.push(String(err.message ?? err).slice(0, 200));
    }
  }
  return { map, times, errors };
}

function hookTimes(model, dim, rows, cues) {
  const cueList = Array.isArray(cues) ? cues : [cues];
  const home = mkdtempSync(join(tmpdir(), "emb-hook-"));
  const cwd = gitRepo();
  // Seed through the same hardcoded dim the hook will assert (1024), even when
  // the vectors are shorter: that is what prompt-recall does today.
  return (async () => {
    const ctx = await buildMemoryContext({
      workspaceCwd: cwd,
      embeddingModel: model,
      embeddingDim: 1024,
      forceLocal: true,
      kairosHome: home,
    });
    // Real embedder so the hook's own embed is what we time; seed with cached
    // vectors via a one-shot embedder matching row content.
    const docs = new Map(rows.map((r) => [r.content, r.vec]));
    const embedder = {
      async embed(text) {
        const v = docs.get(text);
        if (!v) throw new Error("seed miss");
        return v;
      },
    };
    for (const row of rows) {
      await writeStm({
        db: ctx.db,
        embedder,
        input: { type: "observation", content: row.content, sources: row.sources },
      });
    }
    await ctx.db.close();
    const times = [];
    let emitted = 0;
    const notes = [];
    // A repeated cue hits recall_cache and skips the embed, so each call gets
    // its own prompt. passes does the same: one new question per task.
    for (let i = 0; i < cueList.length; i++) {
      const payload = JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        prompt: cueList[i],
        cwd,
        session_id: `bench-${i}`,
      });
      const started = performance.now();
      const r = spawnSync(process.execPath, [HOOK], {
        input: payload,
        encoding: "utf8",
        timeout: 15_000,
        env: {
          ...process.env,
          BACKANT_MEMORY_HOME: home,
          BACKANT_MEMORY_PORT: "9",
          BACKANT_MEMORY_EMBEDDING_MODEL: model,
          BACKANT_MEMORY_OLLAMA_URL: OLLAMA,
        },
      });
      const ms = performance.now() - started;
      times.push(ms);
      const out = (r.stdout ?? "").trim();
      if (out.includes("additionalContext")) emitted++;
      else if (r.stderr) notes.push(r.stderr.slice(0, 180));
      if (r.error) notes.push(String(r.error.message));
    }
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
    return {
      hook_ms: times.map((ms) => Math.round(ms)),
      hook_p50: pct(times, 50),
      hook_p95: pct(times, 95),
      hook_mean: mean(times),
      hook_emitted: emitted,
      hook_n: times.length,
      hook_notes: [...new Set(notes)].slice(0, 3),
      asserted_dim: 1024,
      actual_dim: dim,
    };
  })();
}

const only = (process.argv[2] ?? "").split(",").filter(Boolean);
const ARMS = [
  { id: "qwen3-embedding:0.6b", model: "qwen3-embedding:0.6b" },
  {
    id: "qwen3-embedding:0.6b+instruct",
    model: "qwen3-embedding:0.6b",
    queryPrefix: "Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ",
  },
  {
    id: "qwen3-embedding:0.6b+code",
    model: "qwen3-embedding:0.6b",
    queryPrefix: "Instruct: Given a question about a codebase, retrieve the stored note about the same code\nQuery: ",
  },
  { id: "qwen3-embedding:0.6b@512", model: "qwen3-embedding:0.6b", dimensions: 512 },
  { id: "qwen3-embedding:0.6b@256", model: "qwen3-embedding:0.6b", dimensions: 256 },
  { id: "nomic-embed-text", model: "nomic-embed-text" },
  {
    id: "nomic-embed-text+prefix",
    model: "nomic-embed-text",
    queryPrefix: "search_query: ",
    docPrefix: "search_document: ",
  },
  { id: "embeddinggemma", model: "embeddinggemma" },
  {
    id: "embeddinggemma+prompt",
    model: "embeddinggemma",
    queryPrefix: "task: search result | query: ",
    docPrefix: "title: none | text: ",
  },
  { id: "all-minilm", model: "all-minilm" },
  { id: "granite-embedding:278m", model: "granite-embedding:278m" },
  { id: "mxbai-embed-large", model: "mxbai-embed-large" },
].filter((a) => !only.length || only.includes(a.id));

// Precompute the row/query sets (content depends only on tasks).
const pass2 = [];
const pass3 = [];
for (const repoTasks of byRepo.values()) {
  const a = queriesFor(repoTasks, ["B", "C"], ["A"]);
  pass2.push(a);
  const c = queriesFor(repoTasks, ["C"], ["A", "B"]);
  pass3.push(c);
}

const allPass2Queries = [...new Set(pass2.flatMap((s) => s.queries.map((q) => q.cue)))];
const allPass2Docs = [...new Set(pass2.flatMap((s) => s.rows.map((r) => r.content)))];
const allPass3Docs = [...new Set(pass3.flatMap((s) => s.rows.map((r) => r.content)))];

const results = [];
for (const arm of ARMS) {
  process.stderr.write(`\n== ${arm.id}\n`);
  stopModel(arm.model);
  const docPrefix = arm.docPrefix ?? "";
  const queryPrefix = arm.queryPrefix ?? "";
  let cold = null;
  let coldErr = null;
  try {
    const first = allPass2Queries[0];
    const r = await embedCall(arm.model, queryPrefix + first, arm.dimensions);
    cold = Math.round(r.ms);
  } catch (err) {
    coldErr = String(err.message ?? err).slice(0, 200);
  }
  const qFill = await fill(arm.model, allPass2Queries, arm.dimensions, queryPrefix ? (t) => queryPrefix + t : null);
  const dFill = await fill(arm.model, [...new Set([...allPass2Docs, ...allPass3Docs])], arm.dimensions, docPrefix ? (t) => docPrefix + t : null);
  // Cold call also cached the first query only if fill re-embeds. fill re-embeds; drop cold from warm stats (fill includes it).
  const dim = qFill.map.values().next().value?.length ?? dFill.map.values().next().value?.length ?? null;
  const rec = {
    id: arm.id,
    model: arm.model,
    dimensions_requested: arm.dimensions ?? null,
    dim,
    query_prefix: Boolean(arm.queryPrefix),
    doc_prefix: Boolean(arm.docPrefix),
    cold_ms: cold,
    cold_error: coldErr,
    cue_n: qFill.times.length,
    cue_p50: pct(qFill.times, 50),
    cue_p95: pct(qFill.times, 95),
    cue_mean: mean(qFill.times),
    doc_n: dFill.times.length,
    doc_p50: pct(dFill.times, 50),
    doc_p95: pct(dFill.times, 95),
    doc_mean: mean(dFill.times),
    embed_errors: [...qFill.errors, ...dFill.errors].slice(0, 4),
    embed_error_count: qFill.errors.length + dFill.errors.length,
  };
  if (dim && qFill.errors.length === 0 && dFill.errors.length === 0) {
    const sum = (parts) => {
      const acc = { n: 0, hit1: 0, hit4: 0, mrr: 0, vec_hit1: 0, vec_mrr: 0, hybrid_errors: 0, margins: [] };
      for (const p of parts) {
        acc.n += p.n;
        acc.hit1 += p.hit1;
        acc.hit4 += p.hit4;
        acc.mrr += p.mrr * p.n;
        acc.vec_hit1 += p.vec_hit1;
        acc.vec_mrr += p.vec_mrr * p.n;
        acc.hybrid_errors += p.hybrid_errors;
        if (p.mean_margin != null) acc.margins.push(p.mean_margin);
      }
      return {
        n: acc.n,
        hit1: acc.hit1,
        hit4: acc.hit4,
        mrr: acc.n ? +(acc.mrr / acc.n).toFixed(3) : null,
        vec_hit1: acc.vec_hit1,
        vec_mrr: acc.n ? +(acc.vec_mrr / acc.n).toFixed(3) : null,
        hybrid_errors: acc.hybrid_errors,
        mean_margin: mean3(acc.margins),
      };
    };
    const p2 = [];
    for (const s of pass2) p2.push(await rankScenario(arm.model, dim, s.rows, s.queries, dFill.map, qFill.map));
    const p3 = [];
    for (const s of pass3) p3.push(await rankScenario(arm.model, dim, s.rows, s.queries, dFill.map, qFill.map));
    rec.pass2 = sum(p2);
    rec.pass3 = sum(p3);
    // Hook latency on one repo's fold-A rows, warm model, production hook.
    const sample = pass2[0];
    const seeded = sample.rows.map((r) => ({ ...r, vec: dFill.map.get(r.content) }));
    rec.hook = await hookTimes(arm.model, dim, seeded, sample.queries.map((q) => q.cue));
  }
  results.push(rec);
  process.stderr.write(`${JSON.stringify({ id: rec.id, dim: rec.dim, cue_p50: rec.cue_p50, doc_p50: rec.doc_p50, pass2: rec.pass2, hook: rec.hook?.hook_p50, emitted: rec.hook?.hook_emitted, errs: rec.embed_error_count })}\n`);
}

const out = {
  at: new Date().toISOString(),
  host: "linux cpu",
  tasks: "eval/tasks/public-dev.jsonl",
  reps_note: "embed times are one pass over the DEV cues/captures (24 cues, up to 36 docs), not 3 agent reps",
  deadline_ms: { warm_budget: 900, hook_hard: 2500, harness_hook: 10000 },
  results,
};
process.stdout.write(JSON.stringify(out, null, 2));
