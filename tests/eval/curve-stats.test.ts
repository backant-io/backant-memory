import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeRuns, bootstrapCI, formatCurve, mean, neededReps, tCrit975 } from "../../eval/stats.mjs";

function row({
  task, arm, rep, tokens, ms = tokens, cost = tokens / 1e6, ok = true, correct = true,
  phase = "pass1", repo = "flask", model = undefined as string | undefined,
}: {
  task: string; arm: string; rep: number; tokens: number; ms?: number; cost?: number | null;
  ok?: boolean; correct?: boolean; phase?: string; repo?: string; model?: string;
}) {
  return {
    task, arm, rep, phase, repo, kind: "A", ok,
    total_tokens: tokens, duration_ms: ms, cost_usd: cost,
    judge: ok ? { correct } : null,
    ...(model ? { model } : {}),
  };
}

function paired(spec: (task: number, rep: number, arm: string) => ReturnType<typeof row>, tasks = 12, reps = 3) {
  const rows = [];
  for (let t = 0; t < tasks; t++) for (let rep = 0; rep < reps; rep++) {
    rows.push(spec(t, rep, "none"), spec(t, rep, "auto"));
  }
  return rows;
}

const flat = (armTok: number, baseTok = 1000, reps = 3) => paired((t, rep, arm) => row({
  task: `t${t}`, arm, rep, tokens: arm === "none" ? baseTok : armTok,
}), 12, reps);

function cmp(rows: ReturnType<typeof row>[]) {
  const a = analyzeRuns(rows);
  expect(a.comparisons).toHaveLength(1);
  return a.comparisons[0];
}

