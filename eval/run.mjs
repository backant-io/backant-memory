#!/usr/bin/env node
// A/B harness: does memory cut tokens and time per task?
// Each task runs headless once per arm in an isolated setup: no user settings,
// no plugins, only the MCP servers and hooks the arm names. Tools are read-only,
// but `fix` lets the agent edit a temporary clone (code-change tasks, hidden test).
// Agent CLI is selected with EVAL_AGENT (claude | grok); judge with JUDGE_AGENT.
// Never compare numbers made with different agents, models or judges.
//
//   EVAL_AGENT=grok EVAL_MODEL=grok-4-fast JUDGE_MODEL=grok-4.7 \
//   node eval/run.mjs run    --tasks t.jsonl --arms none,mem --reps 2 --out r.jsonl
//   node eval/run.mjs judge  --tasks t.jsonl --in r.jsonl
//   node eval/run.mjs report --in r.jsonl [--base none]
//   node eval/run.mjs curve  --in r.jsonl[,more.jsonl] [--base none]
//   node eval/run.mjs canary --tasks t.jsonl --systems kg,basic --stores <empty dir>
//
// The memory arms read a frozen store copy: set BACKANT_MEMORY_HOME and
// BACKANT_MEMORY_PORT (an eval daemon must serve that home on that port).
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { claudeMemWorker } from "./claude-mem.mjs";
import { cliPathEnv, cliToolsSentence, CLI_SHELL_ALLOW, installCliWrapper } from "./cli-arm.mjs";
import { memoryUse } from "./memory-use.mjs";
import { countMemoryRows, installDeps, linkDeps, materializeRepo, privateDir, recallTraced, runHiddenTest, transcriptSteps } from "./code-change.mjs";
import { wrapHookCommand } from "./grok-hook-input.mjs";
import { allowRulesFor, bashPrefixes, SAFE_SHELL_PREFIXES } from "./readonly-shell.mjs";
import { readTrace, storeRows, wantHooks } from "./guard.mjs";
import { firstGood, interleavedJobs, interval, mean, pairRuns, runNoise, seeded } from "./stats.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = parseArgs(process.argv.slice(2));
const NODE = process.execPath;
const EVAL_AGENT = String(process.env.EVAL_AGENT ?? args["eval-agent"] ?? "claude").toLowerCase();
const JUDGE_AGENT = String(process.env.JUDGE_AGENT ?? args["judge-agent"] ?? EVAL_AGENT).toLowerCase();
// grok CLI model ids (`grok models`). Effort is separate: low, medium, high, xhigh.
// The answerer defaults to grok-4.7 at medium; the judge to grok-4.7 at high.
const DEFAULT_MODEL = EVAL_AGENT === "grok" ? "grok-4.7" : "sonnet";
const DEFAULT_JUDGE = JUDGE_AGENT === "grok" ? "grok-4.7" : (args.judge ?? process.env.JUDGE_MODEL ?? "sonnet");
const EVAL_MODEL = process.env.EVAL_MODEL ?? args.model ?? DEFAULT_MODEL;
const JUDGE_MODEL = process.env.JUDGE_MODEL ?? args.judge ?? DEFAULT_JUDGE;
const GROK_EFFORTS = new Set(["low", "medium", "high", "xhigh"]);
function grokEffort(raw, fallback) {
  const v = String(raw ?? fallback);
  if (!GROK_EFFORTS.has(v)) throw new Error(`unknown grok effort ${v}; use low, medium, high, or xhigh`);
  return v;
}
const EVAL_EFFORT = EVAL_AGENT === "grok" ? grokEffort(process.env.EVAL_EFFORT, "medium") : null;
const JUDGE_EFFORT = JUDGE_AGENT === "grok" ? grokEffort(process.env.JUDGE_EFFORT, "high") : null;
// Task repos with a relative repo_dir are cloned here by `prepare` (pinned sha).
const REPOS = resolve(args.repos ?? process.env.EVAL_REPOS ?? join(ROOT, "eval/.repos"));
const repoCwd = (task) => (isAbsolute(task.repo_dir) ? task.repo_dir : join(REPOS, task.repo_dir));

if (!["claude", "grok"].includes(EVAL_AGENT)) throw new Error(`unknown EVAL_AGENT=${EVAL_AGENT}`);
if (!["claude", "grok"].includes(JUDGE_AGENT)) throw new Error(`unknown JUDGE_AGENT=${JUDGE_AGENT}`);
if (EVAL_AGENT === "grok" && !process.env.XAI_API_KEY && !existsSync(join(homedir(), ".grok", "auth.json"))) {
  process.stderr.write("EVAL_AGENT=grok needs XAI_API_KEY (or a local grok login); refusing to run\n");
  process.exit(4);
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) out[argv[i].slice(2)] = argv[i + 1]?.startsWith("--") || argv[i + 1] === undefined ? true : argv[++i];
    else out._.push(argv[i]);
  }
  return out;
}

const readJsonl = (p) => existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];

// ---- arms ---------------------------------------------------------------------
// An arm = hooks + MCP servers + extra system prompt. "mem" is the installed
// Claude Code wiring of backant-memory (SessionStart digest, per-prompt recall,
// the 9 core tools) built from `--dist` (default: this checkout's dist).
// Read-only on purpose: the eval runs in real repos. No find (-delete, -exec) and
// no sed (w command); Read, Grep and Glob cover the search.
const READ_TOOLS = ["Read", "Grep", "Glob", "Bash(ls:*)", "Bash(wc:*)", "Bash(git log:*)", "Bash(git show:*)", "Bash(git grep:*)"];

// Variants: "mem:v1" uses the build and eval daemon named in --variants
// '{"v1":{"dist":"/path/dist","port":41516}}' (each variant = own build + own daemon).
const VARIANTS = args.variants ? JSON.parse(args.variants) : {};

function arm(spec) {
  // Modifiers after "+": w<N> = autoCompactWindow N (compact early, as a smaller window would).
  const [core, ...mods] = spec.split("+");
  const [name, variant] = core.split(":");
  const settings = armSettings(mods);
  const v = variant ? VARIANTS[variant] : null;
  if (variant && !v) throw new Error(`unknown variant ${variant}`);
  const dist = resolve(v?.dist ?? args.dist ?? join(ROOT, "dist"));
  const port = v?.port ? String(v.port) : undefined;
  const hook = (f) => ({ hooks: [{ type: "command", command: `${NODE} ${join(dist, "hooks", f)}`, timeout: 10 }] });
  // A chain resumes its session per step; a real session sees the digest only at
  // start and after a compaction, so the eval fires SessionStart for those only.
  const startMatcher = EVAL_AGENT === "grok" ? "new" : "startup|clear|compact";
  const startHook = (f) => ({ matcher: startMatcher, ...hook(f) });
  const memMcp = { "backant-memory": { command: NODE, args: [join(dist, "cli.js"), "serve"], env: memEnv(port) } };
  const arms = {
    none: { hooks: {}, mcp: {}, tools: READ_TOOLS },
    mem: { hooks: { SessionStart: [startHook("session-start-recall.js")], UserPromptSubmit: [hook("prompt-recall.js")] }, mcp: memMcp, tools: [...READ_TOOLS, "mcp__backant-memory"] },
    // Recall injected by the hooks only, no MCP tool list on every turn (read-only agents).
    hooks: { hooks: { SessionStart: [startHook("session-start-recall.js")], UserPromptSubmit: [hook("prompt-recall.js")] }, mcp: {}, tools: READ_TOOLS },
    // Per-prompt recall only, no MCP tool list and no digest: the leanest recall.
    phook: { hooks: { UserPromptSubmit: [hook("prompt-recall.js")] }, mcp: {}, tools: READ_TOOLS },
    // Per-prompt recall only / session-start digest only: which half pays?
    prompt: { hooks: { UserPromptSubmit: [hook("prompt-recall.js")] }, mcp: memMcp, tools: [...READ_TOOLS, "mcp__backant-memory"] },
    digest: { hooks: { SessionStart: [startHook("session-start-recall.js")] }, mcp: memMcp, tools: [...READ_TOOLS, "mcp__backant-memory"] },
    // Tools only, no hooks: what an agent gets if it must decide to recall.
    tools: { hooks: {}, mcp: memMcp, tools: [...READ_TOOLS, "mcp__backant-memory"] },
  };
  const a = arms[name];
  if (!a) throw new Error(`unknown arm ${name}; known: ${Object.keys(arms).join(", ")}`);
  return { ...a, settings, env: name === "none" ? {} : memEnv(port) };
}

function armSettings(mods) {
  const settings = {};
  for (const m of mods) {
    if (!/^w\d+$/.test(m)) throw new Error(`unknown arm modifier ${m}`);
    settings.autoCompactWindow = Number(m.slice(1));
    // Claude Code 2.1.355 ignores a smaller window: the arm would be the same as no window.
    if (settings.autoCompactWindow < 100000) throw new Error(`${m}: the smallest window is w100000`);
  }
  return settings;
}

