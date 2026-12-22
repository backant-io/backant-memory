import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readTrace, storeRows, wantHooks } from "../../eval/guard.mjs";
import { firstGood, interleavedJobs, interval, pairRuns, runNoise, seeded } from "../../eval/stats.mjs";

let dir = "";
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; });

const row = (arm: string, task: string, rep: number, tok: number, extra = {}) =>
  ({ arm, task, rep, phase: "pass1", ok: true, agent: "a", model: "m", total_tokens: tok, duration_ms: tok, judge: { correct: true }, ...extra });

// 12 tasks of different size, 3 repetitions, noise of about 15% for each run.
function runs(effect: number, seed: number) {
  const rnd = seeded(seed), rows = [];
  for (let rep = 0; rep < 3; rep++) for (let t = 0; t < 12; t++) for (const arm of ["none", "auto"])
    rows.push(row(arm, `t${t}`, rep, Math.round(50_000 * (1 + t / 6) * (0.75 + 0.5 * rnd()) * (arm === "auto" ? 1 + effect : 1))));
  return rows;
}

describe("job order", () => {
  it("starts each arm first equally often, also for the same task over the repetitions", () => {
    const jobs = interleavedJobs(["a", "b"], ["none", "auto"], 2);
    expect(jobs.map((j: { unit: string; arm: string }) => `${j.unit}:${j.arm}`)).toEqual([
      "a:none", "a:auto", "b:auto", "b:none", "a:auto", "a:none", "b:none", "b:auto",
    ]);
  });
});

describe("interval", () => {
  it("finds a 30% saving and does not find one between two equal arms", () => {
    const real = interval(pairRuns(runs(-0.3, 1), "auto", "none"), "tok")!;
    expect(real.change).toBeCloseTo(-0.3, 1);
    expect(real.hi).toBeLessThan(0);
    let wrong = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const c = interval(pairRuns(runs(0, seed * 7919), "auto", "none"), "tok", { n: 400 })!;
      if (c.lo > 0 || c.hi < 0) wrong++;
    }
    expect(wrong).toBeLessThanOrEqual(6); // 5% is 3 of 60
  });

  it("uses the sum, so many cheap savings do not hide one expensive loss", () => {
    const rows = [["t1", 100, 50], ["t2", 100, 50], ["t3", 10_000, 12_000]].flatMap(([t, b, a]) => [row("none", t as string, 0, b as number), row("auto", t as string, 0, a as number)]);
    expect(interval(pairRuns(rows, "auto", "none"), "tok")!.change).toBeGreaterThan(0);
  });

  it("needs four times the repetitions for half the effect", () => {
    const z = runNoise(pairRuns(runs(0, 3), "auto", "none"), "tok")!;
    expect(z.reps(0.05)).toBeGreaterThanOrEqual(3 * z.reps(0.1));
  });
});

describe("failed runs", () => {
  it("counts a failed run as a wrong answer, takes its pair out of the tokens, and keeps the first good run", () => {
    const { rows, tally } = firstGood([
      row("none", "t1", 0, 100), row("none", "t2", 0, 100),
      row("auto", "t1", 0, 5, { ok: false }),
      row("auto", "t2", 0, 80), row("auto", "t2", 0, 10),
    ]);
    expect(tally.find((t: { arm: string }) => t.arm === "auto")).toMatchObject({ rows: 2, failed: 1, open: 1, duplicate: 1 });
    const pairs = pairRuns(rows, "auto", "none");
    expect(interval(pairs, "tok")).toMatchObject({ n: 1, arm: 80, base: 100 });
    expect(interval(pairs, "right")).toMatchObject({ n: 2, arm: 1, base: 2 });
    expect(pairs[0].facts).toBeNull(); // no score in these rows: not a zero
  });

  it("curve shows an answer without a grade and refuses rows of two models", () => {
    dir = mkdtempSync(join(tmpdir(), "curve-"));
    const f = join(dir, "r.jsonl");
    const curve = () => execFileSync(process.execPath, ["eval/run.mjs", "curve", "--in", f], { encoding: "utf8", stdio: "pipe", env: { ...process.env, EVAL_AGENT: "claude", JUDGE_AGENT: "claude" } });
    const rows = [row("none", "t1", 0, 100), row("auto", "t1", 0, 80, { judge: null })];
    writeFileSync(f, rows.map((r) => JSON.stringify(r)).join("\n"));
    expect(curve()).toMatch(/auto +1 +0 +0 +0 +1 /);
    writeFileSync(f, [...rows, row("auto", "t2", 0, 80, { model: "other" })].map((r) => JSON.stringify(r)).join("\n"));
    expect(curve).toThrow(/more than one model/);
  });
});

describe("an arm that is silently the same as none", () => {
  const arm = (command: string) => ({ env: {}, hooks: { Stop: [{ hooks: [{ type: "command", command, timeout: 5 }] }] } });

  it("stops when a hook cannot start", () => {
    expect(() => wantHooks("auto", arm(`${process.execPath} /no/such/hook.js`))).toThrow(/arm auto: the Stop hook stops with exit 1/);
    expect(() => wantHooks("auto", arm(`${process.execPath} -e 0`))).not.toThrow();
  });

  it("sees an empty store", async () => {
    dir = mkdtempSync(join(tmpdir(), "store-"));
    expect(await storeRows(dir)).toBe(0);
    writeFileSync(join(dir, "answers.md"), "x");
    expect(await storeRows(dir)).toBe(1);
  });

  it("reads hook errors and API retries from the stream of a run", () => {
    const t = readTrace([
      { type: "system", subtype: "hook_response", hook_event: "UserPromptSubmit", outcome: "success", exit_code: 0, stdout: "abcd" },
      { type: "system", subtype: "hook_response", hook_event: "Stop", outcome: "error", exit_code: 1 },
      { type: "system", subtype: "api_retry", retry_delay_ms: 500 },
      { type: "result", result: "done" },
    ].map((x) => JSON.stringify(x)).join("\n"));
    expect(t).toMatchObject({ result: { result: "done" }, hook_errors: 1, recall_chars: 4, api_retries: 1, retry_ms: 500 });
  });
});