describe("curve decision rule", () => {
  it("keeps the bootstrap sequence stable", () => {
    expect(bootstrapCI([1, 2, 3, 4, 5], mean)).toEqual([1.8, 4.2]);
    expect(tCrit975(2)).toBe(4.303);
    expect(neededReps(0, 0.9)).toBe(3);
    expect(neededReps(0.05561997631885592, 0.9)).toBe(4);
    expect(neededReps(0.05561997631885592, 0.95)).toBe(8);
  });

  it("accepts a uniform 20% saving across 3 agreeing reps", () => {
    const c = cmp(flat(800));
    expect(c.token?.point).toBeCloseTo(0.8, 10);
    expect(c.token?.hi).toBeLessThan(1);
    expect(c.repToken?.hi).toBeLessThan(1);
    expect(c.verdict).toMatchObject({ win: true, via: "tokens", blocked: [] });
    expect(c.needed.at10).toBe(3);
  });

  it("does not treat a skewed geometric mean as a saving when the totals match", () => {
    const rows = paired((t, rep, arm) => row({
      task: `t${t}`, arm, rep, tokens: arm === "none" ? 1000 : [500, 500, 2000][rep],
    }));
    const c = cmp(rows);
    expect(c.rowGm).toBeCloseTo(0.5 ** (1 / 3), 10);
    expect(c.token?.point).toBeCloseTo(1, 10);
    expect(c.gm?.point).toBeCloseTo(1, 10);
    expect(c.verdict.win).toBe(false);
    expect(c.verdict.blocked).toContain("interval");
    expect(formatCurve(analyzeRuns(rows))).toContain("per-row gm (old curve, not the win rule) 0.794");
    expect(formatCurve(analyzeRuns(rows))).toContain("verdict: no win");
  });

  it("fills a failed arm row with the baseline instead of dropping it from the total", () => {
    const rows = paired((t, rep, arm) => {
      const fail = arm === "auto" && rep === 2;
      return row({ task: `t${t}`, arm, rep, tokens: fail ? 0 : 1000, ms: fail ? 50 : 1000, ok: !fail, cost: fail ? 0 : 0.01 });
    });
    const c = cmp(rows);
    expect(c.observedArm).toBe(24000);
    expect(c.decisionArm).toBe(36000);
    expect(c.decisionBase).toBe(36000);
    expect(c.token?.point).toBeCloseTo(1, 10);
    expect(c.filled).toBe(12);
    expect(c.verdict.win).toBe(false);
    expect(c.verdict.blocked).toEqual(expect.arrayContaining(["incomplete", "unjudged"]));
    const text = formatCurve(analyzeRuns(rows));
    expect(text).toContain("observed tokens 24000");
    expect(text).toContain("decision tokens 36000");
  });

  it("does not let cheap tasks hide a larger total", () => {
    const rows = paired((t, rep, arm) => {
      const big = t === 0;
      const base = big ? 10000 : 100;
      const got = big ? 12000 : 50;
      return row({ task: `t${t}`, arm, rep, tokens: arm === "none" ? base : got });
    });
    const c = cmp(rows);
    expect(c.gm?.point).toBeCloseTo(0.5378414566739714, 8);
    expect(c.rowGm).toBeCloseTo(c.gm!.point, 8);
    expect(c.token?.point).toBeCloseTo(37650 / 33300, 8);
    expect(c.token!.point).toBeGreaterThan(1);
    expect(c.verdict.win).toBe(false);
  });

  it("refuses a win on one rep, on a correctness loss above 1/36, and allows a loss of 1/36", () => {
    const one = cmp(flat(800, 1000, 1));
    expect(one.token?.hi).toBeLessThan(1);
    expect(one.verdict.win).toBe(false);
    expect(one.verdict.blocked).toContain("reps<3");

    const loss = (n: number) => paired((t, rep, arm) => row({
      task: `t${t}`, arm, rep, tokens: arm === "none" ? 1000 : 800,
      correct: !(arm === "auto" && t * 3 + rep < n),
    }));
    expect(cmp(loss(1)).verdict).toMatchObject({ win: true, via: "tokens" });
    const two = cmp(loss(2));
    expect(two.verdict.win).toBe(false);
    expect(two.verdict.blocked).toContain("correctness");
    expect(two.verdict.loss).toBe(2);
  });

  it("refuses a 10% point saving whose reps do not agree, and says how many reps that noise needs", () => {
    const factor = [0.85, 0.9, 0.95];
    const c = cmp(paired((t, rep, arm) => row({
      task: `t${t}`, arm, rep, tokens: arm === "none" ? 1000 : Math.round(1000 * factor[rep]),
    })));
    expect(c.token?.point).toBeCloseTo(0.9, 10);
    expect(c.token?.hi).toBeLessThan(1);
    expect(c.repToken?.hi).toBeGreaterThan(1);
    expect(c.verdict.win).toBe(false);
    expect(c.verdict.blocked).toContain("rep-interval");
    expect(c.needed).toEqual({ at10: 4, at5: 8 });
    expect(formatCurve(analyzeRuns(paired((t, rep, arm) => row({
      task: `t${t}`, arm, rep, tokens: arm === "none" ? 1000 : Math.round(1000 * factor[rep]),
    }))))).toContain("needed reps to separate a 10% saving at this log-sd: 4");
  });

  it("reports a 10% swing in the baseline total next to a paired ratio of 1", () => {
    const mult = [0.9, 1, 1.1];
    const c = cmp(paired((t, rep, arm) => row({
      task: `t${t}`, arm, rep, tokens: Math.round(1000 * mult[rep]),
    })));
    expect(c.token?.point).toBeCloseTo(1, 10);
    expect(c.baseRepCv).toBeCloseTo(0.1, 10);
    expect(c.verdict.win).toBe(false);
    expect(c.rowGm).toBeCloseTo(0.9966554934125964, 8);
  });

  it("lets a schedule drift that hits one arm first clear both intervals", () => {
    const tasks = 12;
    const build = (order: "system" | "task") => {
      const rows = [];
      for (let rep = 0; rep < 3; rep++) {
        const jobs: { arm: string; t: number }[] = [];
        if (order === "system") {
          for (const arm of ["none", "auto"]) for (let t = 0; t < tasks; t++) jobs.push({ arm, t });
        } else {
          for (let t = 0; t < tasks; t++) for (const arm of ["none", "auto"]) jobs.push({ arm, t });
        }
        jobs.forEach((job, idx) => {
          const tokens = Math.round(1000 * (1 - 0.1 * (idx / (jobs.length - 1))));
          rows.push(row({ task: `t${job.t}`, arm: job.arm, rep, tokens, ms: tokens }));
        });
      }
      return rows;
    };
    const system = cmp(build("system"));
    const task = cmp(build("task"));
    expect(system.token!.point).toBeCloseTo(33258 / 35142, 4);
    expect(system.verdict.win).toBe(true);
    expect(task.token!.point).toBeGreaterThan(0.99);
    expect(task.token!.point).toBeLessThan(system.token!.point + 0.05);
    expect(task.token!.point).toBeGreaterThan(system.token!.point);
  });

  it("counts research tokens in the whole run, so a pass-only saving can lose", () => {
    const rows = flat(800);
    for (let rep = 0; rep < 3; rep++) {
      rows.push(row({ task: `research-${rep}`, arm: "auto", rep, tokens: 4000, ms: 4000, phase: "research1", cost: 0.004 }));
    }
    const c = cmp(rows);
    expect(c.passes[0].token?.point).toBeCloseTo(0.8, 10);
    expect(c.decisionArm).toBe(28800 + 12000);
    expect(c.decisionBase).toBe(36000);
    expect(c.token!.point).toBeGreaterThan(1);
    expect(c.verdict.win).toBe(false);
    expect(c.perRep.reduce((a, r) => a + r.armTokens, 0)).toBeCloseTo(c.decisionArm, 6);
  });

  it("wins on time when the token ratio is tied and the time intervals are below 1", () => {
    const c = cmp(paired((t, rep, arm) => row({
      task: `t${t}`, arm, rep, tokens: 1000, ms: arm === "none" ? 2000 : 1600,
    })));
    expect(c.verdict).toMatchObject({ win: true, via: "time" });
  });

  it("blocks duplicate keys and mixed models", () => {
    const rows = flat(800);
    rows.push(row({ task: "t0", arm: "auto", rep: 0, tokens: 1 }));
    expect(cmp(rows).verdict.blocked).toContain("duplicates");
    const mixed = flat(800).map((r, i) => ({ ...r, model: i % 2 ? "a" : "b" }));
    expect(cmp(mixed).verdict.blocked).toContain("mixed_models");
  });

  it("says cost is missing instead of zero when cost_usd is absent", () => {
    const rows = paired((t, rep, arm) => row({
      task: `t${t}`, arm, rep, tokens: arm === "none" ? 1000 : 800, cost: null,
    }));
    const a = analyzeRuns(rows);
    expect(a.cost.perRep).toBeNull();
    expect(formatCurve(a)).toContain("no cost_usd");
    expect(a.comparisons[0].verdict.win).toBe(true);
    expect(a.comparisons[0].cost).toBeNull();
  });
});