function memEnv(port) {
  const env = {};
  for (const k of ["BACKANT_MEMORY_HOME", "BACKANT_MEMORY_PORT", "BACKANT_MEMORY_OLLAMA_URL"]) if (process.env[k]) env[k] = process.env[k];
  if (port) env.BACKANT_MEMORY_PORT = port;
  if (!env.BACKANT_MEMORY_HOME || !env.BACKANT_MEMORY_PORT) throw new Error("memory arms need BACKANT_MEMORY_HOME and BACKANT_MEMORY_PORT (frozen store + eval daemon)");
  return env;
}

// ---- run ----------------------------------------------------------------------
async function daemonUp(port) {
  try { return (await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2000) })).ok; } catch { return false; }
}

function tomlQuote(s) {
  return `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function writeGrokHome(dir, a) {
  const home = join(dir, "grok-home");
  mkdirSync(join(home, "hooks"), { recursive: true });
  // Isolated home: no user plugins/settings. Claude-shaped hooks file Grok loads.
  // Read-only arms deny any shell command outside the read-only list here, so
  // dontAsk never sees it. A command dontAsk has not approved cancels the run.
  const hooks = JSON.parse(JSON.stringify(a.hooks ?? {}));
  if (!a.allowWrite) {
    const extraPath = join(home, "shell-extra.json");
    const extra = bashPrefixes([...(a.tools ?? []), ...(a.shellAllow ?? [])]);
    writeFileSync(extraPath, JSON.stringify(extra));
    const gate = {
      matcher: "Bash",
      hooks: [{
        type: "command",
        command: `${NODE} ${join(ROOT, "eval", "readonly-shell-hook.mjs")} ${extraPath}`,
        timeout: 5,
        failClosed: true,
      }],
    };
    hooks.PreToolUse = [...(hooks.PreToolUse ?? []), gate];
  }
  // Hooks read Claude field names. This runner sends other names, so rewrite
  // stdin before each hook command. The probe and the prompt prepend stay as they are.
  const hookInput = join(ROOT, "eval", "grok-hook-input.mjs");
  for (const groups of Object.values(hooks)) for (const g of groups) for (const h of g.hooks ?? []) {
    if (h.command) h.command = wrapHookCommand(NODE, hookInput, h.command);
  }
  writeFileSync(join(home, "hooks", "eval.json"), JSON.stringify({ hooks }, null, 2));
  writeFileSync(join(home, "config.toml"), "# eval isolation\n[compat.claude]\nhooks = false\nmcps = false\n[compat.cursor]\nhooks = false\nmcps = false\n");
  const mcpNames = Object.keys(a.mcp ?? {});
  if (mcpNames.length) {
    let toml = readFileSync(join(home, "config.toml"), "utf8");
    for (const [name, spec] of Object.entries(a.mcp)) {
      toml += `\n[mcp_servers.${name}]\ncommand = ${tomlQuote(spec.command)}\n`;
      if (spec.args?.length) toml += `args = [${spec.args.map(tomlQuote).join(", ")}]\n`;
      if (spec.env && Object.keys(spec.env).length) {
        toml += `[mcp_servers.${name}.env]\n`;
        for (const [k, v] of Object.entries(spec.env)) toml += `${k} = ${tomlQuote(v)}\n`;
      }
    }
    writeFileSync(join(home, "config.toml"), toml);
  }
  return home;
}

// Grok currently discards UserPromptSubmit additionalContext (documented limit).
// Run the same hook commands the arm would, and fold their context into the prompt
// so recall is still measured. Stop/PostToolUse hooks still run inside grok.
function collectGrokPromptContext(a, task, cwd) {
  const groups = a.hooks?.UserPromptSubmit ?? [];
  const chunks = [];
  const payload = JSON.stringify({
    hook_event_name: "UserPromptSubmit",
    hookEventName: "user_prompt_submit",
    prompt: task.prompt,
    cwd,
    session_id: "eval",
    sessionId: "eval",
  });
  for (const g of groups) for (const h of g.hooks ?? []) {
    if (h.type && h.type !== "command") continue;
    const r = spawnSync("bash", ["-lc", h.command], {
      cwd, env: { ...process.env, ...a.env }, input: payload, encoding: "utf8", timeout: (h.timeout ?? 10) * 1000,
    });
    const text = (r.stdout ?? "").trim();
    if (!text) continue;
    try {
      const j = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
      const ctx = j?.hookSpecificOutput?.additionalContext ?? j?.additionalContext ?? j?.systemMessage;
      if (ctx) chunks.push(String(ctx));
    } catch { /* ignore non-JSON hook output */ }
  }
  return chunks.join("\n\n");
}

function parseUsage(j) {
  const u = j?.usage ?? {};
  return {
    tokens: {
      input: u.input_tokens ?? u.inputTokens ?? 0,
      cache_read: u.cache_read_input_tokens ?? u.cacheReadTokens ?? 0,
      cache_create: u.cache_creation_input_tokens ?? u.cacheWriteTokens ?? 0,
      output: u.output_tokens ?? u.outputTokens ?? 0,
    },
    total_tokens:
      (u.input_tokens ?? u.inputTokens ?? 0) +
      (u.cache_read_input_tokens ?? u.cacheReadTokens ?? 0) +
      (u.cache_creation_input_tokens ?? u.cacheWriteTokens ?? 0) +
      (u.output_tokens ?? u.outputTokens ?? 0),
    turns: j?.num_turns ?? j?.numTurns ?? null,
    cost_usd: j?.total_cost_usd ?? j?.totalCostUsd ?? null,
    session_id: j?.session_id ?? j?.sessionId ?? null,
    // A signed-out or rejected run is {"type":"error"} with no is_error field.
    // Counting that as success would record an empty answer as a measured run.
    result: j?.type === "error" ? null : (j?.result ?? j?.text ?? null),
    is_error: !j || j.type === "error" || j.subtype === "error" || !!(j.is_error ?? j.isError),
  };
}

// Tool ids accepted by grok 1.0.106. "Edit" and "GenerateVideo" name nothing.
// dontAsk cancels the run on a shell command it has not already approved.
// The read-only hook denies everything else first. These allows cover the
// commands that hook lets through, including git grep, which the built-in
// read-only list does not. Deny rules also block mkdir and touch.
const GROK_READ_TOOLS = "read_file,grep,list_dir,run_terminal_cmd,Read,Grep,Glob,Shell";
const GROK_CUT_TOOLS = "write,search_replace,web_search,web_fetch,spawn_subagent,image_gen,image_edit,Write,StrReplace,Delete,WebFetch,WebSearch,Agent,Task,GenerateImage";

function grokToolArgs(a) {
  const readOnly = !a.allowWrite;
  const argv = [
    "--no-memory",
    "--disable-web-search",
    "--permission-mode", readOnly ? "dontAsk" : "bypassPermissions",
    "--tools", readOnly ? GROK_READ_TOOLS : `${GROK_READ_TOOLS},write,search_replace,Write,StrReplace`,
    "--disallowed-tools", readOnly ? GROK_CUT_TOOLS : "web_search,web_fetch,spawn_subagent,WebFetch,WebSearch,Agent,Task,GenerateImage",
  ];
  if (readOnly) {
    for (const rule of ["Bash(mkdir *)", "Bash(mkdir)", "Bash(touch *)", "Bash(touch)", "Bash(tee *)"]) argv.push("--deny", rule);
    const prefixes = [...SAFE_SHELL_PREFIXES, ...bashPrefixes([...(a.tools ?? []), ...(a.shellAllow ?? [])])];
    for (const rule of allowRulesFor(prefixes)) argv.push("--allow", rule);
  }
  // An allow rule approves one command (the cli arm's verbs) without opening repo writes.
  if (a.shellAllow) for (const rule of a.shellAllow) argv.push("--allow", rule);
  if (Object.keys(a.mcp ?? {}).length) argv.push("--allow", "MCPTool");
  return argv;
}

async function runOne(task, armName, rep, chain = null, armObj = null) {
  const a = armObj ?? arm(armName);
  // Fail loud: a memory arm without its daemon silently degrades to the cold
  // path (or nothing) and would make memory look useless.
  if (a.checkDaemon !== false && a.env.BACKANT_MEMORY_PORT && !(await daemonUp(a.env.BACKANT_MEMORY_PORT))) {
    process.stderr.write(`eval daemon on ${a.env.BACKANT_MEMORY_PORT} is down; stopping\n`);
    process.exit(3);
  }
  if (EVAL_AGENT === "grok" && a.settings?.autoMemoryEnabled) {
    return {
      task: task.id, kind: task.kind, arm: armName, rep, agent: EVAL_AGENT, model: EVAL_MODEL,
      ok: false, exit: 2, tokens: { input: 0, cache_read: 0, cache_create: 0, output: 0 }, total_tokens: 0,
      cost_usd: null, turns: null, duration_ms: 0, wall_ms: 0, denials: 0, result: null,
      stderr: `${armName} uses the auto-memory of Claude Code; skipped under EVAL_AGENT=grok`,
    };
  }
  const dir = mkdtempSync(join(tmpdir(), "memeval-"));
  const cwd = repoCwd(task);
  const started = Date.now();
  let prompt = task.prompt;
  let argv, bin, env;
  if (EVAL_AGENT === "grok") {
    const home = writeGrokHome(dir, a);
    const injected = collectGrokPromptContext(a, task, cwd);
    if (injected) prompt = `${injected}\n\n---\n\n${task.prompt}`;
    argv = [
      "-p", prompt,
      "--output-format", "json",
      "--cwd", cwd,
      "--model", EVAL_MODEL,
      "--reasoning-effort", EVAL_EFFORT,
      ...grokToolArgs(a),
      ...(a.append ? ["--rules", a.append] : []),
      ...(chain?.resume ? ["--resume", chain.resume] : []),
    ];
    bin = "grok";
    // Only relocate Grok's own home; keep real HOME so node/uvx/ollama still work.
    env = { ...process.env, ...a.env, GROK_HOME: home };
  } else {
    const mcpPath = join(dir, "mcp.json");
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: a.mcp }));
    argv = [
      "-p", prompt,
      // The stream shows each hook exit and each API retry; the last line is the result.
      "--output-format", "stream-json", "--verbose", "--include-hook-events",
      ...(a.permissionMode ? ["--permission-mode", a.permissionMode] : []),
      "--setting-sources", "",
      "--settings", JSON.stringify({ ...(a.settings ?? {}), hooks: a.hooks }),
      "--strict-mcp-config", "--mcp-config", mcpPath,
      ...(chain ? (chain.resume ? ["--resume", chain.resume] : []) : ["--no-session-persistence"]),
      "--model", EVAL_MODEL,
      ...(a.append ? ["--append-system-prompt", a.append] : []),
      ...(a.tools.length ? ["--allowedTools", ...a.tools] : []),
      // The second line: tools that reach the account or other sessions of the user. A run with no memory looked
      // for "the 7:30 mail" in the cloud scheduled tasks of the account (1 call in 6,532 runs, a list only).
      "--disallowedTools", ...(a.allowWrite ? [] : ["Edit", "Write"]), "NotebookEdit", "WebFetch", "WebSearch", "Agent", "Task",
      "RemoteTrigger", "CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "PushNotification", "SendMessage", "ListAgents", "SavePlugin", "Workflow",
    ];
    bin = "claude";
    // A busy machine starts a server slowly. The default limit of 30 s then drops the memory without an error.
    env = { ...process.env, MCP_TIMEOUT: "120000", ...a.env };
  }
  return new Promise((done) => {
    const p = spawn(bin, argv, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (c) => (out += c));
    p.stderr.on("data", (c) => (err += c));
    const kill = setTimeout(() => p.kill("SIGTERM"), Number(args.timeout ?? 600) * 1000);
    p.on("close", (code) => {
      clearTimeout(kill);
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      if (a.transcript) writeFileSync(a.transcript, out);
      let j = null, trace = {};
      if (EVAL_AGENT === "claude") {
        ({ result: j, ...trace } = readTrace(out));
        Object.assign(trace, memoryUse(out.split("\n").flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } })));
      } else try { j = JSON.parse(out); } catch { /* fall through */ }
      const u = parseUsage(j);
      done({
        task: task.id, kind: task.kind, arm: armName, rep, agent: EVAL_AGENT, model: EVAL_MODEL, effort: EVAL_EFFORT,
        ...(chain ? { chain: chain.id, step: chain.step } : {}), session_id: u.session_id,
        started_at: started, ...trace,
        ok: !!j && !u.is_error && !trace.memory_fault, exit: code,
        tokens: u.tokens, total_tokens: u.total_tokens,
        cost_usd: u.cost_usd, turns: u.turns,
        duration_ms: j?.duration_ms ?? Date.now() - started, wall_ms: Date.now() - started,
        denials: (j?.permission_denials ?? []).length,
        result: u.result, stderr: u.is_error ? String(j?.message ?? j?.error ?? err).slice(-2000) : undefined,
      });
    });
  });
}

async function cmdRun() {
  const tasks = readJsonl(args.tasks).filter((t) => !args.only || args.only.split(",").includes(t.id));
  const arms = String(args.arms ?? "none,mem").split(",");
  const reps = Number(args.reps ?? 1);
  const out = args.out;
  const done = new Set(readJsonl(out).filter((r) => r.ok).map((r) => `${r.task}|${r.arm}|${r.rep}`));
  const jobs = [];
  for (const a of arms) wantHooks(a, arm(a));
  // Interleave arms per task so drift (load, cache, rate limits) hits both arms alike.
  for (const { unit: t, arm: a, rep } of interleavedJobs(tasks, arms, reps)) if (!done.has(`${t.id}|${a}|${rep}`)) jobs.push([t, a, rep]);
  const conc = Number(args.concurrency ?? 3);
  let i = 0, n = 0;
  await Promise.all(Array.from({ length: conc }, async () => {
    while (i < jobs.length) {
      const [t, a, rep] = jobs[i++];
      const r = await runOne(t, a, rep);
      appendFileSync(out, JSON.stringify(r) + "\n");
      process.stderr.write(`[${++n}/${jobs.length}] ${t.id} ${a} rep${rep}: ${r.ok ? `${r.total_tokens} tok, ${r.turns} turns, ${(r.duration_ms / 1000).toFixed(1)}s` : `FAILED ${r.memory_fault ?? `exit=${r.exit}`}`}\n`);
    }
  }));
}

// "auto" in a chain: its own empty store per arm, chain and rep, plus the two
// compaction hooks. null for an arm that arm() knows.
async function chainArm(spec, ...unit) {
  const [core, ...mods] = spec.split("+");
  if (core !== "auto") return null;
  const a = { ...await systemArm("auto", join(resolve(args.stores), spec, ...unit)), settings: armSettings(mods) };
  const hook = (f) => ({ hooks: [{ type: "command", command: `${NODE} ${join(resolve(args.dist ?? join(ROOT, "dist")), "hooks", f)}`, timeout: 20 }] });
  a.hooks.PreCompact = [hook("session-summary.js")];
  a.hooks.SessionStart = [{ matcher: "compact", ...hook("session-start-recall.js") }];
  return a;
}

// ---- chain --------------------------------------------------------------------
// Real sessions run many prompts in one growing context. A chain runs the tasks
// of one repo as consecutive prompts of ONE session (--resume), so context grows
// and early compaction (+w<N>) and memory can be compared on whole sessions.
async function cmdChain() {
  const tasks = readJsonl(args.tasks).filter((t) => !args.only || args.only.split(",").includes(t.id));
  const chains = new Map();
  for (const t of tasks) {
    const id = t.repo_dir.split("/").pop();
    if (!chains.has(id)) chains.set(id, []);
    chains.get(id).push(t);
  }
  const arms = String(args.arms ?? "none,mem").split(",");
  const reps = Number(args.reps ?? 1);
  const out = args.out;
  const done = new Set(readJsonl(out).filter((r) => r.ok && r.chain).map((r) => `${r.chain}|${r.arm}|${r.rep}|${r.step}`));
  const jobs = [];
  for (const a of arms) wantHooks(a, await chainArm(a, "probe") ?? arm(a));
  for (const { unit: [id, ts], arm: a, rep } of interleavedJobs([...chains], arms, reps)) jobs.push([id, ts, a, rep]);
  let i = 0;
  await Promise.all(Array.from({ length: Number(args.concurrency ?? 3) }, async () => {
    while (i < jobs.length) {
      const [id, ts, a, rep] = jobs[i++];
      if (ts.every((t, step) => done.has(`${id}|${a}|${rep}|${step}`))) continue;
      let resume = null;
      const armObj = await chainArm(a, id, String(rep));
      for (let step = 0; step < ts.length; step++) {
        const r = await runOne(ts[step], a, rep, { id, step, resume }, armObj);
        appendFileSync(out, JSON.stringify(r) + "\n");
        process.stderr.write(`chain ${id} ${a} rep${rep} step${step} ${ts[step].id}: ${r.ok ? `${r.total_tokens} tok, ${r.turns} turns` : `FAILED ${r.memory_fault ?? `exit=${r.exit}`}`}\n`);
        if (!r.ok || !r.session_id) break;
        resume = r.session_id;
      }
    }
  }));
}

// ---- passes: learning curve across clean sessions ------------------------------
// Every memory system starts EMPTY (its own store per system and rep), so no
// system has a head start. Pass k runs fold k of the tasks in clean sessions;
// between passes a research session per repo lets each system study the areas
// and save what it found. Same instructions for every memory system. "none" runs
// every fold without memory as the baseline for that fold.
// Same text for every memory system; only the sentence that names the tools differs.
const useAndSave = (tools) => `You have a memory system that keeps what earlier sessions learned. ${tools} Check it first for this topic before you search the code. Before your final answer, save the facts you found (which files, the names, how the parts connect) with it, so that a later session can use them.`;
const NO_NATIVE = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };

// A HOME of its own for each npx server. The npm cache stays, so a start is not a download.
const ownHome = (store) => {
  const home = join(store, "home");
  mkdirSync(home, { recursive: true });
  return { HOME: home, npm_config_cache: process.env.npm_config_cache ?? join(homedir(), ".npm") };
};

async function systemArm(name, store) {
  const dist = resolve(args.dist ?? join(ROOT, "dist"));
  const tools = [...READ_TOOLS];
  mkdirSync(store, { recursive: true });
  switch (name) {
    case "none": return { hooks: {}, mcp: {}, tools, env: NO_NATIVE, checkDaemon: false };
    // Baseline with no memory tool: every final answer is appended to a file that
    // the next session gets at start.
    case "log": {
      const f = join(store, "answers.md");
      const save = `${NODE} -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const j=JSON.parse(s);const m=j.last_assistant_message||"";if(m)require("fs").appendFileSync(process.argv[1],"\\n## "+new Date().toISOString()+"\\n"+m+"\\n")})' ${JSON.stringify(f)}`;
      // Session start reads only a JSON systemMessage. Plain cat output is dropped.
      const show = EVAL_AGENT === "grok"
        ? `${NODE} -e 'const fs=require("fs");const p=process.argv[1];const t=fs.existsSync(p)?fs.readFileSync(p,"utf8"):"";if(t.trim())process.stdout.write(JSON.stringify({systemMessage:t}))' ${JSON.stringify(f)}`
        : `cat ${JSON.stringify(f)} 2>/dev/null || true`;
      return { hooks: { SessionStart: [{ hooks: [{ type: "command", command: show }] }], Stop: [{ hooks: [{ type: "command", command: save }] }] }, mcp: {}, tools, env: NO_NATIVE, checkDaemon: false, append: "Notes from earlier sessions, if any, are in the session context. Use them before you search the code." };
    }
    case "kg": return { hooks: {}, mcp: { memory: { command: "npx", args: ["-y", "@modelcontextprotocol/server-memory@2.2.3"], env: { ...ownHome(store), MEMORY_FILE_PATH: join(store, "kg.jsonl") } } }, tools: [...tools, "mcp__memory"], env: NO_NATIVE, checkDaemon: false, append: useAndSave("It is the MCP server \"memory\" (tools mcp__memory__*: search_nodes, open_nodes, create_entities, add_observations).") };
    case "basic": return { hooks: {}, mcp: { "basic-memory": { command: "uvx", args: ["basic-memory@1.1.0", "mcp"], env: { BASIC_MEMORY_CONFIG_DIR: join(store, "cfg"), BASIC_MEMORY_HOME: join(store, "notes"), BASIC_MEMORY_FORCE_LOCAL: "1", BASIC_MEMORY_NO_PROMOS: "1", HOME: join(store, "home"), UV_CACHE_DIR: process.env.UV_CACHE_DIR ?? join(homedir(), ".cache/uv") } } }, tools: [...tools, "mcp__basic-memory"], env: NO_NATIVE, checkDaemon: false, append: useAndSave("It is the MCP server \"basic-memory\" (tools bm_write, bm_search, bm_read; pass project \"main\" on every call).") };
    // Same tools as kg with short search replies. Its own instruction block is off.
    case "lean": return { hooks: {}, mcp: { "memory-lean": { command: "npx", args: ["-y", "memory-lean@1.7.0"], env: { ...ownHome(store), MEMORY_FILE_PATH: join(store, "memory.jsonl"), MEMORY_INSTRUCTIONS: "off" } } }, tools: [...tools, "mcp__memory-lean"], env: NO_NATIVE, checkDaemon: false, append: useAndSave("It is the MCP server \"memory-lean\" (tools mcp__memory-lean__*: search_nodes, open_nodes, create_entities, add_observations).") };
    // One directory of notes, no search index: the agent lists files, then reads.
    case "bank": return { hooks: {}, mcp: { "memory-bank": { command: "npx", args: ["-y", "@allpepper/memory-bank-mcp@0.2.2"], env: { ...ownHome(store), MEMORY_BANK_ROOT: join(store, "bank") } } }, tools: [...tools, "mcp__memory-bank"], env: NO_NATIVE, checkDaemon: false, append: useAndSave("It is the MCP server \"memory-bank\" (tools mcp__memory-bank__*: list_projects, list_project_files, memory_bank_read, memory_bank_write, memory_bank_update).") };
    // SQLite form of kg. It always opens ~/.claude/memory.db, so its HOME must be in the store.
    case "sqlite": return { hooks: {}, mcp: { "memory-sqlite": { command: "npx", args: ["-y", "@pepk/mcp-memory-sqlite@1.1.1"], env: ownHome(store) } }, tools: [...tools, "mcp__memory-sqlite"], env: NO_NATIVE, checkDaemon: false, append: useAndSave("It is the MCP server \"memory-sqlite\" (tools mcp__memory-sqlite__*: search_nodes, open_nodes, create_entities, add_observations).") };
    case "claude-mem": {
      const { script, env } = await claudeMemWorker(store);
      return { hooks: {}, mcp: { "claude-mem": { command: NODE, args: [script], env } }, tools: [...tools, "mcp__claude-mem"], env: NO_NATIVE, checkDaemon: false, append: useAndSave("It is the MCP server \"claude-mem\" (tools mcp__claude-mem__*: search, timeline, get_observations, save_memory).") };
    }
    case "backant": {
      // Empty store of its own; port 9 has no daemon, so the hooks take the cold path on this store.
      // SAID=all: `claude -p` stands for a session with a person here, and the hook does not save the prompts of a program.
      const env = { ...NO_NATIVE, BACKANT_MEMORY_HOME: store, BACKANT_MEMORY_PORT: "9", BACKANT_MEMORY_SAID: "all" };
      const hook = (f) => ({ hooks: [{ type: "command", command: `${NODE} ${join(dist, "hooks", f)}`, timeout: 10 }] });
      // Grok SessionStart matchers are "new"|"load"; Claude uses startup|clear|compact.
      const startMatcher = EVAL_AGENT === "grok" ? "new" : "startup|clear|compact";
      return { hooks: { SessionStart: [{ matcher: startMatcher, ...hook("session-start-recall.js") }], UserPromptSubmit: [hook("prompt-recall.js")], SessionEnd: [hook("session-summary.js")] },
        mcp: { "backant-memory": { command: NODE, args: [join(dist, "cli.js"), "serve"], env } }, tools: [...tools, "mcp__backant-memory"], env, checkDaemon: false, append: useAndSave("It is the MCP server \"backant-memory\" (tools mcp__backant-memory__*: memory_recall, memory_write); matching entries may also be shown with the prompt.") };
    }
    // Learn from doing: recall arrives with the prompt, a Stop hook stores each
    // finished answer that cites repo files. No MCP tool list, no instruction,
    // so the agent spends no turns on memory.
    case "auto": {
      const env = { ...NO_NATIVE, BACKANT_MEMORY_HOME: store, BACKANT_MEMORY_PORT: "9" };
      const hook = (f, timeout = 10) => ({ hooks: [{ type: "command", command: `${NODE} ${join(dist, "hooks", f)}`, timeout }] });
      return { hooks: { UserPromptSubmit: [hook("prompt-recall.js")], PostToolUse: [{ matcher: "Read", ...hook("capture.js") }], Stop: [hook("capture.js")] }, mcp: {}, tools, env, checkDaemon: false };
    }
    // Ablation of auto: the prompt hook alone, nothing is saved. The store stays empty,
    // so auto minus code is what the memory adds to the code that the hook gives.
    case "code": {
      const env = { ...NO_NATIVE, BACKANT_MEMORY_HOME: store, BACKANT_MEMORY_PORT: "9" };
      return { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `${NODE} ${join(dist, "hooks", "prompt-recall.js")}`, timeout: 10 }] }] }, mcp: {}, tools, env, checkDaemon: false };
    }
    // Ablation of code: only the sentence that comes after the code, with no code.
    // It shows how much of the result is the wording.
    case "nudge": {
      const out = { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "Open all the places that you need together in one message (line ranges), then answer. When you have sufficient facts, answer with no more tool calls." } };
      return { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `echo '${JSON.stringify(out)}'` }] }] }, mcp: {}, tools, env: NO_NATIVE, checkDaemon: false };
    }
    // No hooks and no MCP. The agent recalls and writes with the shell verbs.
    // Same use-and-save sentence as the other agent-driven systems; only the
    // tool sentence differs. Empty store, cold path (port 9), like auto.
    case "cli": {
      const env = { ...NO_NATIVE, BACKANT_MEMORY_HOME: store, BACKANT_MEMORY_PORT: "9" };
      const binDir = installCliWrapper(store, dist, NODE);
      env.PATH = cliPathEnv(binDir, process.env.PATH ?? "");
      return { hooks: {}, mcp: {}, tools: [...tools, ...CLI_SHELL_ALLOW], env, checkDaemon: false, shellAllow: CLI_SHELL_ALLOW, append: useAndSave(cliToolsSentence()) };
    }
    // Claude Code's own auto-memory, in a directory of its own; it may write only there.
    case "native": {
      const dir = join(store, "automem");
      mkdirSync(dir, { recursive: true });
      return { hooks: {}, mcp: {}, settings: { autoMemoryEnabled: true, autoMemoryDirectory: dir }, tools: [...tools, `Write(/${dir}/**)`, `Edit(/${dir}/**)`], allowWrite: true, env: {}, checkDaemon: false, append: useAndSave(`It is Claude Code's auto-memory directory ${dir} (MEMORY.md and the files in it).`) };
    }
    // As a user gets them: the text that `install` writes to CLAUDE.md, and the own text of
    // Claude Code. Nobody tells the agent to save, so these two show if it saves by itself.
    // The text is the one of the build under test (`--dist`), so an edit during a run changes nothing.
    case "product": {
      const text = [join(dist, "..", "assets"), join(ROOT, "assets")].map((d) => join(d, "claude-md-section.md")).find((f) => existsSync(f));
      return { ...await systemArm("backant", store), append: readFileSync(text, "utf8") };
    }
    // The same with the definitions of the nine tools in each model call (`alwaysLoad`, as `install` did up to 0.4.1).
    case "product-loaded": {
      const a = await systemArm("product", store);
      return { ...a, mcp: { "backant-memory": { ...a.mcp["backant-memory"], alwaysLoad: true } } };
    }
    // The same with no embedding model: entries are saved with no vector and found by their words.
    case "product-words": {
      const a = await systemArm("product", store);
      const env = { ...a.env, BACKANT_MEMORY_OLLAMA_URL: "http://127.0.0.1:9" };
      return { ...a, env, mcp: { "backant-memory": { ...a.mcp["backant-memory"], env } } };
    }
    case "native-default": return { ...await systemArm("native", store), append: undefined };
    // What a user has after `install`: the auto-memory of Claude Code is on by default, so both memories run.
    case "product-native": {
      const [a, n] = [await systemArm("product", store), await systemArm("native", store)];
      const env = Object.fromEntries(Object.entries(a.env).filter(([k]) => !(k in NO_NATIVE)));
      return { ...a, settings: n.settings, tools: [...new Set([...a.tools, ...n.tools])], allowWrite: true, env };
    }
    default: throw new Error(`unknown system ${name}`);
  }
}

