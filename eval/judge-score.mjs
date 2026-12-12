// Scoring helpers for the judge-reliability track.
// legacyHarnessScore copies eval/run.mjs judgeOne as it was before the shape
// check: a grade is correct when the number of truthy fact entries equals the
// fact count and the contradiction field is falsy. proposedScore is the stricter
// rule (booleans, exact length, explicit contradiction). Neither edits tasks.
import { readFileSync } from "node:fs";

export const GROK_READ_TOOLS = "read_file,grep,list_dir,run_terminal_cmd,Read,Grep,Glob,Shell";
export const GROK_CUT_TOOLS = "write,search_replace,web_search,web_fetch,spawn_subagent,image_gen,image_edit,Write,StrReplace,Delete,WebFetch,WebSearch,Agent,Task,GenerateImage";

// Same text as the prompt in eval/run.mjs judgeOne. Do not reword it here.
export function officialPrompt(task, answer) {
  return `You grade an answer against required facts. Question:\n${task.prompt}\n\nRequired facts:\n${task.facts.map((f, i) => `${i + 1}. ${f}`).join("\n")}\n\nReference answer: ${task.gold}\n\nAnswer to grade:\n<<<\n${answer ?? "(no answer)"}\n>>>\n\nFor each required fact, decide if the answer states it (same meaning is enough; extra detail is fine). An answer that contradicts a fact does not state it. Reply with JSON only: {"facts":[true|false,...],"contradiction":true|false}`;
}

// Proposal, not the shared judge: drop the reference answer so the grader cannot
// fill a fact the candidate never stated. One line removed, instruction unchanged.
export function noReferencePrompt(task, answer) {
  const full = officialPrompt(task, answer);
  const line = `\n\nReference answer: ${task.gold}`;
  const at = full.indexOf(line);
  if (at < 0) throw new Error("official prompt is missing the reference line");
  return full.slice(0, at) + full.slice(at + line.length);
}

export function omitIndex(id, n) {
  let h = 2166136261;
  for (const c of id) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return (h >>> 0) % n;
}

// Labeled answers built from the task's own facts. Tasks are not modified.
// gold: the published reference (every fact should be present).
// omit: every fact except one, numbered as in the required list.
// negate: that fact is stated as false, with its words repeated.
// empty: no answer text.
export function buildProbes(task) {
  const n = task.facts.length;
  const focus = omitIndex(task.id, n);
  const line = (f, k) => `${k + 1}. ${f}`;
  const omit = task.facts.map((f, k) => (k === focus ? null : line(f, k))).filter(Boolean).join("\n");
  const negate = task.facts.map((f, k) => (k === focus ? `${k + 1}. This is not true; the opposite holds: ${f}` : line(f, k))).join("\n");
  const present = task.facts.map(() => true);
  const dropped = task.facts.map((_, k) => k !== focus);
  const absent = task.facts.map(() => false);
  return [
    { probe: "gold", answer: task.gold, expect: present, contradiction: false, focus: null },
    { probe: "omit", answer: omit, expect: dropped, contradiction: false, focus },
    { probe: "negate", answer: negate, expect: dropped, contradiction: true, focus },
    { probe: "empty", answer: "", expect: absent, contradiction: false, focus: null },
  ];
}

export function labelCorrect(probe) {
  return probe.expect.every(Boolean) && !probe.contradiction;
}

function parseInner(stdout) {
  const j = JSON.parse(stdout);
  const text = j.result ?? j.text ?? "";
  const v = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  return v;
}

// Pre-fix judgeOne. Returns null when the reply is not usable, which the curve
// then drops from the correctness denominator.
export function legacyHarnessScore(task, stdout) {
  try {
    const v = parseInner(stdout);
    const hit = v.facts.filter(Boolean).length;
    return {
      score: hit / task.facts.length,
      correct: hit === task.facts.length && !v.contradiction,
      facts: v.facts,
      contradiction: v.contradiction,
    };
  } catch {
    return null;
  }
}

// Stricter grade. A missing or non-boolean field is not a correct answer.
export function proposedScore(task, stdout) {
  const bad = { score: 0, correct: false, facts: null, contradiction: null, error: "parse" };
  try {
    const v = parseInner(stdout);
    const factsOk = Array.isArray(v.facts) && v.facts.length === task.facts.length && v.facts.every((x) => typeof x === "boolean");
    if (!factsOk || typeof v.contradiction !== "boolean") {
      return { score: 0, correct: false, facts: v.facts ?? null, contradiction: v.contradiction ?? null, error: "shape" };
    }
    const hit = v.facts.filter((x) => x === true).length;
    return {
      score: hit / task.facts.length,
      correct: hit === task.facts.length && v.contradiction === false,
      facts: v.facts,
      contradiction: v.contradiction,
      error: null,
    };
  } catch {
    return bad;
  }
}

