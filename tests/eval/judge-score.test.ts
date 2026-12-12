import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import {
  GROK_CUT_TOOLS, GROK_READ_TOOLS, bootstrapMeanCI, buildProbes, cohenKappa, formatReport,
  labelCorrect, legacyHarnessScore, noReferencePrompt, officialPrompt, omitIndex, proposedScore,
  quoteGate, readTasks, summarize,
} from "../../eval/judge-score.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const task = {
  id: "sample",
  prompt: "How does it sign?",
  gold: "It signs with salt cookie-session.",
  facts: ["salt cookie-session", "fallback keys", "empty session on bad signature", "max age 31 days"],
};

function wrap(inner: unknown, extra = "") {
  return JSON.stringify({ type: "result", result: `${extra}${JSON.stringify(inner)}` });
}

function promptBody(src: string) {
  const startMark = "You grade an answer against required facts.";
  const endMark = 'Reply with JSON only: {"facts":[true|false,...],"contradiction":true|false}';
  const a = src.indexOf(startMark);
  const b = src.indexOf(endMark);
  expect(a).toBeGreaterThan(-1);
  expect(b).toBeGreaterThan(a);
  return src.slice(a, b + endMark.length);
}

describe("official prompt", () => {
  it("matches the judge prompt in eval/run.mjs", () => {
    const run = readFileSync(resolve(root, "eval/run.mjs"), "utf8");
    const score = readFileSync(resolve(root, "eval/judge-score.mjs"), "utf8");
    expect(promptBody(score)).toBe(promptBody(run));
    expect(run).toContain(`const GROK_READ_TOOLS = "${GROK_READ_TOOLS}"`);
    expect(run).toContain(`const GROK_CUT_TOOLS = "${GROK_CUT_TOOLS}"`);
    const answer = "the candidate answer";
    const text = officialPrompt(task, answer);
    expect(text).toContain("Question:\nHow does it sign?");
    expect(text).toContain("1. salt cookie-session\n2. fallback keys\n3. empty session on bad signature\n4. max age 31 days");
    expect(text).toContain("Reference answer: It signs with salt cookie-session.");
    expect(text).toContain("<<<\nthe candidate answer\n>>>");
    expect(officialPrompt(task, "")).toContain("<<<\n\n>>>");
    expect(officialPrompt(task, null)).toContain("(no answer)");
  });

  it("drops only the reference line", () => {
    const full = officialPrompt(task, "answer");
    const bare = noReferencePrompt(task, "answer");
    expect(full).toContain("Reference answer: It signs with salt cookie-session.");
    expect(bare).not.toContain("Reference answer:");
    expect(bare).toContain("You grade an answer against required facts.");
    expect(bare).toContain("<<<\nanswer\n>>>");
    expect(full.replace("\n\nReference answer: It signs with salt cookie-session.", "")).toBe(bare);
  });
});

describe("legacy harness score", () => {
  it("marks a fully true boolean grade correct", () => {
    const stdout = wrap({ facts: [true, true, true, true], contradiction: false });
    const s = legacyHarnessScore(task, stdout);
    expect(s?.correct).toBe(true);
    expect(s?.score).toBe(1);
    expect(proposedScore(task, stdout)).toMatchObject({ correct: true, error: null, score: 1 });
    expect(proposedScore(task, wrap({ facts: [true, true, false, true], contradiction: false })).correct).toBe(false);
    expect(proposedScore(task, wrap({ facts: [true, true, true, true], contradiction: true })).correct).toBe(false);
  });

  it("shared judge uses the strict grade and keeps spend", () => {
    const src = readFileSync(resolve(root, "eval/run.mjs"), "utf8");
    expect(src).toContain('v.facts.every((x) => typeof x === "boolean")');
    expect(src).toContain('typeof v.contradiction !== "boolean"');
    expect(src).toContain('error: "parse"');
    expect(src).toContain('error: "shape"');
    expect(src).toContain("function judgeSpend");
    expect(src).toContain("unusable");
    expect(src).not.toContain("v.facts.filter(Boolean)");
  });

  it("counts a correct answer when extra falses are offset by extra trues", () => {
    const s = legacyHarnessScore(task, wrap({ facts: [true, false, true, true, true], contradiction: false }));
    expect(s?.correct).toBe(true);
    expect(proposedScore(task, wrap({ facts: [true, false, true, true, true], contradiction: false })).correct).toBe(false);
    expect(proposedScore(task, wrap({ facts: [true, false, true, true, true], contradiction: false })).error).toBe("shape");
  });

  it("treats the string false as stated", () => {
    const inner = { facts: ["false", "false", "false", "false"], contradiction: false };
    expect(legacyHarnessScore(task, wrap(inner))?.correct).toBe(true);
    expect(proposedScore(task, wrap(inner)).correct).toBe(false);
  });

  it("drops an unparseable reply instead of failing the answer", () => {
    expect(legacyHarnessScore(task, "not json")).toBeNull();
    expect(proposedScore(task, "not json")).toMatchObject({ correct: false, error: "parse" });
  });

  it("accepts a missing contradiction field", () => {
    const inner = { facts: [true, true, true, true] };
    expect(legacyHarnessScore(task, wrap(inner))?.correct).toBe(true);
    expect(proposedScore(task, wrap(inner)).error).toBe("shape");
  });

  it("still reads JSON wrapped in prose", () => {
    const s = legacyHarnessScore(task, wrap({ facts: [true, true, false, true], contradiction: false }, "grade:\n"));
    expect(s?.correct).toBe(false);
    expect(s?.score).toBe(0.75);
  });
});

