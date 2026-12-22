// Numbers for `curve`: paired by task and repetition, with 95% intervals.
//
// The ratio is the sum over the arm divided by the sum over the base, because the
// sum is what a user pays. A mean of ratios can fall while the sum rises.
// The interval draws tasks again, and for each task its repetitions again. On real
// rows of two equal arms (12 tasks, 2 repetitions) it says "different" in 2% to 5%
// of the tests. To draw only tasks says it in 10%, and to draw the same repetitions
// for all tasks gives an interval that is 15% wider.

export const sum = (xs) => xs.reduce((a, b) => a + b, 0);
export const mean = (xs) => sum(xs) / xs.length;
// Map.groupBy is not in Node 20.
function perTask(pairs) {
  const by = new Map();
  for (const p of pairs) by.set(p.task, [...(by.get(p.task) ?? []), p]);
  return by;
}
const isResearch = (r) => String(r.phase ?? "").startsWith("research");

// Deterministic LCG so a report is reproducible.
export function seeded(seed = 42) {
  return () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
}

// Rotate the arm that goes first by unit and repetition. A fixed order puts a
// drift of the API on one arm.
export function interleavedJobs(units, arms, reps) {
  const jobs = [];
  for (let rep = 0; rep < reps; rep++) units.forEach((unit, i) => {
    const k = (i + rep) % arms.length;
    for (const arm of [...arms.slice(k), ...arms.slice(0, k)]) jobs.push({ unit, arm, rep });
  });
  return jobs;
}

// One row for each arm, task and repetition: the FIRST good run. A later good run
// of the same key is a second try, and a choice between tries is a bias.
export function firstGood(rows) {
  const best = new Map(), tally = new Map();
  for (const r of rows) {
    const t = tally.get(r.arm) ?? { arm: r.arm, rows: 0, failed: 0, open: 0, duplicate: 0, unjudged: 0, hookErrors: 0, retries: 0, traced: 0 };
    tally.set(r.arm, t);
    const k = `${r.arm}|${r.task}|${r.rep}`;
    const good = r.ok && r.total_tokens > 0;
    if (!good) t.failed++;
    else if (best.get(k)?.ok) t.duplicate++;
    if (!best.has(k) || (good && !best.get(k).ok)) best.set(k, good ? r : { ...r, ok: false });
  }
  for (const r of best.values()) {
    const t = tally.get(r.arm);
    t.rows++;
    if (!r.ok) t.open++;
    else if (typeof r.judge?.correct !== "boolean" && !isResearch(r)) t.unjudged++;
    if (r.hook_errors !== undefined) { t.traced++; t.hookErrors += r.hook_errors; t.retries += r.api_retries; }
  }
  return { rows: [...best.values()], tally: [...tally.values()] };
}

// Pairs of (arm, base) runs of the same task and repetition. When one of the two
// failed, tokens and time have no value, so the pair is out for both arms. For
// correctness a failed run is a wrong answer.
export function pairRuns(rows, arm, base) {
  const by = new Map(rows.filter((r) => !isResearch(r)).map((r) => [`${r.arm}|${r.task}|${r.rep}`, r]));
  const right = (r) => (!r.ok ? 0 : typeof r.judge?.correct === "boolean" ? Number(r.judge.correct) : null);
  const share = (r) => (!r.ok ? 0 : r.judge?.score ?? null);
  const out = [];
  for (const a of rows) {
    if (a.arm !== arm || isResearch(a)) continue;
    const b = by.get(`${base}|${a.task}|${a.rep}`);
    if (!b) continue;
    const both = a.ok && b.ok;
    out.push({
      task: a.task, rep: a.rep, phase: a.phase ?? "all",
      tok: both ? [a.total_tokens, b.total_tokens] : null,
      ms: both ? [a.duration_ms, b.duration_ms] : null,
      facts: share(a) === null || share(b) === null ? null : [share(a), share(b)],
      right: right(a) === null || right(b) === null ? null : [right(a), right(b)],
    });
  }
  // Research runs are the cost of learning: spread them over the pairs of their repetition.
  for (const r of rows) {
    if (!isResearch(r) || !r.ok || (r.arm !== arm && r.arm !== base)) continue;
    const mine = out.filter((p) => p.rep === r.rep && p.tok);
    for (const p of mine) {
      const i = r.arm === arm ? 0 : 1;
      p.extra ??= { tok: [0, 0], ms: [0, 0] };
      p.extra.tok[i] += r.total_tokens / mine.length;
      p.extra.ms[i] += r.duration_ms / mine.length;
    }
  }
  return out;
}

const ratio = (xs) => sum(xs.map((x) => x[0])) / sum(xs.map((x) => x[1])) - 1;
const diff = (xs) => mean(xs.map((x) => x[0] - x[1]));

// Point value and 95% interval: relative change for "tok" and "ms", difference of
// the share for "right" (all facts stated) and "facts" (share of the facts stated).
export function interval(pairs, key, { extra = false, n = 4000 } = {}) {
  const items = pairs.filter((p) => p[key]).map((p) => ({ ...p, v: extra && p.extra?.[key] ? p[key].map((x, i) => x + p.extra[key][i]) : p[key] }));
  if (!items.length) return null;
  const stat = key === "right" || key === "facts" ? diff : ratio;
  const tasks = [...perTask(items).values()].map((ps) => ps.map((p) => p.v));
  const rnd = seeded(), draw = (xs) => xs.map(() => xs[Math.floor(rnd() * xs.length)]);
  const vals = Array.from({ length: n }, () => stat(draw(tasks).flatMap(draw))).sort((a, b) => a - b);
  const vs = items.map((p) => p.v);
  return { n: vs.length, arm: sum(vs.map((v) => v[0])), base: sum(vs.map((v) => v[1])), change: stat(vs), lo: vals[Math.floor(0.025 * vals.length)], hi: vals[Math.floor(0.975 * vals.length)] };
}

// Noise of the same task run again. `sd` is the standard error of the whole-run
// change after ONE repetition of these tasks. `reps(d)` is the count of
// repetitions after which the interval above leaves out zero in 80% of the tests when
// the true change is d. The interval counts the run noise two times (the draw of the
// tasks holds it also), so 1.96 is multiplied by the square root of 2.
export function runNoise(pairs, key) {
  const items = pairs.filter((p) => p[key]);
  const byTask = perTask(items);
  let v = 0, tasks = 0;
  const total = [0, 1].map((i) => sum([...byTask.values()].map((ps) => mean(ps.map((p) => p[key][i])))));
  for (const ps of byTask.values()) {
    if (ps.length < 2) continue;
    tasks++;
    for (const i of [0, 1]) {
      const m = mean(ps.map((p) => p[key][i]));
      const s2 = sum(ps.map((p) => (p[key][i] - m) ** 2)) / (ps.length - 1);
      v += s2 / (key === "right" ? byTask.size ** 2 : total[i] ** 2);
    }
  }
  if (!tasks) return null;
  const sd = Math.sqrt((v * byTask.size) / tasks);
  const effect = (d) => (key === "right" ? d : -Math.log(1 - d));
  return { sd, reps: (d) => Math.max(1, Math.ceil(((1.96 * Math.SQRT2 + 0.8416) * sd / effect(d)) ** 2)) };
}