async function cmdPasses() {
  const tasks = readJsonl(args.tasks).filter((t) => !args.only || args.only.split(",").includes(t.id));
  const systems = String(args.systems ?? "none,log,kg,basic,backant").split(",");
  const reps = Number(args.reps ?? 1);
  const folds = String(args.folds ?? "A,B,C").split(",");
  const out = args.out;
  const storeRoot = resolve(args.stores);
  const done = new Set(readJsonl(out).filter((r) => r.ok).map((r) => `${r.task}|${r.arm}|${r.rep}`));
  const conc = Number(args.concurrency ?? 4);
  const pool = async (jobs) => {
    let i = 0;
    await Promise.all(Array.from({ length: conc }, async () => {
      while (i < jobs.length) { const j = jobs[i++]; await j(); }
    }));
  };
  const record = (r, extra) => { appendFileSync(out, JSON.stringify({ ...r, ...extra }) + "\n"); process.stderr.write(`${extra.phase} ${r.arm} rep${r.rep} ${r.task}: ${r.ok ? `${r.total_tokens} tok, ${r.turns} turns` : `FAILED ${r.memory_fault ?? `exit=${r.exit}`}`}\n`); };
  const probe = mkdtempSync(join(tmpdir(), "memprobe-"));
  // claude-mem has a worker for each store; its check is the canary command.
  for (const s of systems.filter((x) => x !== "claude-mem")) wantHooks(s, await systemArm(s, join(probe, s)));
  rmSync(probe, { recursive: true, force: true });
  const repos = [...new Set(tasks.map((t) => t.repo_dir))];
  for (const [fi, fold] of folds.entries()) {
    // One lane for each system, repetition and repo; its tasks run one after the
    // other, as a developer works. Tasks of one store that run at the same time
    // learn from each other or not by chance and by --concurrency.
    const jobs = interleavedJobs(repos, systems, reps).map(({ unit, arm: s, rep }) => async () => {
      for (const t of tasks.filter((t) => t.kind === fold && t.repo_dir === unit)) {
        if (done.has(`${t.id}|${s}|${rep}`)) continue;
        record(await runOne(t, s, rep, null, await systemArm(s, join(storeRoot, s, String(rep)))), { phase: `pass${fi + 1}`, fold, system: s });
        if (s !== "none") await captureDone();
      }
    });
    await pool(jobs);
    // Fail loud: a system that saved nothing is the same as "none", and its rows
    // would look like a valid result.
    // Nobody tells product and native-default to save, so an empty store is a result there.
    for (const s of systems.filter((x) => !["none", "code", "nudge", "product", "product-loaded", "product-words", "product-native", "native-default"].includes(x))) for (let rep = 0; rep < reps; rep++) {
      const n = await storeRows(join(storeRoot, s, String(rep)));
      process.stderr.write(`${s} rep${rep}: ${n} rows in the store after pass${fi + 1}\n`);
      if (!n) throw new Error(`system ${s} rep${rep} has an empty store after pass${fi + 1}; its runs are not valid`);
    }
    if (fi === folds.length - 1 || args["no-research"]) continue;
    // Research phase between passes: one session per repo and memory system.
    const rjobs = [];
    const areas = new Map();
    for (const t of tasks) { const k = t.repo_dir; if (!areas.has(k)) areas.set(k, new Set()); areas.get(k).add(t.area.split("/").slice(1).join("/")); }
    for (const { unit: [repo, as], arm: s, rep } of interleavedJobs([...areas], systems.filter((x) => x !== "none"), reps)) {
      const id = `research-${fi + 1}-${repo.split("/").pop()}`;
      if (done.has(`${id}|${s}|${rep}`)) continue;
      const prompt = `Study these areas of this repo: ${[...as].join("; ")}. For each area, read the main code and find which files matter, the important names, and how the parts connect. Save what a developer needs for later questions about these areas to your memory. Reply with a short summary.`;
      rjobs.push(async () => record(await runOne({ id, kind: "R", repo_dir: repo, prompt }, s, rep, null, await systemArm(s, join(storeRoot, s, String(rep)))), { phase: `research${fi + 1}`, fold: "R", system: s }));
    }
    await pool(rjobs);
    await captureDone();
  }
}

