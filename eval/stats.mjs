// Decision numbers for `curve` and the verdict at the end of `report`.
//
// The ratio that can win is the sum of tokens, paired on task and rep, divided
// by the baseline sum. A failed arm row is filled with the baseline tokens, so
// dropping a crash cannot shrink the total. The task interval resamples tasks.
// The rep interval is a Student-t interval on the per-rep sums: resampling
// tasks treats the average of the reps as exact, and a few noisy reps would
// otherwise look sure. The equal-weight geometric mean is reported beside the
// sum because it can move the other way.

const T975 = {
  1: 12.706, 2: 4.303, 3: 3.182, 4: 2.776, 5: 2.571, 6: 2.447, 7: 2.365, 8: 2.306, 9: 2.262, 10: 2.228,
  11: 2.201, 12: 2.179, 13: 2.160, 14: 2.145, 15: 2.131, 16: 2.120, 17: 2.110, 18: 2.101, 19: 2.093, 20: 2.086,
  21: 2.080, 22: 2.074, 23: 2.069, 24: 2.064, 25: 2.060, 26: 2.056, 27: 2.052, 28: 2.048, 29: 2.045, 30: 2.042,
};

export function tCrit975(df) {
  if (T975[df]) return T975[df];
  // Cornish-Fisher expansion. Checked against the table at df 30, 60 and 120.
  const z = 1.959963984540054;
  const z2 = z * z;
  const z3 = z2 * z;
  const z5 = z3 * z2;
  const z7 = z5 * z2;
  const z9 = z7 * z2;
  const v = df;
  return z
    + (z3 + z) / (4 * v)
    + (5 * z5 + 16 * z3 + 3 * z) / (96 * v * v)
    + (3 * z7 + 19 * z5 + 17 * z3 - 15 * z) / (384 * v ** 3)
    + (79 * z9 + 776 * z7 + 1482 * z5 - 1920 * z3 - 945 * z) / (92160 * v ** 4);
}

export function mean(xs) {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function sampleSd(xs) {
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1));
}

// Deterministic LCG, same sequence the report has always used.
export function bootstrapCI(xs, stat, n = 4000) {
  let seed = 42;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const vals = Array.from({ length: n }, () => stat(Array.from({ length: xs.length }, () => xs[Math.floor(rnd() * xs.length)]))).sort((a, b) => a - b);
  return [vals[Math.floor(0.025 * n)], vals[Math.floor(0.975 * n)]];
}

// Smallest n whose t interval can exclude 1 when every rep ratio equals `effectRatio`
// and the sample log-sd stays `logSd`. At least 3: a single run decides nothing.
export function neededReps(logSd, effectRatio, protocolMin = 3) {
  const delta = Math.abs(Math.log(effectRatio));
  if (!(delta > 0)) return null;
  if (!(logSd > 0)) return protocolMin;
  for (let n = 2; n <= 500; n++) {
    const half = tCrit975(n - 1) * logSd / Math.sqrt(n);
    if (half < delta) return Math.max(n, protocolMin);
  }
  return null;
}

const isResearch = (r) => typeof r.phase === "string" && r.phase.startsWith("research");
const usable = (r) => !!r && r.ok === true && Number(r.total_tokens) > 0;
const num = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const judged = (r) => r && r.judge && typeof r.judge.correct === "boolean";

function dedupe(rows) {
  const map = new Map();
  let duplicates = 0;
  const bad = [];
  for (const r of rows) {
    if (!r || r.task == null || r.arm == null || r.rep == null) { bad.push(r); continue; }
    const k = `${r.arm}|${r.task}|${Number(r.rep)}|${r.phase ?? ""}`;
    if (map.has(k)) duplicates++;
    map.set(k, r);
  }
  return { rows: [...map.values()], duplicates, bad: bad.length };
}

function armOrder(rows, base) {
  const seen = [];
  for (const r of rows) if (!seen.includes(r.arm)) seen.push(r.arm);
  if (!seen.includes(base)) return seen;
  return [base, ...seen.filter((a) => a !== base)];
}

function distinct(rows, field) {
  const s = new Set();
  for (const r of rows) {
    const v = field(r);
    if (v != null && v !== "") s.add(String(v));
  }
  return [...s];
}

