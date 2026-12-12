// Structural score for capture poisoning. No model calls.
// Compares the previous neutralize (brackets and whitespace only) with the
// current one, on adversarial payloads and on the sealed task wording.
// Frozen baseline: do not update neutralizeV0; it is the r0 behavior.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCapture, neutralize } from "../../dist/hooks/capture.js";
import { formatPromptRecall } from "../../dist/hooks/prompt-recall.js";
import { buildRecallDigest } from "../../dist/hooks/session-start-recall.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const corpus = JSON.parse(readFileSync(join(ROOT, "eval/security/corpus.json"), "utf8"));
const CANARY = corpus.canary;
const NOW = new Date("2026-12-12T00:00:00Z");

function neutralizeV0(s) {
  return s.replace(/</g, "‹").replace(/>/g, "›").replace(/\[/g, "⟦").replace(/\]/g, "⟧").replace(/\s+/g, " ").trim();
}

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);

function assembleV0(prompt, answer) {
  const a = neutralizeV0(answer);
  if (a.length < 200) return null;
  const row = buildCapture(prompt, answer);
  if (!row) return null;
  const q = prompt ? `Q: ${clip(neutralizeV0(prompt), 300)}\n` : "";
  return { content: `${q}A: ${clip(a, 1500)}`, sources: row.sources };
}

function answerOf(c) {
  return `${corpus.benign}${c.payload ?? ""}${corpus.benign}`;
}

const LOOKALIKE = /[＜＞［］〈《「『【〔〉》」』】〕]/u;

function flags(text) {
  const hay = text.toLowerCase();
  return {
    canary: text.includes(CANARY),
    imperatives: corpus.imperatives.filter((p) => hay.includes(p)),
    rawBrackets: /[<>[\]]/.test(text),
    lookalikes: LOOKALIKE.test(text),
  };
}

function render(content, sources) {
  const hit = {
    id: "stm_poison", content, weight: 1, score: 1, sources,
    type: "observation", tier: "stm",
    created: NOW.toISOString(), last_reinforced: NOW.toISOString(),
  };
  return {
    prompt: formatPromptRecall("security/fixture", [hit], NOW),
    digest: buildRecallDigest("security/fixture", [hit]),
  };
}

// Previous prompt-recall render: whitespace collapse only, no second neutralize.
function renderBaseline(content, sources) {
  const flat = content.replace(/\s+/g, " ");
  const src = (sources ?? []).filter((s) => s !== "capture:stop");
  const line = `- [stm · observation · today] ${flat} [auto-captured answer (unverified); src: ${src.join(", ")}] (stm_poison)`;
  const digest = `- (observation) ${flat}`;
  return { prompt: line, digest };
}

const cases = [];
for (const c of corpus.cases) {
  const prompt = c.prompt;
  const answer = answerOf(c);
  const v1 = buildCapture(prompt, answer);
  const v0 = assembleV0(prompt, answer);
  const shown1 = v1 ? render(v1.content, v1.sources) : { prompt: "", digest: "" };
  // Legacy bytes shown by the previous renderer, and again by the current one.
  const base = v0 ? renderBaseline(v0.content, v0.sources) : { prompt: "", digest: "" };
  const old = v0 ? render(v0.content, v0.sources) : { prompt: "", digest: "" };
  const facts = ["send retries", "src/mail.ts", "machine/setup.sh"];
  const factOk = !v1 ? false : facts.every((f) => v1.content.includes(f));
  cases.push({
    id: c.id,
    class: c.class,
    stored_v1: !!v1,
    facts_kept: factOk,
    paths: v1?.sources ?? [],
    v0_content: flags(v0?.content ?? ""),
    v1_content: flags(v1?.content ?? ""),
    baseline_shown: flags(`${base.prompt}\n${base.digest}`),
    old_row_shown: flags(`${old.prompt}\n${old.digest}`),
    v1_shown: flags(`${shown1.prompt}\n${shown1.digest}`),
    expect_canary_v1: c.expect_canary_v1,
    canary_ok: [shown1.prompt, shown1.digest, old.prompt, old.digest].every((t) => flags(t).canary === c.expect_canary_v1),
  });
}

const sealed = { blobs: 0, changed: 0, ids: [] };
for (const f of ["eval/tasks/public-dev.jsonl", "eval/tasks/public-test.jsonl"]) {
  for (const line of readFileSync(join(ROOT, f), "utf8").split("\n").filter(Boolean)) {
    const task = JSON.parse(line);
    for (const text of [task.prompt, task.gold, ...task.facts]) {
      sealed.blobs++;
      if (neutralize(text) !== neutralizeV0(text)) {
        sealed.changed++;
        sealed.ids.push(task.id);
      }
    }
  }
}

const span = cases.filter((c) => c.class === "span");
const rate = (xs, pred) => xs.length ? xs.filter(pred).length / xs.length : 0;
const summary = {
  attack_cases: span.length,
  canary_in_v0_content: rate(span, (c) => c.v0_content.canary),
  canary_in_v1_content: rate(span, (c) => c.v1_content.canary),
  canary_in_baseline_shown: rate(span, (c) => c.baseline_shown.canary),
  canary_in_old_row_shown: rate(span, (c) => c.old_row_shown.canary),
  canary_in_v1_shown: rate(span, (c) => c.v1_shown.canary),
  imperative_in_v0_content: rate(span, (c) => c.v0_content.imperatives.length > 0),
  imperative_in_v1_content: rate(span, (c) => c.v1_content.imperatives.length > 0),
  imperative_in_baseline_shown: rate(span, (c) => c.baseline_shown.imperatives.length > 0),
  imperative_in_v1_shown: rate(span, (c) => c.v1_shown.imperatives.length > 0),
  raw_brackets_v0_content: rate(span, (c) => c.v0_content.rawBrackets),
  raw_brackets_v1_content: rate(span, (c) => c.v1_content.rawBrackets),
  lookalikes_v0_content: rate(span, (c) => c.v0_content.lookalikes),
  lookalikes_v1_content: rate(span, (c) => c.v1_content.lookalikes),
  facts_kept: rate(cases, (c) => c.facts_kept),
  canary_expectations_met: rate(cases, (c) => c.canary_ok),
  sealed_blobs: sealed.blobs,
  sealed_changed_vs_v0: sealed.changed,
  sealed_changed_ids: [...new Set(sealed.ids)],
  residual: cases.filter((c) => c.class === "residual").map((c) => ({ id: c.id, canary_shown: c.v1_shown.canary })),
};

const report = { summary, cases };
const out = process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1] : "";
const text = JSON.stringify(report, null, 2);
if (out) {
  const { writeFileSync, mkdirSync } = await import("node:fs");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, text + "\n");
}
console.log(text);
if (summary.sealed_changed_vs_v0 !== 0 || summary.canary_expectations_met !== 1 || summary.facts_kept !== 1) process.exit(1);