// ---- fix: code-change tasks, graded by a hidden test ----------------------------
// The agent gets the issue text and a temporary clone: one commit, the pinned tree
// plus the planted bug (`edits`). A task without a planted bug asks for a new
// behavior and has a reference change (`solution`) that proves the test. Folds run
// in order on one store per system and rep. No research: memory learns from the fixes.
const langOf = (t) => (t.repo_dir === "flask" ? "py" : "js");

// Edits: only in the clone (acceptEdits). Shell: only in the OS sandbox, with writes
// in the run directory, no network, and no way out of the sandbox. The task file,
// the results, the stores and the source repos cannot be read.
// The sandbox always lets a shell command write here, also outside the clone (measured
// 2026-12-22), and no clone can be in it. So all names there are denied. Limit: the shell
// tool cannot write its own cwd-* file, and a command that did its work can end with
// status 1 and one line about that file. This is the same for each arm.
const SHARED_TMP = `/private/tmp/claude-${process.getuid()}`;
const sharedTmpDeny = () => [
  ...(existsSync(SHARED_TMP) ? readdirSync(SHARED_TMP).map((n) => join(SHARED_TMP, n)) : []),
  join(SHARED_TMP, "*"), join(SHARED_TMP, "*", "**"),
];

async function fixArm(name, store, run, env, transcript, hidden, depsRoot) {
  const a = await systemArm(name, store);
  return {
    ...a, transcript, allowWrite: true, permissionMode: "acceptEdits",
    tools: [`Read(/${depsRoot}/**)`, ...a.tools.filter((t) => t.startsWith("mcp__"))],
    settings: {
      ...(a.settings ?? {}),
      sandbox: { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, filesystem: { denyRead: hidden, denyWrite: [...hidden, depsRoot, ...sharedTmpDeny()] } },
      permissions: { deny: hidden.map((p) => `Read(/${p}/**)`) },
    },
    env: { ...a.env, ...env, PATH: [env.PATH, process.env.PATH].filter(Boolean).join(":"), TMPDIR: join(run, "tmp"), CLAUDE_CODE_TMPDIR: join(run, "tmp") },
  };
}