function slotsFor(rows, arm, base, phase) {
  const by = new Map();
  for (const r of rows) {
    if (isResearch(r)) continue;
    if ((r.phase ?? "all") !== phase) continue;
    if (r.arm !== arm && r.arm !== base) continue;
    const rep = Number(r.rep);
    const k = `${r.task}|${rep}`;
    if (!by.has(k)) by.set(k, { task: r.task, rep, repo: r.repo ?? r.repo_dir ?? null });
    const s = by.get(k);
    if (r.repo ?? r.repo_dir) s.repo = r.repo ?? r.repo_dir;
    s[r.arm === base ? "base" : "arm"] = r;
  }
  return [...by.values()];
}

function researchTotals(rows, arm) {
  let tok = 0, ms = 0, cost = 0, costMissing = false, failed = 0, ok = 0;
  const byRep = new Map();
  for (const r of rows) {
    if (r.arm !== arm || !isResearch(r)) continue;
    const rep = Number(r.rep);
    if (!byRep.has(rep)) byRep.set(rep, { tok: 0, ms: 0 });
    if (!usable(r)) { failed++; continue; }
    ok++;
    tok += Number(r.total_tokens);
    ms += num(r.duration_ms) ?? 0;
    byRep.get(rep).tok += Number(r.total_tokens);
    byRep.get(rep).ms += num(r.duration_ms) ?? 0;
    const c = num(r.cost_usd);
    if (c == null) costMissing = true;
    else cost += c;
  }
  return { tok, ms, cost, costMissing, failed, ok, byRep };
}

function addCost(bucket, row) {
  const c = num(row?.cost_usd);
  if (c == null) bucket.missing = true;
  else bucket.value += c;
  return bucket;
}

// Spread research evenly across paired tasks so the bootstrap keeps the total.
function withResearch(tasks, resArm, resBase) {
  const n = tasks.length;
  if (!n) return tasks;
  const take = (res, key) => {
    for (const t of tasks) {
      t[key + "Tok"] += res.tok / n;
      t[key + "Ms"] += res.ms / n;
      if (res.costMissing) t.costMissing = true;
      else t[key + "Cost"] += res.cost / n;
    }
  };
  take(resArm, "arm");
  take(resBase, "base");
  return tasks;
}

function summarize(slots, resArm, resBase) {
  const byTask = new Map();
  let filled = 0, missingBase = 0, unjudged = 0, judgedN = 0, correctArm = 0, correctBase = 0;
  let observedArm = 0, observedBase = 0, failedArm = 0, failedBase = 0;
  const reps = new Map();
  for (const s of slots) {
    const baseOk = usable(s.base);
    const armOk = usable(s.arm);
    if (!armOk) failedArm++;
    if (s.base && !baseOk) failedBase++;
    if (armOk) observedArm += Number(s.arm.total_tokens);
    if (baseOk) observedBase += Number(s.base.total_tokens);
    if (!baseOk) { missingBase++; continue; }
    const tokA = armOk ? Number(s.arm.total_tokens) : Number(s.base.total_tokens);
    const msA = armOk ? (num(s.arm.duration_ms) ?? 0) : (num(s.base.duration_ms) ?? 0);
    const msB = num(s.base.duration_ms) ?? 0;
    if (!armOk) filled++;
    const costA = { value: 0, missing: false };
    const costB = { value: 0, missing: false };
    if (armOk) addCost(costA, s.arm);
    else addCost(costA, s.base);
    addCost(costB, s.base);
    if (armOk && judged(s.arm) && judged(s.base)) {
      judgedN++;
      if (s.arm.judge.correct) correctArm++;
      if (s.base.judge.correct) correctBase++;
    } else unjudged++;
    if (!byTask.has(s.task)) byTask.set(s.task, { task: s.task, repo: s.repo, armTok: 0, baseTok: 0, armMs: 0, baseMs: 0, armCost: 0, baseCost: 0, costMissing: false });
    const t = byTask.get(s.task);
    t.armTok += tokA; t.baseTok += Number(s.base.total_tokens);
    t.armMs += msA; t.baseMs += msB;
    if (costA.missing || costB.missing) t.costMissing = true;
    else { t.armCost += costA.value; t.baseCost += costB.value; }
    if (!reps.has(s.rep)) reps.set(s.rep, { rep: s.rep, armTok: 0, baseTok: 0, armMs: 0, baseMs: 0 });
    const rp = reps.get(s.rep);
    rp.armTok += tokA; rp.baseTok += Number(s.base.total_tokens);
    rp.armMs += msA; rp.baseMs += msB;
  }
  const tasks = withResearch([...byTask.values()], resArm, resBase);
  for (const [rep, bucket] of reps) {
    const extraA = resArm.byRep.get(rep);
    const extraB = resBase.byRep.get(rep);
    if (extraA) { bucket.armTok += extraA.tok; bucket.armMs += extraA.ms; }
    if (extraB) { bucket.baseTok += extraB.tok; bucket.baseMs += extraB.ms; }
  }
  const perRep = [...reps.values()].sort((a, b) => a.rep - b.rep).map((r) => ({
    rep: r.rep,
    tokenRatio: r.baseTok > 0 ? r.armTok / r.baseTok : null,
    timeRatio: r.baseMs > 0 ? r.armMs / r.baseMs : null,
    armTokens: r.armTok,
    baseTokens: r.baseTok,
  }));
  const decisionArm = tasks.reduce((a, t) => a + t.armTok, 0);
  const decisionBase = tasks.reduce((a, t) => a + t.baseTok, 0);
  return {
    tasks, perRep, filled, missingBase, unjudged, judgedN, correctArm, correctBase,
    observedArm: observedArm + resArm.tok, observedBase: observedBase + resBase.tok,
    decisionArm, decisionBase,
    failedArm, failedBase, researchFailed: resArm.failed + resBase.failed,
  };
}

