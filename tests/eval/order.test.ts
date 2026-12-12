import { describe, expect, it } from "vitest";
import { interleavedJobs, rotate } from "../../eval/order.mjs";
import { analyzeRuns } from "../../eval/stats.mjs";

function driftRows(jobs: { unit: { id: string }; arm: string; rep: number }[]) {
  const perRep = jobs.filter((j) => j.rep === jobs[0].rep).length;
  const seen = new Map<number, number>();
  return jobs.map((j) => {
    const i = seen.get(j.rep) ?? 0;
    seen.set(j.rep, i + 1);
    const tokens = Math.round(1000 * (1 - 0.1 * (i / (perRep - 1))));
    return {
      task: j.unit.id, arm: j.arm, rep: j.rep, phase: "pass1", kind: "A", ok: true,
      total_tokens: tokens, duration_ms: tokens, cost_usd: tokens / 1e6, judge: { correct: true },
    };
  });
}

describe("passes job order", () => {
  const tasks = Array.from({ length: 12 }, (_, i) => ({ id: `t${i}`, kind: "A" }));

  it("rotates which arm starts each task", () => {
    expect(rotate(["none", "auto", "log"], 1)).toEqual(["auto", "log", "none"]);
    expect(rotate(["none", "auto"], 0)).toEqual(["none", "auto"]);
    const jobs = interleavedJobs({ units: tasks, arms: ["none", "auto"], reps: 2 });
    expect(jobs.slice(0, 4).map((j) => `${j.unit.id}:${j.arm}`)).toEqual(["t0:none", "t0:auto", "t1:auto", "t1:none"]);
    expect(jobs.filter((j) => j.rep === 1).slice(0, 2).map((j) => j.arm)).toEqual(["none", "auto"]);
    const research = interleavedJobs({
      units: ["flask", "express", "cobra"],
      arms: ["none", "auto", "log"].filter((s) => s !== "none"),
      reps: 1,
    });
    expect(research.map((j) => `${j.unit}:${j.arm}`)).toEqual([
      "flask:auto", "flask:log", "express:log", "express:auto", "cobra:auto", "cobra:log",
    ]);
  });

  it("turns a 10% queue drift from a certified win into a ratio whose interval covers 1", () => {
    const systems = ["none", "auto"];
    const rotated = interleavedJobs({ units: tasks, arms: systems, reps: 3 });
    const systemMajor = [];
    for (let rep = 0; rep < 3; rep++) for (const arm of systems) for (const unit of tasks) systemMajor.push({ unit, arm, rep });
    const before = analyzeRuns(driftRows(systemMajor)).comparisons[0];
    const after = analyzeRuns(driftRows(rotated)).comparisons[0];
    expect(before.token!.point).toBeCloseTo(0.9464, 3);
    expect(before.verdict.win).toBe(true);
    expect(after.token!.point).toBeCloseTo(1, 3);
    expect(after.token!.lo).toBeLessThan(1);
    expect(after.token!.hi).toBeGreaterThan(1);
    expect(after.verdict.win).toBe(false);
    expect(after.verdict.blocked).toContain("interval");
  });

  it("blocks a win when one arm's start times sit in the other half of the rep", () => {
    const systems = ["none", "auto"];
    const stamp = (jobs: { unit: { id: string }; arm: string; rep: number }[], tokensFor: (arm: string) => number) => {
      const seen = new Map<number, number>();
      return jobs.map((j) => {
        const i = seen.get(j.rep) ?? 0;
        seen.set(j.rep, i + 1);
        return {
          task: j.unit.id, arm: j.arm, rep: j.rep, phase: "pass1", kind: "A", ok: true,
          total_tokens: tokensFor(j.arm), duration_ms: tokensFor(j.arm), cost_usd: 0.001,
          started_at: i, judge: { correct: true },
        };
      });
    };
    const rotated = interleavedJobs({ units: tasks, arms: systems, reps: 3 });
    const systemMajor = [];
    for (let rep = 0; rep < 3; rep++) for (const arm of systems) for (const unit of tasks) systemMajor.push({ unit, arm, rep });
    const saving = (arm: string) => (arm === "none" ? 1000 : 800);
    const separated = analyzeRuns(stamp(systemMajor, saving)).comparisons[0];
    const mixed = analyzeRuns(stamp(rotated, saving)).comparisons[0];
    expect(separated.scheduleGap).toBeCloseTo(12 / 23, 2);
    expect(separated.token!.hi).toBeLessThan(1);
    expect(separated.verdict.win).toBe(false);
    expect(separated.verdict.blocked).toContain("not_interleaved");
    expect(mixed.scheduleGap).toBeCloseTo(0, 5);
    expect(mixed.verdict).toMatchObject({ win: true, via: "tokens" });
  });
});