describe("curve and report commands", () => {
  it("prints the verdict from curve and keeps the report's geometric-mean numbers beside it", () => {
    const dir = mkdtempSync(join(tmpdir(), "curve-"));
    const save = join(dir, "save.jsonl");
    const weight = join(dir, "weight.jsonl");
    const dump = (path: string, rows: object[]) => writeFileSync(path, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    dump(save, flat(800));
    dump(weight, paired((t, rep, arm) => {
      const big = t === 0;
      return row({ task: `t${t}`, arm, rep, tokens: arm === "none" ? (big ? 10000 : 100) : (big ? 12000 : 50) });
    }));
    const curve = execFileSync(process.execPath, ["eval/run.mjs", "curve", "--in", save], { encoding: "utf8" });
    expect(curve).toContain("verdict: win on tokens");
    expect(curve).toContain("token sum 0.800");
    const report = execFileSync(process.execPath, ["eval/run.mjs", "report", "--in", weight], { encoding: "utf8" });
    expect(report).toContain("equal-weight gm tokens 46% less (95% CI 38..50)");
    expect(report).toContain("not the whole-run sum");
    expect(report).toContain("verdict auto vs none: no win");
    expect(report).toContain("token sum 1.131");
    const saveReport = execFileSync(process.execPath, ["eval/run.mjs", "report", "--in", save], { encoding: "utf8" });
    expect(saveReport).toContain("equal-weight gm tokens 20% less (95% CI 20..20)");
    expect(saveReport).toContain("verdict auto vs none: win on tokens");
  });
});