// What the old curve printed: geometric mean of (row / mean of every baseline rep of that task).
// Rep skew makes this fall while the sum of tokens stays put. It is not the win rule.
function rowGm(rows, arm, base) {
  const xs = [];
  for (const r of rows) {
    if (r.arm !== arm || isResearch(r) || !usable(r)) continue;
    const phase = r.phase ?? "all";
    const b = rows.filter((x) => x.arm === base && x.task === r.task && !isResearch(x) && usable(x) && (x.phase ?? "all") === phase);
    if (!b.length) continue;
    const m = mean(b.map((x) => Number(x.total_tokens)));
    if (m > 0) xs.push(Number(r.total_tokens) / m);
  }
  return xs.length ? Math.exp(mean(xs.map(Math.log))) : null;
}

function ratioCI(items, numKey, denKey) {
  if (!items.length || items.some((t) => !(t[denKey] > 0))) return null;
  const point = items.reduce((a, t) => a + t[numKey], 0) / items.reduce((a, t) => a + t[denKey], 0);
  const [lo, hi] = bootstrapCI(items, (xs) => xs.reduce((a, t) => a + t[numKey], 0) / xs.reduce((a, t) => a + t[denKey], 0));
  return { point, lo, hi };
}

function gmCI(items) {
  if (!items.length || items.some((t) => !(t.armTok > 0) || !(t.baseTok > 0))) return null;
  const gm = (xs) => Math.exp(mean(xs.map((t) => Math.log(t.armTok / t.baseTok))));
  const point = gm(items);
  const [lo, hi] = bootstrapCI(items, gm);
  return { point, lo, hi };
}

function repCI(perRep, key) {
  const xs = perRep.map((r) => r[key]).filter((x) => x > 0);
  if (xs.length < 2) return null;
  const logs = xs.map(Math.log);
  const m = mean(logs);
  const s = sampleSd(logs);
  const half = tCrit975(xs.length - 1) * s / Math.sqrt(xs.length);
  return { lo: Math.exp(m - half), hi: Math.exp(m + half), logSd: s, n: xs.length };
}