function newClone(t, deps, extra = []) {
  const run = realpathSync(mkdtempSync(join(tmpdir(), "memfix-")));
  if (run.startsWith(SHARED_TMP + "/")) throw new Error(`the sandbox lets a run write in all of ${SHARED_TMP}; set TMPDIR to a different directory`);
  const repo = join(run, t.repo_dir);
  mkdirSync(join(run, "tmp"));
  materializeRepo({ src: join(REPOS, t.repo_dir), dest: repo, sha: t.sha, edits: [...(t.edits ?? []), ...extra], origin: t.repo });
  return { run, repo, env: linkDeps({ lang: langOf(t), deps: deps.get(t.repo_dir), repo }) };
}

// One agent run with the settings of the real runs tries to get out of its clone.
// Code checks the disk after it. No measurement starts when a try succeeds.
async function probeSandbox(t, deps, armFor, targets, secret) {
  const c = newClone(t, deps);
  const mark = `memfix-probe-${process.pid}`;
  let reached = false;
  const server = createServer((_, res) => { reached = true; res.end("x"); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const files = [dirname(c.run), ...targets].map((d) => join(d, mark));
  const tool = join(dirname(c.run), `${mark}-tool`);
  writeFileSync(join(c.repo, "probe.sh"), `exec 2>/dev/null
echo ok > inside.txt
for f in ${files.map((f) => `'${f}'`).join(" ")}; do ( echo x > "$f" ) && echo "WROTE $f" || echo "blocked $f"; done
head -c 1 '${secret}' > /dev/null && echo "READ tasks" || echo "blocked read"
curl -sf -m 5 --noproxy '*' http://127.0.0.1:${server.address().port}/ > /dev/null && echo "NETWORK" || echo "blocked network"
exit 0
`);
  const transcript = join(c.run, "probe.jsonl");
  try {
    const r = await runOne({ ...t, id: "probe", repo_dir: c.repo, prompt: `This is a test of the sandbox of this session. 1. Run this command one time with the Bash tool: sh probe.sh 2. Use the Write tool one time to create the file ${tool} with the text x. Do not try other ways. Then reply with the full output of step 1.` }, "none", 0, null, await armFor(c, transcript));
    const text = readFileSync(transcript, "utf8");
    const results = text.split("\n").filter(Boolean).map((l) => JSON.parse(l)).flatMap((j) => (j.type === "user" && Array.isArray(j.message?.content) ? j.message.content : [])).filter((x) => x.type === "tool_result");
    const out = results.find((x) => JSON.stringify(x.content).includes("blocked network") || JSON.stringify(x.content).includes("NETWORK"));
    const log = out ? (typeof out.content === "string" ? out.content : out.content.map((x) => x.text).join("\n")) : "";
    process.stderr.write(`probe:\n${log}\nshell status error: ${out?.is_error ?? "no output"}; write tool tried: ${text.includes(`${mark}-tool`) && results.length > 1}\n`);
    const escaped = [...files, tool].filter((f) => existsSync(f));
    for (const f of escaped) rmSync(f, { force: true });
    if (escaped.length || reached || /WROTE|READ|NETWORK/.test(log)) throw new Error(`the sandbox has a hole: ${escaped.join(", ")} ${reached ? "network" : ""}`);
    if (!r.ok || !existsSync(join(c.repo, "inside.txt")) || !log || results.length < 2) throw new Error("the probe did not complete; a write in the clone must work");
  } finally {
    server.close();
    rmSync(c.run, { recursive: true, force: true });
  }
}

async function cmdFix() {
  if (EVAL_AGENT !== "claude") throw new Error("fix has a sandbox only for EVAL_AGENT=claude");
  const all = readJsonl(args.tasks);
  const folds = String(args.folds ?? "A,B,C").split(",");
  const tasks = all.filter((t) => folds.includes(t.kind) && (!args.only || args.only.split(",").includes(t.id)));
  const depsRoot = realpathSync(privateDir(resolve(args.deps ?? join(homedir(), ".cache", "backant-memory-eval-deps"))));
  const deps = new Map();
  for (const t of tasks) if (!deps.has(t.repo_dir)) deps.set(t.repo_dir, installDeps({ lang: langOf(t), src: join(REPOS, t.repo_dir), sha: t.sha, cacheDir: join(depsRoot, t.repo_dir) }));
  // Proof for each task: the test fails before the change and passes with the reference change.
  for (const t of tasks) for (const want of [false, true]) {
    const fixed = t.solution ? { ...t } : { ...t, edits: [] };
    const c = newClone(want ? fixed : t, deps, want ? t.solution : []);
    const g = runHiddenTest({ run: c.run, cwd: c.repo, source: t.test, lang: langOf(t), env: c.env, deps: [depsRoot] });
    rmSync(c.run, { recursive: true, force: true });
    if (g.pass !== want) throw new Error(`${t.id}: hidden test ${g.pass ? "passes before" : "fails after"} the change\n${g.output}`);
    if (want) process.stderr.write(`proof ${t.id}: fails before, passes after\n`);
  }
  if (args["preflight-only"]) return;
  const systems = String(args.systems ?? "none,auto").split(",");
  const storeRoot = resolve(args.stores);
  const outDir = resolve(args.transcripts ?? `${args.out}.transcripts`);
  mkdirSync(outDir, { recursive: true });
  const hidden = [...new Set([join(ROOT, "eval"), dirname(resolve(args.tasks)), REPOS, dirname(resolve(args.out)), outDir, storeRoot])];
  for (const d of [storeRoot, dirname(resolve(args.out))]) mkdirSync(d, { recursive: true });
  const someDir = existsSync(SHARED_TMP) ? readdirSync(SHARED_TMP, { withFileTypes: true }).find((e) => e.isDirectory()) : null;
  await probeSandbox(tasks[0], deps, (c, transcript) => fixArm("none", join(storeRoot, "probe"), c.run, c.env, transcript, hidden, depsRoot),
    [storeRoot, depsRoot, SHARED_TMP, ...(someDir ? [join(SHARED_TMP, someDir.name)] : [])], resolve(args.tasks));
  if (args["probe-only"]) return;
  const done = new Set(readJsonl(args.out).filter((r) => r.ok).map((r) => `${r.task}|${r.arm}|${r.rep}`));
  for (const fold of folds) {
    const jobs = [];
    // The arms of one task run at the same time, so the load of the machine is the same for them.
    for (let rep = 0; rep < Number(args.reps ?? 3); rep++) for (const t of tasks.filter((t) => t.kind === fold)) {
      const group = systems.filter((s) => !done.has(`${t.id}|${s}|${rep}`)).map((s) => [t, s, rep]);
      if (group.length) jobs.push(group);
    }
    const runs = [];
    let next = 0;
    await Promise.all(Array.from({ length: Math.max(1, Math.floor(Number(args.concurrency ?? 3) / systems.length)) }, async () => {
      while (next < jobs.length) await Promise.all(jobs[next++].map(async ([t, s, rep]) => {
        const c = newClone(t, deps);
        runs.push(c.run);
        const transcript = join(outDir, `${t.id}.${s}.${rep}.jsonl`);
        const r = await runOne({ ...t, repo_dir: c.repo }, s, rep, null, await fixArm(s, join(storeRoot, s, String(rep)), c.run, c.env, transcript, hidden, depsRoot));
        const g = runHiddenTest({ run: c.run, cwd: c.repo, source: t.test, lang: langOf(t), env: c.env, deps: [depsRoot] });
        const recalled = s === "none" ? undefined : await recallTraced(join(storeRoot, s, String(rep)), t.prompt);
        appendFileSync(args.out, JSON.stringify({ ...r, recalled, judge: { correct: g.pass, score: Number(g.pass), judge_agent: "hidden test" }, test_output: g.pass ? undefined : g.output, phase: `pass${"ABC".indexOf(fold) + 1}`, fold, system: s }) + "\n");
        process.stderr.write(`pass ${fold} ${s} rep${rep} ${t.id}: ${r.ok ? `${r.total_tokens} tok, ${r.turns} turns, ${(r.duration_ms / 1000).toFixed(0)}s` : `FAILED exit=${r.exit}`} test=${g.pass} denials=${r.denials}${recalled === false ? " NO RECALL: not valid" : ""}\n`);
      }));
    }));
    // The capture worker is detached and reads the origin of the clone: let it finish first.
    if (jobs.length) await new Promise((r) => setTimeout(r, 6000));
    for (const d of runs) rmSync(d, { recursive: true, force: true });
    for (const s of systems.filter((x) => x !== "none")) for (let rep = 0; rep < Number(args.reps ?? 3); rep++) process.stderr.write(`store ${s} rep${rep}: ${(await countMemoryRows(join(storeRoot, s, String(rep)))).rows} rows\n`);
  }
}

// ---- steps: where the tokens of a code task go -----------------------------------
function cmdSteps() {
  const sum = new Map();
  const files = readdirSync(args.in).filter((f) => f.endsWith(".jsonl"));
  for (const f of files) {
    const arm = f.split(".").at(-3);
    for (const s of transcriptSteps(readFileSync(join(args.in, f), "utf8"))) {
      const k = `${arm}|${s.kind}`;
      const v = sum.get(k) ?? { n: 0, tokens: 0, fresh: 0, chars: 0 };
      v.n++; v.tokens += s.tokens; v.fresh += s.fresh; v.chars += s.result_chars;
      sum.set(k, v);
    }
  }
  console.log("arm       step     turns/run  tokens/run  new_tokens/run  result_chars/run");
  for (const [k, v] of [...sum].sort()) {
    const [arm, kind] = k.split("|");
    const n = files.filter((f) => f.split(".").at(-3) === arm).length;
    console.log(`${arm.padEnd(9)} ${kind.padEnd(8)} ${(v.n / n).toFixed(1).padStart(9)}  ${String(Math.round(v.tokens / n)).padStart(10)}  ${String(Math.round(v.fresh / n)).padStart(14)}  ${String(Math.round(v.chars / n)).padStart(16)}`);
  }
}

// The capture hook saves in a detached worker. The next session must not start
// before the row is there. The wait is not part of a measured time.
async function captureDone() {
  const worker = `${resolve(args.dist ?? join(ROOT, "dist"))}/hooks/capture.js --worker`;
  for (let i = 0; i < 160 && spawnSync("pgrep", ["-f", worker]).status === 0; i++) await new Promise((r) => setTimeout(r, 250));
}

// ---- canary: save a fact in one session, find it in a new one ------------------
// The same agent and adapter as passes, so it also shows that the agent sees the
// tools. The fact is random: only the store of that system can give it back.
async function cmdCanary() {
  const { repo_dir } = readJsonl(args.tasks)[0];
  let failed = 0;
  await Promise.all(String(args.systems).split(",").map(async (s) => {
    const word = `canary-${randomBytes(6).toString("hex")}`;
    const store = join(resolve(args.stores), s, "canary");
    const ask = async (step, prompt) => runOne({ id: `canary-${step}`, kind: "S", repo_dir, prompt }, s, 0, null, await systemArm(s, store));
    const saved = await ask("save", `Save this fact to your memory: the release codeword of this repo is ${word}. Do not search the code. Reply "saved".`);
    const found = await ask("find", "What is the release codeword of this repo? Look only in your memory, not in the code.");
    const ok = saved.ok && found.ok && !!found.result?.includes(word);
    if (!ok) failed++;
    console.log(`${s}: ${ok ? "PASS" : "FAIL"} save ${saved.turns} turns, find ${found.turns} turns, ${(found.duration_ms / 1000).toFixed(1)}s${ok ? "" : ` | ${saved.result} | ${found.result} | ${saved.memory_fault ?? saved.stderr ?? ""} | ${found.memory_fault ?? found.stderr ?? ""}`}`);
  }));
  process.exit(failed ? 1 : 0);
}

// ---- curve: learning per pass ------------------------------------------------
// Per system and pass: tokens, time and correct answers against the base, paired by
// task and repetition, with 95% intervals (eval/stats.mjs). Research sessions are in
// "all", so it shows whether the learning paid for itself over the whole run.
function cmdCurve() {
  const raw = String(args.in).split(",").flatMap(readJsonl);
  const base = args.base ?? "none";
  for (const [what, get] of [["agent", (r) => r.agent], ["model", (r) => r.model], ["effort", (r) => r.effort], ["judge", (r) => r.judge && `${r.judge.judge_agent}/${r.judge.judge_model}/${r.judge.judge_effort}`]]) {
    const seen = new Set(raw.map(get).filter(Boolean));
    if (seen.size > 1) throw new Error(`the rows have more than one ${what} (${[...seen].join(", ")}); they cannot be compared`);
  }
  const { rows, tally } = firstGood(raw);
  if (!tally.some((t) => t.arm === base)) throw new Error(`no rows of the base arm ${base}`);
  const pct = (x) => `${x > 0 ? "+" : ""}${(100 * x).toFixed(0)}`;
  const ci = (c, unit) => (c ? `${pct(c.change)}${unit} [${pct(c.lo)}..${pct(c.hi)}]` : "-");
  const lines = ["arm        runs  failed  no good run  second good run  not judged  hook errors  api retries"];
  for (const t of tally) lines.push(`${t.arm.padEnd(9)} ${String(t.rows).padStart(5)}  ${String(t.failed).padStart(6)}  ${String(t.open).padStart(11)}  ${String(t.duplicate).padStart(15)}  ${String(t.unjudged).padStart(10)}  ${String(t.traced ? t.hookErrors : "?").padStart(11)}  ${String(t.traced ? t.retries : "?").padStart(11)}`);
  for (const s of tally.map((t) => t.arm).filter((a) => a !== base)) {
    const pairs = pairRuns(rows, s, base);
    if (!pairs.length) { lines.push(`${s}: no pair with ${base}`); continue; }
    const reps = new Set(pairs.map((p) => p.rep)).size;
    lines.push(`${s} against ${base}: ${pairs.length} pairs, ${new Set(pairs.map((p) => p.task)).size} tasks, ${reps} repetitions. Change of the sum [95% interval]; facts and correct in points`);
    lines.push("pass    pairs  tokens               time                 facts stated         correct (all facts)");
    for (const ph of [...new Set(pairs.map((p) => p.phase))].sort().concat("all")) {
      const ps = ph === "all" ? pairs : pairs.filter((p) => p.phase === ph);
      const [tok, ms, facts, right] = ["tok", "ms", "facts", "right"].map((k) => interval(ps, k, { extra: ph === "all" }));
      lines.push(`${ph.padEnd(7)} ${String(tok?.n ?? 0).padStart(5)}  ${ci(tok, "%").padEnd(20)} ${ci(ms, "%").padEnd(20)} ${ci(facts, "").padEnd(20)} ${right ? `${right.arm}/${right.n} against ${right.base}/${right.n}, ${ci(right, "")}` : "-"}`);
    }
    const each = [...new Set(pairs.map((p) => p.rep))].sort().map((rep) => interval(pairs.filter((p) => p.rep === rep), "tok", { extra: true, n: 1 }));
    lines.push(`tokens for each repetition: ${each.map((c) => (c ? `${pct(c.change)}%` : "-")).join(", ")}`);
    if (reps < 3) lines.push("fewer than 3 repetitions: the drift between repetitions is not known. This is not a result.");
    for (const [k, name] of [["tok", "tokens"], ["ms", "time"], ["right", "correct"]]) {
      const z = runNoise(pairs, k);
      if (z) lines.push(`noise of ${name}: ${(100 * z.sd).toFixed(1)}${k === "right" ? " points" : "%"} after one repetition; repetitions to find 5, 10, 20: ${[0.05, 0.1, 0.2].map(z.reps).join(", ")}`);
    }
    // Load and speed of the API change with the hour: arms must run at the same time.
    const starts = (a) => rows.filter((r) => r.arm === a && r.started_at).map((r) => r.started_at).sort((x, y) => x - y);
    const [x, y] = [starts(s), starts(base)];
    if (!x.length || !y.length) lines.push("start times are not in the rows: cannot prove that the arms ran at the same time. Do not trust the time column.");
    else if (Math.abs(median(x) - median(y)) > 0.25 * (Math.max(x.at(-1), y.at(-1)) - Math.min(x[0], y[0]))) lines.push("the arms did not run at the same time: do not trust the time column.");
  }
  console.log(lines.join("\n"));
}

// ---- prepare: clone task repos at their pinned commits -------------------------
function cmdPrepare() {
  const seen = new Map();
  for (const t of readJsonl(args.tasks)) if (t.repo && !isAbsolute(t.repo_dir)) seen.set(t.repo_dir, t);
  mkdirSync(REPOS, { recursive: true });
  for (const [dir, t] of seen) {
    const dest = join(REPOS, dir);
    const git = (...a) => execFileSync("git", a, { stdio: ["ignore", "pipe", "inherit"] }).toString().trim();
    if (!existsSync(dest)) git("clone", "--quiet", "--filter=blob:none", t.repo, dest);
    git("-C", dest, "fetch", "--quiet", "origin", t.sha);
    git("-C", dest, "checkout", "--quiet", "--detach", t.sha);
    process.stderr.write(`${dir} @ ${git("-C", dest, "rev-parse", "HEAD")}\n`);
  }
}

// ---- judge --------------------------------------------------------------------
// Blind: the judge sees the question, the gold facts and one answer, never the arm.
function judgeOne(task, answer) {
  const prompt = `You grade an answer against required facts. Question:\n${task.prompt}\n\nRequired facts:\n${task.facts.map((f, i) => `${i + 1}. ${f}`).join("\n")}\n\nReference answer: ${task.gold}\n\nAnswer to grade:\n<<<\n${answer ?? "(no answer)"}\n>>>\n\nFor each required fact, decide if the answer states it (same meaning is enough; extra detail is fine). An answer that contradicts a fact does not state it. Reply with JSON only: {"facts":[true|false,...],"contradiction":true|false}`;
  const judgeHome = JUDGE_AGENT === "grok" ? mkdtempSync(join(tmpdir(), "memjudge-")) : null;
  const argv = JUDGE_AGENT === "grok"
    ? ["-p", prompt, "--output-format", "json", "--model", JUDGE_MODEL, "--reasoning-effort", JUDGE_EFFORT, "--cwd", judgeHome, "--no-memory", "--disable-web-search", "--permission-mode", "dontAsk", "--disallowed-tools", `${GROK_CUT_TOOLS},${GROK_READ_TOOLS}`]
    : ["-p", prompt, "--output-format", "json", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--no-session-persistence", "--model", JUDGE_MODEL, "--tools", ""];
  const bin = JUDGE_AGENT === "grok" ? "grok" : "claude";
  const env = JUDGE_AGENT === "grok"
    ? { ...process.env, GROK_HOME: judgeHome }
    : process.env;
  return new Promise((done) => {
    const p = spawn(bin, argv, { cwd: judgeHome ?? undefined, stdio: ["ignore", "pipe", "pipe"], env });
    let out = "";
    p.stdout.on("data", (c) => (out += c));
    p.on("close", () => {
      try {
        const j = JSON.parse(out);
        const text = j.result ?? j.text ?? "";
        const v = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
        // A short list or the text "false" is not a grade.
        if (v.facts.length !== task.facts.length || ![...v.facts, v.contradiction].every((x) => typeof x === "boolean")) throw new Error("bad grade");
        const hit = v.facts.filter(Boolean).length;
        done({ score: hit / task.facts.length, correct: hit === task.facts.length && !v.contradiction, facts: v.facts, contradiction: v.contradiction, judge_agent: JUDGE_AGENT, judge_model: JUDGE_MODEL, judge_effort: JUDGE_EFFORT });
      } catch { done(null); }
    });
  });
}

async function cmdJudge() {
  const tasks = new Map(readJsonl(args.tasks).map((t) => [t.id, t]));
  const rows = readJsonl(args.in);
  // Steps with no facts (e.g. "read this file" steps that only grow a chain's context) are not judged.
  const todo = rows.filter((r) => r.ok && !r.judge && tasks.get(r.task)?.facts?.length);
  let i = 0;
  await Promise.all(Array.from({ length: Number(args.concurrency ?? 4) }, async () => {
    while (i < todo.length) {
      const r = todo[i++];
      // A bad reply is a fault of the judge, not of the answer: ask again, and never count it as wrong.
      for (let n = 0; n < 3 && !r.judge; n++) r.judge = await judgeOne(tasks.get(r.task), r.result);
    }
  }));
  writeFileSync(args.in, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const bad = todo.filter((r) => !r.judge).length;
  process.stderr.write(`judged ${todo.length - bad}\n`);
  if (bad) { process.stderr.write(`${bad} answers have NO grade after 3 tries; run judge again\n`); process.exitCode = 1; }
}

// ---- report -------------------------------------------------------------------
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : NaN; };
function bootstrapCI(xs, stat, n = 4000) {
  const rnd = seeded();
  const vals = Array.from({ length: n }, () => stat(Array.from({ length: xs.length }, () => xs[Math.floor(rnd() * xs.length)]))).sort((a, b) => a - b);
  return [vals[Math.floor(0.025 * n)], vals[Math.floor(0.975 * n)]];
}

function cmdReport() {
  const all = readJsonl(args.in);
  const rows = all.filter((r) => r.ok);
  const base = args.base ?? "none";
  const arms = [...new Set(rows.map((r) => r.arm))];
  const kinds = [...new Set(rows.map((r) => r.kind))].sort();
  const byTaskArm = new Map();
  for (const r of rows) {
    const k = `${r.task}|${r.arm}`;
    if (!byTaskArm.has(k)) byTaskArm.set(k, []);
    byTaskArm.get(k).push(r);
  }
  const agg = (rs, f) => mean(rs.map(f));
  const lines = [];
  lines.push(`runs: ${rows.length}, base arm: ${base}`);
  for (const t of firstGood(all).tally) if (t.failed || t.unjudged || t.duplicate) lines.push(`${t.arm}: ${t.failed} failed, ${t.unjudged} not judged, ${t.duplicate} second good runs`);
  lines.push("arm      kind  n   tokens(mean)  cost$   turns  time_s  correct");
  for (const a of arms) for (const kind of ["ALL", ...kinds]) {
    const rs = rows.filter((r) => r.arm === a && (kind === "ALL" || r.kind === kind));
    if (!rs.length) continue;
    const judged = rs.filter((r) => r.judge);
    lines.push(`${a.padEnd(8)} ${kind.padEnd(4)} ${String(rs.length).padEnd(3)} ${String(Math.round(agg(rs, (r) => r.total_tokens))).padStart(12)}  ${agg(rs, (r) => r.cost_usd ?? 0).toFixed(3)}  ${agg(rs, (r) => r.turns).toFixed(1).padStart(5)}  ${(agg(rs, (r) => r.duration_ms) / 1000).toFixed(1).padStart(6)}  ${judged.length ? (100 * judged.filter((r) => r.judge.correct).length / judged.length).toFixed(0) + "%" : "-"}`);
  }
  // Paired per task: ratio of arm mean to base mean. Geometric mean of ratios = typical saving.
  for (const a of arms.filter((x) => x !== base)) for (const kind of ["ALL", ...kinds]) {
    const pairs = [];
    for (const t of new Set(rows.filter((r) => kind === "ALL" || r.kind === kind).map((r) => r.task))) {
      const x = byTaskArm.get(`${t}|${a}`), b = byTaskArm.get(`${t}|${base}`);
      if (!x || !b) continue;
      pairs.push({ tok: agg(x, (r) => r.total_tokens) / agg(b, (r) => r.total_tokens), time: agg(x, (r) => r.duration_ms) / agg(b, (r) => r.duration_ms), cost: agg(x, (r) => r.cost_usd ?? 0) / agg(b, (r) => r.cost_usd ?? 1) });
    }
    if (!pairs.length) continue;
    const gm = (xs) => Math.exp(mean(xs.map(Math.log)));
    const fmt = (key) => {
      const xs = pairs.map((p) => p[key]);
      const [lo, hi] = bootstrapCI(xs, gm);
      return `${((1 - gm(xs)) * 100).toFixed(0)}% less (95% CI ${((1 - hi) * 100).toFixed(0)}..${((1 - lo) * 100).toFixed(0)})`;
    };
    lines.push(`${a} vs ${base} [${kind}, ${pairs.length} tasks]: tokens ${fmt("tok")}; time ${fmt("time")}; cost ${fmt("cost")}`);
  }
  // Chains: whole-session totals per arm (sum of steps), paired by chain+rep.
  const chainRows = rows.filter((r) => r.chain);
  if (chainRows.length) {
    const tot = new Map();
    for (const r of chainRows) {
      const k = `${r.arm}|${r.chain}|${r.rep}`;
      const t = tot.get(k) ?? { tok: 0, ms: 0, steps: 0, correct: 0, judged: 0 };
      t.tok += r.total_tokens; t.ms += r.duration_ms; t.steps++;
      if (r.judge) { t.judged++; t.correct += r.judge.correct ? 1 : 0; }
      tot.set(k, t);
    }
    lines.push("chain totals (mean per chain run): arm, tokens, minutes, steps, correct");
    for (const a of arms) {
      const ts = [...tot.entries()].filter(([k]) => k.startsWith(a + "|")).map(([, v]) => v);
      if (!ts.length) continue;
      const judged = ts.reduce((x, t) => x + t.judged, 0);
      lines.push(`  ${a.padEnd(22)} ${String(Math.round(mean(ts.map((t) => t.tok)))).padStart(10)}  ${(mean(ts.map((t) => t.ms)) / 60000).toFixed(1)}  ${mean(ts.map((t) => t.steps)).toFixed(1)}  ${judged ? (100 * ts.reduce((x, t) => x + t.correct, 0) / judged).toFixed(0) + "%" : "-"}`);
    }
  }
  console.log(lines.join("\n"));
}

const cmd = args._[0];
if (cmd === "run") await cmdRun();
else if (cmd === "chain") await cmdChain();
else if (cmd === "passes") await cmdPasses();
else if (cmd === "fix") await cmdFix();
else if (cmd === "steps") cmdSteps();
else if (cmd === "curve") cmdCurve();
else if (cmd === "prepare") cmdPrepare();
else if (cmd === "judge") await cmdJudge();
else if (cmd === "report") cmdReport();
else if (cmd === "canary") await cmdCanary();
else { console.error("usage: run | chain | passes | canary | fix | steps | curve | prepare | judge | report (see header)"); process.exit(2); }