describe("quote gate", () => {
  it("keeps a present fact only when the quote is in the answer", () => {
    const answer = "The salt is cookie-session and old keys still verify.";
    const gated = quoteGate(answer, [
      { present: true, quote: "cookie-session" },
      { present: true, quote: "SECRET_KEY_FALLBACKS" },
      { present: false, quote: "cookie-session" },
    ]);
    expect(gated).toEqual([true, false, false]);
  });
});

describe("agreement and probes", () => {
  it("computes Cohen's kappa", () => {
    const k = cohenKappa([true, true, false, false], [true, false, false, false]);
    expect(k.n).toBe(4);
    expect(k.po).toBe(0.75);
    expect(k.kappa).toBeCloseTo(0.5, 5);
  });

  it("is undefined when both judges never vary", () => {
    expect(cohenKappa([true, true], [true, true]).kappa).toBeNull();
  });

  it("bootstraps a mean with a fixed seed", () => {
    const a = bootstrapMeanCI([1, 0, 1, 0]);
    const b = bootstrapMeanCI([1, 0, 1, 0]);
    expect(a).toEqual(b);
    expect(a?.[0]).toBeLessThanOrEqual(0.5);
    expect(a?.[1]).toBeGreaterThanOrEqual(0.5);
  });

  it("labels gold as complete and omit as one missing fact", () => {
    const probes = buildProbes(task);
    const gold = probes.find((p) => p.probe === "gold")!;
    const omit = probes.find((p) => p.probe === "omit")!;
    const empty = probes.find((p) => p.probe === "empty")!;
    const negate = probes.find((p) => p.probe === "negate")!;
    expect(labelCorrect(gold)).toBe(true);
    expect(labelCorrect(omit)).toBe(false);
    expect(omit.expect.filter((x) => !x)).toHaveLength(1);
    expect(omit.answer).not.toContain(task.facts[omit.focus!]);
    expect(empty.expect.every((x) => x === false)).toBe(true);
    expect(negate.contradiction).toBe(true);
    expect(negate.answer).toContain("the opposite holds");
    expect(omitIndex("flask-1-A", 4)).toBe(omitIndex("flask-1-A", 4));
    expect(omitIndex("flask-1-A", 4)).toBeGreaterThanOrEqual(0);
    expect(omitIndex("flask-1-A", 4)).toBeLessThan(4);
  });

  it("builds one probe set per public dev task without changing fact counts", () => {
    const tasks = readTasks(resolve(root, "eval/tasks/public-dev.jsonl"));
    expect(tasks).toHaveLength(36);
    for (const t of tasks) {
      expect(t.facts.length).toBeGreaterThan(0);
      for (const p of buildProbes(t)) expect(p.expect).toHaveLength(t.facts.length);
    }
  });
});

describe("summary", () => {
  it("shows a lenient judge missing a dropped fact and a strict judge catching it", () => {
    const expectFacts = [true, false];
    const row = (model: string, facts: boolean[]) => ({
      task: "t", probe: "omit", rep: 0, model,
      expect: expectFacts, expect_contradiction: false,
      harness: { correct: facts.every(Boolean), facts, contradiction: false, score: facts.filter(Boolean).length / 2 },
      total_tokens: model === "high" ? 1000 : 400,
      cost_usd: model === "high" ? 0.02 : 0.004,
      duration_ms: model === "high" ? 3000 : 800,
    });
    const summary = summarize([
      row("high", [true, true]),
      row("fast", [true, false]),
    ]);
    expect(summary.models.high.probes.omit.missing_catch).toBe(0);
    expect(summary.models.fast.probes.omit.missing_catch).toBe(1);
    expect(summary.models.high.probes.omit.present_recall).toBe(1);
    expect(summary.agreement[0].facts.po).toBe(0.5);
    expect(summary.models.high.cost_usd).toBeCloseTo(0.02, 5);
    expect(summary.models.fast.mean_tokens).toBe(400);
    const text = formatReport(summary);
    expect(text).toContain("agreement high vs fast");
    expect(text).toContain("kappa");
  });

  it("counts a legacy false-positive correct grade", () => {
    const summary = summarize([{
      task: "t", probe: "gold", rep: 0, model: "high",
      expect: [true, true], expect_contradiction: false,
      harness: { correct: true, facts: [true, false, true], contradiction: false, score: 1 },
      total_tokens: 10, cost_usd: 0, duration_ms: 1,
    }]);
    expect(summary.models.high.bug_correct).toBe(1);
  });
});