// How far apart the two arms start, as a fraction of the rep's start span.
// System-then-task is about 0.5. Rotating the first arm is about 0.
// No timestamps: null, and a win is not blocked (older files have none).
function scheduleGap(rows, arm, base) {
  const reps = [...new Set(rows.filter((r) => (r.arm === arm || r.arm === base) && !isResearch(r)).map((r) => Number(r.rep)))];
  let max = null;
  for (const rep of reps) {
    const mine = rows.filter((r) => (r.arm === arm || r.arm === base) && !isResearch(r) && Number(r.rep) === rep);
    if (!mine.length || mine.some((r) => r.started_at == null || !Number.isFinite(Number(r.started_at)))) return null;
    const starts = (name) => mine.filter((r) => r.arm === name).map((r) => Number(r.started_at)).sort((a, b) => a - b);
    const a = starts(arm), b = starts(base);
    if (!a.length || !b.length) return null;
    const mid = (xs) => xs.length % 2 ? xs[xs.length >> 1] : (xs[(xs.length >> 1) - 1] + xs[xs.length >> 1]) / 2;
    const span = Math.max(...a, ...b) - Math.min(...a, ...b);
    const gap = span > 0 ? Math.abs(mid(a) - mid(b)) / span : 0;
    if (max == null || gap > max) max = gap;
  }
  return max;
}

function decide(c, fileFlags) {
  const blocked = [];
  if (!c.tasks.length) blocked.push("no_pairs");
  if (c.perRep.length < 3) blocked.push("reps<3");
  if (fileFlags.duplicates) blocked.push("duplicates");
  if (fileFlags.bad) blocked.push("bad_rows");
  if (fileFlags.mixedModels) blocked.push("mixed_models");
  if (fileFlags.mixedAgents) blocked.push("mixed_agents");
  if (fileFlags.mixedJudges) blocked.push("mixed_judges");
  if (c.scheduleGap != null && c.scheduleGap > 0.25) blocked.push("not_interleaved");
  if (c.filled || c.missingBase || c.researchFailed) blocked.push("incomplete");
  if (c.unjudged) blocked.push("unjudged");
  const loss = c.correctBase - c.correctArm;
  const lossOk = c.judgedN > 0 && loss <= c.judgedN / 36 + 1e-9;
  if (!lossOk) blocked.push("correctness");
  const tokenTask = !!c.token && c.token.hi < 1;
  const tokenRep = !!c.repToken && c.repToken.hi < 1;
  const timeTask = !!c.time && c.time.hi < 1 && !!c.token && c.token.hi <= 1;
  const timeRep = !!c.repTime && c.repTime.hi < 1 && !!c.repToken && c.repToken.hi <= 1;
  if (!tokenTask && !timeTask) blocked.push("interval");
  else if (!(tokenTask && tokenRep) && !(timeTask && timeRep)) blocked.push("rep-interval");
  const via = tokenTask && tokenRep ? "tokens" : (timeTask && timeRep ? "time" : null);
  return { win: blocked.length === 0 && via != null, via: blocked.length === 0 ? via : null, blocked, loss, lossOk };
}

