#!/usr/bin/env node
// Grade labeled probes with two judge models. Does not edit tasks or the shared
// judge. The prompt and the grok argv match eval/run.mjs judgeOne.
//
//   node eval/judge-reliability.mjs --tasks eval/tasks/public-dev.jsonl \
//     --out eval/results/judge-reliability/raw.jsonl
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  GROK_CUT_TOOLS, GROK_READ_TOOLS, buildProbes, formatReport, legacyHarnessScore,
  officialPrompt, proposedScore, readTasks, summarize,
} from "./judge-score.mjs";

const args = parseArgs(process.argv.slice(2));
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tasksPath = resolve(args.tasks ?? join(ROOT, "eval/tasks/public-dev.jsonl"));
const models = String(args.models ?? `${process.env.JUDGE_MODEL ?? "grok-4.7-high"},${process.env.SECOND_JUDGE_MODEL ?? "grok-4.7-medium-fast"}`).split(",").filter(Boolean);
const reps = Number(args.reps ?? 1);
const probesWanted = new Set(String(args.probes ?? "gold,omit,negate,empty").split(","));
const limit = args.limit ? Number(args.limit) : Infinity;
const concurrency = Number(args.concurrency ?? 4);
const out = resolve(args.out ?? join(ROOT, "eval/results/judge-reliability/raw.jsonl"));

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) o[argv[i].slice(2)] = argv[i + 1]?.startsWith("--") || argv[i + 1] === undefined ? true : argv[++i];
  }
  return o;
}

function redact(s) {
  return String(s ?? "").replace(/(xai-|sk-|ghs_|ghp_|Bearer )[A-Za-z0-9_\-]{6,}/gi, "[redacted]").slice(0, 600);
}

function judgeCall(model, prompt) {
  const home = mkdtempSync(join(tmpdir(), "memjudge-"));
  const argv = ["-p", prompt, "--output-format", "json", "--model", model, "--cwd", home, "--no-memory", "--disable-web-search", "--permission-mode", "dontAsk", "--disallowed-tools", `${GROK_CUT_TOOLS},${GROK_READ_TOOLS}`];
  const started = Date.now();
  return new Promise((done) => {
    const p = spawn("grok", argv, { cwd: home, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GROK_HOME: home } });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => p.kill("SIGKILL"), 180000);
    p.stdout.on("data", (c) => (stdout += c));
    p.stderr.on("data", (c) => (stderr += c));
    p.on("error", (e) => { stderr += `\n${e.message}`; });
    p.on("close", (code) => {
      clearTimeout(timer);
      rmSync(home, { recursive: true, force: true });
      done({ code, stdout, stderr, duration_ms: Date.now() - started });
    });
  });
}

function usageOf(stdout) {
  try {
    const j = JSON.parse(stdout);
    const turns = j.num_turns ?? j.numTurns ?? null;
    const cost = j.total_cost_usd ?? j.totalCostUsd ?? null;
    const u = j.usage;
    if (!u || typeof u !== "object") return { total_tokens: null, cost_usd: cost, turns };
    const input = u.input_tokens ?? u.inputTokens ?? 0;
    const cacheRead = u.cache_read_input_tokens ?? u.cacheReadTokens ?? 0;
    const cacheCreate = u.cache_creation_input_tokens ?? u.cacheWriteTokens ?? 0;
    const output = u.output_tokens ?? u.outputTokens ?? 0;
    return { total_tokens: input + cacheRead + cacheCreate + output, cost_usd: cost, turns };
  } catch {
    return { total_tokens: null, cost_usd: null, turns: null };
  }
}

async function runJob(job) {
  const prompt = officialPrompt(job.task, job.answer);
  const call = await judgeCall(job.model, prompt);
  const blob = `${call.stderr}\n${call.stdout}`;
  const auth = /Not signed in|XAI_API_KEY/i.test(blob);
  const usage = usageOf(call.stdout);
  const harness = legacyHarnessScore(job.task, call.stdout);
  const proposed = proposedScore(job.task, call.stdout);
  return {
    task: job.task.id, probe: job.probe, rep: job.rep, model: job.model,
    expect: job.expect, expect_contradiction: job.contradiction, focus: job.focus,
    harness, proposed,
    total_tokens: usage.total_tokens, cost_usd: usage.cost_usd, turns: usage.turns,
    duration_ms: call.duration_ms, exit_code: call.code,
    auth_error: auth ? redact(call.stderr || call.stdout) : null,
    stderr: auth ? undefined : redact(call.stderr),
  };
}

function writeRow(row) {
  appendFileSync(out, JSON.stringify(row) + "\n");
}

const tasks = readTasks(tasksPath).slice(0, limit);
const jobs = [];
for (const task of tasks) {
  if (!task.facts?.length) continue;
  for (let rep = 0; rep < reps; rep++) {
    for (const probe of buildProbes(task)) {
      if (!probesWanted.has(probe.probe)) continue;
      for (const model of models) jobs.push({ task, ...probe, rep, model });
    }
  }
}
if (!jobs.length) {
  process.stderr.write("no probe jobs\n");
  process.exit(2);
}
mkdirSync(dirname(out), { recursive: true });
process.stderr.write(`jobs ${jobs.length} models ${models.join(",")} tasks ${tasks.length} reps ${reps}\n`);
if (!process.env.XAI_API_KEY && !existsSync(join(homedir(), ".grok", "auth.json"))) {
  process.stderr.write("XAI_API_KEY is unset and there is no grok login; the judge call will fail\n");
}

const first = await runJob(jobs[0]);
writeRow(first);
if (first.auth_error) {
  process.stderr.write(`auth failed: ${first.auth_error}\n`);
  process.exit(4);
}
let i = 1;
const rows = [first];
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (i < jobs.length) {
    const job = jobs[i++];
    const row = await runJob(job);
    writeRow(row);
    rows.push(row);
    if (row.auth_error) return;
    process.stderr.write(`${rows.length}/${jobs.length} ${row.task} ${row.probe} ${row.model} ${row.harness ? `correct=${row.harness.correct}` : "no-grade"} ${row.duration_ms}ms\n`);
  }
}));
process.stdout.write(formatReport(summarize(rows)) + "\n");
if (!rows.some((r) => r.harness)) process.exit(4);