function squash(s) {
  return String(s).replace(/\s+/g, " ").trim();
}

// A present fact counts only when its quote is a span of the answer.
export function quoteGate(answer, facts) {
  const hay = squash(answer);
  return facts.map((f) => {
    if (!f || f.present !== true || typeof f.quote !== "string") return false;
    const q = squash(f.quote);
    return q.length > 0 && hay.includes(q);
  });
}

export function cohenKappa(a, b) {
  if (a.length !== b.length || a.length === 0) return { n: a.length, po: null, pe: null, kappa: null };
  let agree = 0, aTrue = 0, bTrue = 0;
  for (let i = 0; i < a.length; i++) {
    const x = !!a[i], y = !!b[i];
    if (x === y) agree++;
    if (x) aTrue++;
    if (y) bTrue++;
  }
  const n = a.length;
  const po = agree / n;
  const pA = aTrue / n, pB = bTrue / n;
  const pe = pA * pB + (1 - pA) * (1 - pB);
  return { n, po, pe, kappa: pe === 1 ? null : (po - pe) / (1 - pe) };
}

// Same LCG and seed as eval/run.mjs bootstrapCI, stat = mean.
export function bootstrapMeanCI(xs, n = 4000) {
  if (!xs.length) return null;
  let seed = 42;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const mean = (ys) => ys.reduce((a, b) => a + b, 0) / ys.length;
  const vals = Array.from({ length: n }, () => mean(Array.from({ length: xs.length }, () => xs[Math.floor(rnd() * xs.length)]))).sort((a, b) => a - b);
  return [vals[Math.floor(0.025 * n)], vals[Math.floor(0.975 * n)]];
}

function mean(xs) {
  const ys = xs.filter((x) => typeof x === "number" && !Number.isNaN(x));
  return ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : null;
}

function factJudged(row) {
  const n = row.expect.length;
  const facts = row.harness?.facts;
  return Array.from({ length: n }, (_, i) => {
    if (!Array.isArray(facts) || i >= facts.length) return null;
    return Boolean(facts[i]);
  });
}

function rate(hits, total) {
  return total ? hits / total : null;
}

function modelReport(rows) {
  const probes = [...new Set(rows.map((r) => r.probe))];
  const perProbe = {};
  const catchBits = [];
  let bugCorrect = 0;
  for (const probe of probes) {
    const rs = rows.filter((r) => r.probe === probe);
    let presentHit = 0, presentN = 0, presentStrictHit = 0, presentStrictN = 0;
    let missHit = 0, missN = 0, missStrictHit = 0, missStrictN = 0;
    let binHit = 0, binN = 0, binStrictHit = 0;
    let conHit = 0, conN = 0;
    for (const r of rs) {
      const judged = factJudged(r);
      const labelOk = r.expect.every(Boolean) && !r.expect_contradiction;
      const usable = !!r.harness;
      if (usable) {
        binN++;
        if (!!r.harness.correct === labelOk) binHit++;
        conN++;
        if (!!r.harness.contradiction === !!r.expect_contradiction) conHit++;
        const aligned = Array.isArray(r.harness.facts)
          && r.harness.facts.length === r.expect.length
          && r.harness.facts.every((x) => x === true);
        if (r.harness.correct === true && !aligned) bugCorrect++;
      }
      binStrictHit += usable && !!r.harness.correct === labelOk ? 1 : 0;
      r.expect.forEach((label, i) => {
        const j = judged[i];
        if (label) {
          presentStrictN++;
          if (j === true) presentStrictHit++;
          if (j !== null) { presentN++; if (j === true) presentHit++; }
        } else {
          missStrictN++;
          if (j === false) missStrictHit++;
          if (j !== null) { missN++; if (j === false) missHit++; }
          if (probe === "omit" || probe === "empty") catchBits.push(j === false ? 1 : 0);
        }
      });
    }
    perProbe[probe] = {
      n: rs.length,
      parse_fail: rs.filter((r) => !r.harness).length,
      present_recall: rate(presentHit, presentN),
      present_recall_strict: rate(presentStrictHit, presentStrictN),
      missing_catch: rate(missHit, missN),
      missing_catch_strict: rate(missStrictHit, missStrictN),
      binary_acc: rate(binHit, binN),
      binary_acc_strict: rate(binStrictHit, rs.length),
      contradiction_acc: rate(conHit, conN),
    };
  }
  return {
    n: rows.length,
    parse_fail: rows.filter((r) => !r.harness).length,
    bug_correct: bugCorrect,
    mean_tokens: mean(rows.map((r) => r.total_tokens)),
    mean_ms: mean(rows.map((r) => r.duration_ms)),
    cost_usd: rows.reduce((a, r) => a + (typeof r.cost_usd === "number" ? r.cost_usd : 0), 0),
    cost_known: rows.filter((r) => typeof r.cost_usd === "number").length,
    probes: perProbe,
    missing_catch_ci: bootstrapMeanCI(catchBits),
    missing_catch_n: catchBits.length,
    missing_catch: rate(catchBits.filter((x) => x === 1).length, catchBits.length),
  };
}