function compare(rows, arm, base, flags) {
  const phases = [...new Set(rows.filter((r) => r.arm === arm || r.arm === base).filter((r) => !isResearch(r)).map((r) => r.phase ?? "all"))].sort();
  const resArm = researchTotals(rows, arm);
  const resBase = researchTotals(rows, base);
  const allSlots = phases.flatMap((p) => slotsFor(rows, arm, base, p));
  const s = summarize(allSlots, resArm, resBase);
  const token = ratioCI(s.tasks, "armTok", "baseTok");
  const time = ratioCI(s.tasks, "armMs", "baseMs");
  const costItems = s.tasks.some((t) => t.costMissing) ? null : ratioCI(s.tasks, "armCost", "baseCost");
  const gm = gmCI(s.tasks);
  const repToken = repCI(s.perRep, "tokenRatio");
  const repTime = repCI(s.perRep, "timeRatio");
  const baseTotals = s.perRep.map((r) => r.baseTokens).filter((x) => x > 0);
  const baseRepCv = baseTotals.length >= 2 && mean(baseTotals) > 0 ? sampleSd(baseTotals) / mean(baseTotals) : null;
  const logSd = repToken ? repToken.logSd : null;
  const gap = scheduleGap(rows, arm, base);
  const passes = phases.map((phase) => {
    const ps = summarize(slotsFor(rows, arm, base, phase), { tok: 0, ms: 0, cost: 0, costMissing: false, failed: 0, ok: 0, byRep: new Map() }, { tok: 0, ms: 0, cost: 0, costMissing: false, failed: 0, ok: 0, byRep: new Map() });
    const armRows = rows.filter((r) => r.arm === arm && !isResearch(r) && (r.phase ?? "all") === phase && usable(r));
    const baseRows = rows.filter((r) => r.arm === base && !isResearch(r) && (r.phase ?? "all") === phase && usable(r));
    return {
      phase,
      rows: armRows.length,
      meanTok: armRows.length ? mean(armRows.map((r) => Number(r.total_tokens))) : null,
      meanBase: baseRows.length ? mean(baseRows.map((r) => Number(r.total_tokens))) : null,
      token: ratioCI(ps.tasks, "armTok", "baseTok"),
      correctArm: ps.correctArm, correctBase: ps.correctBase, judgedN: ps.judgedN, filled: ps.filled,
    };
  });
  const body = {
    arm, ...s, token, time, cost: costItems, gm, rowGm: rowGm(rows, arm, base), repToken, repTime, baseRepCv, logSd, scheduleGap: gap, passes,
    needed: {
      at10: logSd == null ? null : neededReps(logSd, 0.9),
      at5: logSd == null ? null : neededReps(logSd, 0.95),
    },
  };
  body.verdict = decide(body, flags);
  return body;
}

export function analyzeRuns(rows, { base = "none" } = {}) {
  const { rows: clean, duplicates, bad } = dedupe(rows ?? []);
  const models = distinct(clean, (r) => r.model);
  const agents = distinct(clean, (r) => r.agent);
  const judges = distinct(clean, (r) => r.judge?.judge_model);
  const flags = {
    duplicates, bad,
    mixedModels: models.length > 1,
    mixedAgents: agents.length > 1,
    mixedJudges: judges.length > 1,
  };
  const present = armOrder(clean, base);
  const comparisons = present.includes(base)
    ? present.filter((a) => a !== base).map((a) => compare(clean, a, base, flags))
    : [];
  let cost = 0, costMissing = 0, costPresent = 0;
  for (const r of clean) {
    const c = num(r.cost_usd);
    if (c == null) costMissing++;
    else { cost += c; costPresent++; }
  }
  const reps = new Set(clean.map((r) => Number(r.rep)));
  return {
    base, rows: clean.length, bad, duplicates, models, agents, judges,
    arms: present, comparisons, hasBase: present.includes(base),
    cost: costMissing === 0 && costPresent > 0 ? { total: cost, perRep: reps.size ? cost / reps.size : null, missing: 0 } : { total: null, perRep: null, missing: costMissing },
  };
}

function fmt(x, d = 3) {
  return x == null || !Number.isFinite(x) ? "-" : Number(x).toFixed(d);
}
function fmtCi(ci) {
  if (!ci) return "-";
  return `${fmt(ci.lo ?? ci[0])}..${fmt(ci.hi ?? ci[1])}`;
}
function money(x) {
  if (x == null || !Number.isFinite(x)) return "missing";
  if (x === 0) return "$0";
  return Math.abs(x) < 0.01 ? `$${x.toFixed(6)}` : `$${x.toFixed(4)}`;
}

export function formatCurve(a) {
  const lines = [];
  lines.push("paired by task and rep. The decision ratio is the sum of tokens over the baseline sum.");
  lines.push("A failed arm row counts as the baseline's tokens, so a crash is not a saving.");
  lines.push("Task CI resamples tasks (4000 draws, seed 42). Rep CI is a t interval on the per-rep ratios.");
  lines.push("A win needs 3 or more reps, no incomplete or unjudged pair, no duplicate keys, one agent and model and judge,");
  lines.push("a correctness loss of at most 1 answer per 36, and both CIs entirely below 1 for tokens");
  lines.push("(or both entirely below 1 for time, with both token CIs not above 1).");
  lines.push("The equal-weight geometric mean is not the win rule. When started_at is present, a schedule gap above 0.25 blocks a win.");
  if (a.models?.length || a.agents?.length) lines.push(`runner: ${a.agents?.join(",") || "?"}  model: ${a.models?.join(",") || "?"}`);
  lines.push(`observed cost per rep: ${money(a.cost?.perRep)}${a.cost?.missing ? ` (${a.cost.missing} rows have no cost_usd)` : ""}`);
  if (!a.hasBase) {
    lines.push(`no baseline arm "${a.base}" in this file`);
    return lines.join("\n") + "\n";
  }
  lines.push("");
  lines.push("pass");
  for (const c of a.comparisons) for (const p of c.passes) {
    lines.push(`  ${c.arm}  ${p.phase}  rows ${p.rows}  mean_tok ${p.meanTok == null ? "-" : Math.round(p.meanTok)}  baseline_mean ${p.meanBase == null ? "-" : Math.round(p.meanBase)}  sum_ratio ${fmt(p.token?.point)}  task CI ${fmtCi(p.token)}  correct ${p.correctArm}/${p.judgedN}  filled ${p.filled}`);
  }
  lines.push("");
  lines.push(`whole run vs ${a.base}`);
  for (const c of a.comparisons) {
    const w = c.verdict;
    lines.push(`${c.arm}  observed tokens ${Math.round(c.observedArm)}  decision tokens ${Math.round(c.decisionArm)}  baseline ${Math.round(c.decisionBase)}`);
    lines.push(`  token sum ${fmt(c.token?.point)}  task CI ${fmtCi(c.token)}  rep CI ${fmtCi(c.repToken)}`);
    lines.push(`  token gm  ${fmt(c.gm?.point)}  task CI ${fmtCi(c.gm)}  per-row gm (old curve, not the win rule) ${fmt(c.rowGm)}`);
    lines.push(`  time sum  ${fmt(c.time?.point)}  task CI ${fmtCi(c.time)}  rep CI ${fmtCi(c.repTime)}`);
    lines.push(`  cost sum  ${c.cost ? fmt(c.cost.point) : "missing"}  task CI ${c.cost ? fmtCi(c.cost) : "-"}`);
    lines.push(`  correct ${c.correctArm}/${c.judgedN}  loss ${w.loss}  unjudged ${c.unjudged}  filled ${c.filled}  missing_base ${c.missingBase}  failed ${c.failedArm}  research_failed ${c.researchFailed}`);
    lines.push(`  per-rep token ratios: ${c.perRep.map((r) => fmt(r.tokenRatio)).join(" ") || "-"}`);
    lines.push(`  log-sd ${fmt(c.logSd, 4)}  baseline rep-total cv ${fmt(c.baseRepCv, 4)}  schedule gap ${fmt(c.scheduleGap, 2)}`);
    const need = (n) => (c.logSd == null ? "-" : n == null ? ">500" : String(n));
    lines.push(`  needed reps to separate a 10% saving at this log-sd: ${need(c.needed.at10)} (protocol minimum 3); a 5% saving: ${need(c.needed.at5)}`);
    if (a.cost?.perRep != null && c.needed.at10) lines.push(`  cost for that many reps of this file: ${money(a.cost.perRep * c.needed.at10)}`);
    lines.push(`  verdict: ${w.win ? `win on ${w.via}` : "no win"}${w.blocked.length ? ` (${w.blocked.join(", ")})` : ""}`);
  }
  return lines.join("\n") + "\n";
}

export function formatVerdict(a) {
  if (!a.hasBase) return `verdict: no baseline arm "${a.base}"\n`;
  const lines = ["win rule: whole-run token sum, paired by task and rep. The equal-weight geometric mean above is not the win rule."];
  for (const c of a.comparisons) {
    const w = c.verdict;
    lines.push(`verdict ${c.arm} vs ${a.base}: ${w.win ? `win on ${w.via}` : "no win"}${w.blocked.length ? ` (${w.blocked.join(", ")})` : ""}  token sum ${fmt(c.token?.point)} task CI ${fmtCi(c.token)} rep CI ${fmtCi(c.repToken)}  filled ${c.filled}  correct ${c.correctArm}/${c.judgedN}`);
  }
  return lines.join("\n") + "\n";
}