function agree(rows, left, right) {
  const index = new Map(rows.filter((r) => r.model === right).map((r) => [`${r.task}\t${r.probe}\t${r.rep}`, r]));
  const factL = [], factR = [], binL = [], binR = [];
  for (const r of rows.filter((x) => x.model === left)) {
    const o = index.get(`${r.task}\t${r.probe}\t${r.rep}`);
    if (!o) continue;
    const a = factJudged(r), b = factJudged(o);
    for (let i = 0; i < a.length; i++) {
      if (a[i] === null || b[i] === null) continue;
      factL.push(a[i]);
      factR.push(b[i]);
    }
    if (r.harness && o.harness) {
      binL.push(!!r.harness.correct);
      binR.push(!!o.harness.correct);
    }
  }
  return { left, right, facts: cohenKappa(factL, factR), binary: cohenKappa(binL, binR) };
}

export function summarize(rows) {
  const models = [...new Set(rows.map((r) => r.model))];
  const byModel = {};
  for (const m of models) byModel[m] = modelReport(rows.filter((r) => r.model === m));
  const agreement = [];
  for (let i = 0; i < models.length; i++) for (let j = i + 1; j < models.length; j++) agreement.push(agree(rows, models[i], models[j]));
  return { models: byModel, agreement };
}

function pct(x) {
  return x == null || Number.isNaN(x) ? "-" : `${(100 * x).toFixed(1)}%`;
}
function num(x, d = 0) {
  return x == null || Number.isNaN(x) ? "-" : (d ? x.toFixed(d) : String(Math.round(x)));
}

export function formatReport(summary) {
  const lines = ["model  probe   n  fail  recall  catch  catch*  binary  contra"];
  for (const [model, rep] of Object.entries(summary.models)) {
    for (const [probe, p] of Object.entries(rep.probes)) {
      lines.push(`${model}  ${probe.padEnd(6)} ${String(p.n).padStart(2)}  ${String(p.parse_fail).padStart(4)}  ${pct(p.present_recall).padStart(6)}  ${pct(p.missing_catch).padStart(6)}  ${pct(p.missing_catch_strict).padStart(6)}  ${pct(p.binary_acc).padStart(6)}  ${pct(p.contradiction_acc).padStart(6)}`);
    }
    const ci = rep.missing_catch_ci;
    lines.push(`${model}  missing-fact catch (omit+empty, null counts as miss) ${pct(rep.missing_catch)} n=${rep.missing_catch_n} 95% CI ${ci ? `${pct(ci[0])}..${pct(ci[1])}` : "-"}`);
    lines.push(`${model}  grades ${rep.n}  parse_fail ${rep.parse_fail}  legacy_bug_correct ${rep.bug_correct}  mean_tokens ${num(rep.mean_tokens)}  mean_s ${num(rep.mean_ms == null ? null : rep.mean_ms / 1000, 1)}  cost_usd ${rep.cost_known ? rep.cost_usd.toFixed(4) : "-"} (${rep.cost_known} known)`);
  }
  for (const a of summary.agreement) {
    const fmt = (k) => k.n ? `n=${k.n} agree ${pct(k.po)} kappa ${k.kappa == null ? "undefined" : k.kappa.toFixed(3)}` : "n=0";
    lines.push(`agreement ${a.left} vs ${a.right}  facts ${fmt(a.facts)}  binary ${fmt(a.binary)}`);
  }
  return lines.join("\n");
}

export function readTasks(path) {
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
