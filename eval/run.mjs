#!/usr/bin/env node
// A/B harness: does memory cut tokens and time per task?
// Each task runs headless once per arm in an isolated setup: no user settings,
// no plugins, only the MCP servers and hooks the arm names. Tools are read-only.
// Agent CLI is selected with EVAL_AGENT (claude | grok); judge with JUDGE_AGENT.
// Never compare numbers made with different agents, models or judges.
//
//   EVAL_AGENT=grok EVAL_MODEL=grok-4-fast JUDGE_MODEL=grok-4.7 \
//   node eval/run.mjs run    --tasks t.jsonl --arms none,mem --reps 2 --out r.jsonl
//   node eval/run.mjs judge  --tasks t.jsonl --in r.jsonl
//   node eval/run.mjs report --in r.jsonl [--base none]
//
// The memory arms read a frozen store copy: set BACKANT_MEMORY_HOME and
// BACKANT_MEMORY_PORT (an eval daemon must serve that home on that port).
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = parseArgs(process.argv.slice(2));
const NODE = process.execPath;
const EVAL_AGENT = String(process.env.EVAL_AGENT ?? args["eval-agent"] ?? "claude").toLowerCase();
const JUDGE_AGENT = String(process.env.JUDGE_AGENT ?? args["judge-agent"] ?? EVAL_AGENT).toLowerCase();
// Defaults for the Cursor/Grok hosted catalog. Override with EVAL_MODEL /
// JUDGE_MODEL when using the XAI_API_KEY route (console.x.ai model ids).
const DEFAULT_MODEL = EVAL_AGENT === "grok" ? "grok-4.7-medium-fast" : "sonnet";
const DEFAULT_JUDGE = JUDGE_AGENT === "grok" ? (process.env.JUDGE_MODEL ?? "grok-4.7-high") : (args.judge ?? process.env.JUDGE_MODEL ?? "sonnet");
const EVAL_MODEL = process.env.EVAL_MODEL ?? args.model ?? DEFAULT_MODEL;
const JUDGE_MODEL = process.env.JUDGE_MODEL ?? args.judge ?? DEFAULT_JUDGE;
// Task repos with a relative repo_dir are cloned here by `prepare` (pinned sha).
const REPOS = resolve(args.repos ?? process.env.EVAL_REPOS ?? join(ROOT, "eval/.repos"));
const repoCwd = (task) => (isAbsolute(task.repo_dir) ? task.repo_dir : join(REPOS, task.repo_dir));

if (!["claude", "grok"].includes(EVAL_AGENT)) throw new Error(`unknown EVAL_AGENT=${EVAL_AGENT}`);
if (!["claude", "grok"].includes(JUDGE_AGENT)) throw new Error(`unknown JUDGE_AGENT=${JUDGE_AGENT}`);

// Only runs that spawn the answerer or the judge need a key. prepare, curve,
// report and canary do not, so a missing key must not block them.
function requireEvalAgent() {
  if (EVAL_AGENT === "grok" && !process.env.XAI_API_KEY && !existsSync(join(homedir(), ".grok", "auth.json"))) {
    process.stderr.write("EVAL_AGENT=grok needs XAI_API_KEY (or a local grok login); refusing to run\n");
    process.exit(4);
  }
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
  const settings = {};
  for (const m of mods) {
    if (/^w\d+$/.test(m)) settings.autoCompactWindow = Number(m.slice(1));
    else throw new Error(`unknown arm modifier ${m}`);
  }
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
  writeFileSync(join(home, "hooks", "eval.json"), JSON.stringify({ hooks: a.hooks ?? {} }, null, 2));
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
// dontAsk denies shell commands that are not on the read-only list; deny rules
// also block mkdir and touch, which that list still runs.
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
  }
  if (Object.keys(a.mcp ?? {}).length) argv.push("--allow", "MCPTool");
  return argv;
}

async function runOne(task, armName, rep, chain = null, armObj = null) {
  requireEvalAgent();
  const a = armObj ?? arm(armName);
  // Fail loud: a memory arm without its daemon silently degrades to the cold
  // path (or nothing) and would make memory look useless.
  if (a.checkDaemon !== false && a.env.BACKANT_MEMORY_PORT && !(await daemonUp(a.env.BACKANT_MEMORY_PORT))) {
    process.stderr.write(`eval daemon on ${a.env.BACKANT_MEMORY_PORT} is down; stopping\n`);
    process.exit(3);
  }
  if (EVAL_AGENT === "grok" && armName === "native") {
    return {
      task: task.id, kind: task.kind, arm: armName, rep, agent: EVAL_AGENT, model: EVAL_MODEL,
      ok: false, exit: 2, tokens: { input: 0, cache_read: 0, cache_create: 0, output: 0 }, total_tokens: 0,
      cost_usd: null, turns: null, duration_ms: 0, wall_ms: 0, denials: 0, result: null,
      stderr: "native arm is Claude Code auto-memory; skipped under EVAL_AGENT=grok",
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
      "--output-format", "json",
      "--setting-sources", "",
      "--settings", JSON.stringify({ ...(a.settings ?? {}), hooks: a.hooks }),
      "--strict-mcp-config", "--mcp-config", mcpPath,
      ...(chain ? (chain.resume ? ["--resume", chain.resume] : []) : ["--no-session-persistence"]),
      "--model", EVAL_MODEL,
      ...(a.append ? ["--append-system-prompt", a.append] : []),
      "--allowedTools", ...a.tools,
      "--disallowedTools", ...(a.allowWrite ? [] : ["Edit", "Write"]), "NotebookEdit", "WebFetch", "WebSearch", "Agent", "Task",
    ];
    bin = "claude";
    env = { ...process.env, ...a.env };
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
      let j = null;
      try { j = JSON.parse(out); } catch { /* fall through */ }
      const u = parseUsage(j);
      done({
        task: task.id, kind: task.kind, arm: armName, rep, agent: EVAL_AGENT, model: EVAL_MODEL,
        ...(chain ? { chain: chain.id, step: chain.step } : {}), session_id: u.session_id,
        ok: !!j && !u.is_error, exit: code,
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
  // Interleave arms per task so drift (load, cache, rate limits) hits both arms alike.
  for (let rep = 0; rep < reps; rep++) for (const t of tasks) for (const a of arms) if (!done.has(`${t.id}|${a}|${rep}`)) jobs.push([t, a, rep]);
  const conc = Number(args.concurrency ?? 3);
  let i = 0, n = 0;
  await Promise.all(Array.from({ length: conc }, async () => {
    while (i < jobs.length) {
      const [t, a, rep] = jobs[i++];
      const r = await runOne(t, a, rep);
      appendFileSync(out, JSON.stringify(r) + "\n");
      process.stderr.write(`[${++n}/${jobs.length}] ${t.id} ${a} rep${rep}: ${r.ok ? `${r.total_tokens} tok, ${r.turns} turns, ${(r.duration_ms / 1000).toFixed(1)}s` : `FAILED exit=${r.exit}`}\n`);
    }
  }));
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
  for (let rep = 0; rep < reps; rep++) for (const [id, ts] of chains) for (const a of arms) jobs.push([id, ts, a, rep]);
  let i = 0;
  await Promise.all(Array.from({ length: Number(args.concurrency ?? 3) }, async () => {
    while (i < jobs.length) {
      const [id, ts, a, rep] = jobs[i++];
      if (ts.every((t, step) => done.has(`${id}|${a}|${rep}|${step}`))) continue;
      let resume = null;
      for (let step = 0; step < ts.length; step++) {
        const r = await runOne(ts[step], a, rep, { id, step, resume });
        appendFileSync(out, JSON.stringify(r) + "\n");
        process.stderr.write(`chain ${id} ${a} rep${rep} step${step} ${ts[step].id}: ${r.ok ? `${r.total_tokens} tok, ${r.turns} turns` : `FAILED exit=${r.exit}`}\n`);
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

function systemArm(name, store) {
  const dist = resolve(args.dist ?? join(ROOT, "dist"));
  const tools = [...READ_TOOLS];
  mkdirSync(store, { recursive: true });
  switch (name) {
    case "none": return { hooks: {}, mcp: {}, tools, env: NO_NATIVE, checkDaemon: false };
    // Baseline with no memory tool: every final answer is appended to a file that
    // the next session gets at start.
    case "log": {
      const f = join(store, "answers.md");
      const save = `${NODE} -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const j=JSON.parse(s);const m=j.last_assistant_message||"";if(m)require("fs").appendFileSync(${JSON.stringify(f)},"\\n## "+new Date().toISOString()+"\\n"+m+"\\n")})'`;
      return { hooks: { SessionStart: [{ hooks: [{ type: "command", command: `cat ${JSON.stringify(f)} 2>/dev/null || true` }] }], Stop: [{ hooks: [{ type: "command", command: save }] }] }, mcp: {}, tools, env: NO_NATIVE, checkDaemon: false, append: "Notes from earlier sessions, if any, are in the session context. Use them before you search the code." };
    }
    case "kg": return { hooks: {}, mcp: { memory: { command: "npx", args: ["-y", "@modelcontextprotocol/server-memory@2.2.3"], env: { MEMORY_FILE_PATH: join(store, "kg.jsonl") } } }, tools: [...tools, "mcp__memory"], env: NO_NATIVE, checkDaemon: false, append: useAndSave("It is the MCP server \"memory\" (tools mcp__memory__*: search_nodes, open_nodes, create_entities, add_observations).") };
    case "basic": return { hooks: {}, mcp: { "basic-memory": { command: "uvx", args: ["basic-memory@1.1.0", "mcp"], env: { BASIC_MEMORY_CONFIG_DIR: join(store, "cfg"), BASIC_MEMORY_HOME: join(store, "notes"), BASIC_MEMORY_FORCE_LOCAL: "1", HOME: join(store, "home"), UV_CACHE_DIR: process.env.UV_CACHE_DIR ?? join(homedir(), ".cache/uv") } } }, tools: [...tools, "mcp__basic-memory"], env: NO_NATIVE, checkDaemon: false, append: useAndSave("It is the MCP server \"basic-memory\" (tools mcp__basic-memory__*: search_notes, read_note, write_note).") };
    // memory-lean: same tool names as the official graph, but search replies stay short.
    // MEMORY_INSTRUCTIONS=off so it does not add a second instruction block.
    case "lean": return { hooks: {}, mcp: { "memory-lean": { command: "npx", args: ["-y", "memory-lean@1.7.0"], env: { MEMORY_FILE_PATH: join(store, "memory.jsonl"), MEMORY_INSTRUCTIONS: "off" } } }, tools: [...tools, "mcp__memory-lean"], env: NO_NATIVE, checkDaemon: false, append: useAndSave("It is the MCP server \"memory-lean\" (tools mcp__memory-lean__*: search_nodes, open_nodes, create_entities, add_observations).") };
    // Cline-style memory bank: one directory of notes, no search index. The agent lists files, then reads.
    case "bank": return { hooks: {}, mcp: { "memory-bank": { command: "npx", args: ["-y", "@allpepper/memory-bank-mcp@0.2.2"], env: { MEMORY_BANK_ROOT: store } } }, tools: [...tools, "mcp__memory-bank"], env: NO_NATIVE, checkDaemon: false, append: useAndSave("It is the MCP server \"memory-bank\" (tools mcp__memory-bank__*: memory_bank_read, memory_bank_write, memory_bank_update, list_project_files).") };
    // SQLite drop-in for the official graph (same tool names). Stdio mode ignores
    // MEMORY_DB_PATH and always opens ~/.claude/memory.db, so HOME is <store>/home
    // (same isolation idea as basic-memory) and the file stays inside the store.
    // npm_config_cache keeps the npx download out of that home.
    case "sqlite": return { hooks: {}, mcp: { "memory-sqlite": { command: "npx", args: ["-y", "@pepk/mcp-memory-sqlite@1.1.1"], env: { HOME: join(store, "home"), npm_config_cache: process.env.npm_config_cache ?? join(homedir(), ".npm") } } }, tools: [...tools, "mcp__memory-sqlite"], env: NO_NATIVE, checkDaemon: false, append: useAndSave("It is the MCP server \"memory-sqlite\" (tools mcp__memory-sqlite__*: search_nodes, open_nodes, create_entities, add_observations).") };
    case "backant": {
      // Empty store of its own; port 9 has no daemon, so the hooks take the cold path on this store.
      const env = { ...NO_NATIVE, BACKANT_MEMORY_HOME: store, BACKANT_MEMORY_PORT: "9" };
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
    // Claude Code's own auto-memory, in a directory of its own; it may write only there.
    case "native": {
      const dir = join(store, "automem");
      mkdirSync(dir, { recursive: true });
      return { hooks: {}, mcp: {}, settings: { autoMemoryEnabled: true, autoMemoryDirectory: dir }, tools: [...tools, `Write(/${dir}/**)`, `Edit(/${dir}/**)`], allowWrite: true, env: {}, checkDaemon: false, append: useAndSave(`It is Claude Code's auto-memory directory ${dir} (MEMORY.md and the files in it).`) };
    }
    default: throw new Error(`unknown system ${name}`);
  }
}

async function cmdPasses() {
  const tasks = readJsonl(args.tasks);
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
  const record = (r, extra) => { appendFileSync(out, JSON.stringify({ ...r, ...extra }) + "\n"); process.stderr.write(`${extra.phase} ${r.arm} rep${r.rep} ${r.task}: ${r.ok ? `${r.total_tokens} tok, ${r.turns} turns` : `FAILED exit=${r.exit}`}\n`); };
  for (const [fi, fold] of folds.entries()) {
    const jobs = [];
    for (let rep = 0; rep < reps; rep++) for (const s of systems) for (const t of tasks.filter((t) => t.kind === fold)) {
      if (done.has(`${t.id}|${s}|${rep}`)) continue;
      jobs.push(async () => record(await runOne(t, s, rep, null, systemArm(s, join(storeRoot, s, String(rep)))), { phase: `pass${fi + 1}`, fold, system: s }));
    }
    await pool(jobs);
    if (fi === folds.length - 1 || args["no-research"]) continue;
    // Research phase between passes: one session per repo and memory system.
    const rjobs = [];
    const areas = new Map();
    for (const t of tasks) { const k = t.repo_dir; if (!areas.has(k)) areas.set(k, new Set()); areas.get(k).add(t.area.split("/").slice(1).join("/")); }
    for (let rep = 0; rep < reps; rep++) for (const s of systems.filter((x) => x !== "none")) for (const [repo, as] of areas) {
      const id = `research-${fi + 1}-${repo.split("/").pop()}`;
      if (done.has(`${id}|${s}|${rep}`)) continue;
      const prompt = `Study these areas of this repo: ${[...as].join("; ")}. For each area, read the main code and find which files matter, the important names, and how the parts connect. Save what a developer needs for later questions about these areas to your memory. Reply with a short summary.`;
      rjobs.push(async () => record(await runOne({ id, kind: "R", repo_dir: repo, prompt }, s, rep, null, systemArm(s, join(storeRoot, s, String(rep)))), { phase: `research${fi + 1}`, fold: "R", system: s }));
    }
    await pool(rjobs);
  }
}

// ---- curve: learning per pass ------------------------------------------------
// Per system and pass: mean tokens, time and judged correctness, and the paired
// ratio to "none" on the same fold. Research sessions are added as overhead, so
// "total" shows whether the learning paid for itself over the whole run.
function cmdCurve() {
  const rows = readJsonl(args.in).filter((r) => r.ok);
  const sys = [...new Set(rows.map((r) => r.arm))];
  const passes = [...new Set(rows.filter((r) => r.phase?.startsWith("pass")).map((r) => r.phase))].sort();
  const gm = (xs) => Math.exp(mean(xs.map(Math.log)));
  const lines = ["system    pass   tokens   vs none   time_s  vs none  correct"];
  const tot = new Map();
  for (const s of sys) for (const ph of passes) {
    const rs = rows.filter((r) => r.arm === s && r.phase === ph);
    if (!rs.length) continue;
    const ratio = (key) => {
      const xs = [];
      for (const r of rs) {
        const b = rows.filter((x) => x.arm === "none" && x.task === r.task);
        if (b.length) xs.push(r[key] / mean(b.map((x) => x[key])));
      }
      return xs.length ? `${((gm(xs) - 1) * 100).toFixed(0)}%` : "-";
    };
    const j = rs.filter((r) => r.judge);
    lines.push(`${s.padEnd(9)} ${ph.padEnd(6)} ${String(Math.round(mean(rs.map((r) => r.total_tokens)))).padStart(7)}  ${ratio("total_tokens").padStart(7)}  ${(mean(rs.map((r) => r.duration_ms)) / 1000).toFixed(1).padStart(6)}  ${ratio("duration_ms").padStart(7)}  ${j.length ? `${j.filter((r) => r.judge.correct).length}/${j.length}` : "-"}`);
  }
  lines.push("whole run (passes + research): system, tokens, minutes, research share");
  for (const s of sys) {
    const rs = rows.filter((r) => r.arm === s);
    const res = rs.filter((r) => r.phase?.startsWith("research"));
    const sum = rs.reduce((a, r) => a + r.total_tokens, 0);
    lines.push(`  ${s.padEnd(9)} ${String(sum).padStart(11)}  ${(rs.reduce((a, r) => a + r.duration_ms, 0) / 60000).toFixed(1).padStart(6)}  ${sum ? ((100 * res.reduce((a, r) => a + r.total_tokens, 0)) / sum).toFixed(0) : 0}%`);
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
  requireEvalAgent();
  const prompt = `You grade an answer against required facts. Question:\n${task.prompt}\n\nRequired facts:\n${task.facts.map((f, i) => `${i + 1}. ${f}`).join("\n")}\n\nReference answer: ${task.gold}\n\nAnswer to grade:\n<<<\n${answer ?? "(no answer)"}\n>>>\n\nFor each required fact, decide if the answer states it (same meaning is enough; extra detail is fine). An answer that contradicts a fact does not state it. Reply with JSON only: {"facts":[true|false,...],"contradiction":true|false}`;
  const judgeHome = JUDGE_AGENT === "grok" ? mkdtempSync(join(tmpdir(), "memjudge-")) : null;
  const argv = JUDGE_AGENT === "grok"
    ? ["-p", prompt, "--output-format", "json", "--model", JUDGE_MODEL, "--cwd", judgeHome, "--no-memory", "--disable-web-search", "--permission-mode", "dontAsk", "--disallowed-tools", `${GROK_CUT_TOOLS},${GROK_READ_TOOLS}`]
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
        const hit = v.facts.filter(Boolean).length;
        done({ score: hit / task.facts.length, correct: hit === task.facts.length && !v.contradiction, facts: v.facts, contradiction: v.contradiction, judge_agent: JUDGE_AGENT, judge_model: JUDGE_MODEL });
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
      r.judge = await judgeOne(tasks.get(r.task), r.result);
    }
  }));
  writeFileSync(args.in, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  process.stderr.write(`judged ${todo.length}\n`);
}

// ---- report -------------------------------------------------------------------
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : NaN; };
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
// Deterministic LCG so a report is reproducible.
function bootstrapCI(xs, stat, n = 4000) {
  let seed = 42;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const vals = Array.from({ length: n }, () => stat(Array.from({ length: xs.length }, () => xs[Math.floor(rnd() * xs.length)]))).sort((a, b) => a - b);
  return [vals[Math.floor(0.025 * n)], vals[Math.floor(0.975 * n)]];
}

function cmdReport() {
  const rows = readJsonl(args.in).filter((r) => r.ok);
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

// ---- canary: save a fact in an empty store, find it in a new process ------------
// Proves a competitor persists into its own store and nowhere else (not the repo
// cwd, not a second empty store, not the known home defaults). Same systemArm
// config the passes command uses.
const CANARIES = {
  kg: {
    save: (needle) => ({ name: "create_entities", arguments: { entities: [{ name: "CanaryFact", entityType: "fact", observations: [`isolated fact ${needle}`] }] } }),
    find: (needle) => ({ name: "search_nodes", arguments: { query: needle } }),
  },
  lean: {
    save: (needle) => ({ name: "create_entities", arguments: { entities: [{ name: "CanaryFact", entityType: "fact", observations: [`isolated fact ${needle}`] }] } }),
    find: (needle) => ({ name: "search_nodes", arguments: { query: needle } }),
  },
  sqlite: {
    save: (needle) => ({ name: "create_entities", arguments: { entities: [{ name: "CanaryFact", entityType: "fact", observations: [`isolated fact ${needle}`] }] } }),
    find: (needle) => ({ name: "search_nodes", arguments: { query: needle } }),
  },
  bank: {
    save: (needle) => ({ name: "memory_bank_write", arguments: { projectName: "canary", fileName: "activeContext.md", content: `isolated fact ${needle}` } }),
    find: () => ({ name: "memory_bank_read", arguments: { projectName: "canary", fileName: "activeContext.md" } }),
  },
};

function textOf(result) {
  if (result == null) return "";
  if (typeof result === "string") return result;
  const parts = result.content?.map((c) => c.text ?? JSON.stringify(c)) ?? [];
  return [parts.join("\n"), JSON.stringify(result)].filter(Boolean).join("\n");
}

function filesContain(dir, needle) {
  if (!existsSync(dir)) return null;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let ents = [];
    try { ents = readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const ent of ents) {
      if (ent.name === ".git" || ent.name === "node_modules") continue;
      const p = join(d, ent.name);
      if (ent.isDirectory()) stack.push(p);
      else if (ent.isFile()) {
        let size = 0;
        try { size = statSync(p).size; } catch { continue; }
        if (size > 2_000_000) continue;
        try { if (readFileSync(p).includes(Buffer.from(needle))) return p; } catch { /* unreadable */ }
      }
    }
  }
  return null;
}

function dirBytes(dir) {
  if (!existsSync(dir)) return 0;
  let n = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, ent.name);
      if (ent.isDirectory()) stack.push(p);
      else if (ent.isFile()) { try { n += statSync(p).size; } catch { /* skip */ } }
    }
  }
  return n;
}

// Newline-delimited JSON, and Content-Length frames for servers that still use them.
function mcpTalk(arm, cwd, calls) {
  const servers = Object.values(arm.mcp ?? {});
  if (servers.length !== 1) throw new Error("canary expects one mcp server");
  const spec = servers[0];
  const child = spawn(spec.command, spec.args ?? [], {
    cwd,
    env: { ...process.env, ...spec.env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  let stderr = "";
  const pending = new Map();
  const fail = (err) => { for (const [, p] of pending) p.reject(err); pending.clear(); };
  child.stderr.on("data", (c) => { stderr = (stderr + c.toString()).slice(-2000); });
  child.on("error", (err) => fail(err));
  child.on("close", (code) => fail(new Error(`mcp exited ${code}: ${stderr.slice(-500)}`)));
  const onMsg = (msg) => {
    if (msg.id == null || !pending.has(msg.id)) return;
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
    else p.resolve(msg.result);
  };
  const consume = () => {
    while (buf.length) {
      const headerEnd = buf.indexOf("\r\n\r\n");
      const lineEnd = buf.indexOf("\n");
      if (headerEnd !== -1 && buf.slice(0, headerEnd).includes("Content-Length") && (lineEnd === -1 || headerEnd < lineEnd)) {
        const m = /Content-Length:\s*(\d+)/i.exec(buf.slice(0, headerEnd));
        const len = Number(m?.[1]);
        const start = headerEnd + 4;
        if (!Number.isFinite(len) || buf.length < start + len) return;
        const body = buf.slice(start, start + len);
        buf = buf.slice(start + len);
        try { onMsg(JSON.parse(body)); } catch { /* ignore */ }
        continue;
      }
      if (lineEnd === -1) return;
      const line = buf.slice(0, lineEnd).trim();
      buf = buf.slice(lineEnd + 1);
      if (!line) continue;
      try { onMsg(JSON.parse(line)); } catch { /* server log */ }
    }
  };
  child.stdout.on("data", (c) => { buf += c.toString("utf8"); consume(); });
  let nextId = 1;
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout ${method}: ${stderr.slice(-500)}`)); }, Number(args.timeout ?? 90) * 1000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const stop = () => new Promise((resolve) => {
    if (child.exitCode != null || child.signalCode != null) { resolve(); return; }
    let settled = false;
    const done = () => { if (settled) return; settled = true; clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } done(); }, 2000);
    child.on("close", done);
    try { child.stdin.end(); } catch { /* closed */ }
    try { child.kill("SIGTERM"); } catch { /* gone */ }
  });
  return (async () => {
    try {
      await request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "mem-canary", version: "0" } });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      const out = [];
      for (const call of calls) out.push(await request("tools/call", call));
      return out;
    } finally { await stop(); }
  })();
}

async function cmdCanary() {
  const systems = String(args.systems ?? "lean,bank,sqlite").split(",").filter(Boolean);
  const root = resolve(args.stores ?? mkdtempSync(join(tmpdir(), "memcanary-")));
  const homeLeaks = [join(homedir(), ".claude", "memory-graph"), join(homedir(), ".aim")];
  const rows = [];
  let failed = 0;
  for (const name of systems) {
    const spec = CANARIES[name];
    const needle = "CANARY" + randomBytes(6).toString("hex");
    // The stored sentence, not the bare needle: a search miss often echoes the query.
    const fact = `isolated fact ${needle}`;
    const store = join(root, name);
    const empty = join(root, `${name}-empty`);
    const repo = mkdtempSync(join(tmpdir(), "memcanary-repo-"));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    writeFileSync(join(repo, "package.json"), "{}\n");
    rmSync(store, { recursive: true, force: true });
    rmSync(empty, { recursive: true, force: true });
    const row = { system: name, needle, ok: false };
    if (!spec) { row.error = "no canary"; rows.push(row); failed++; process.stderr.write(`${name}: no canary\n`); continue; }
    const started = Date.now();
    try {
      const arm1 = systemArm(name, store);
      if (!arm1.append?.startsWith("You have a memory system that keeps what earlier sessions learned.")) throw new Error("instruction pattern drifted");
      await mcpTalk(arm1, repo, [spec.save(needle)]);
      const foundAt = Date.now();
      const found = await mcpTalk(systemArm(name, store), repo, [spec.find(needle)]);
      const foundText = textOf(found[0]);
      let emptyText = "";
      try { emptyText = textOf((await mcpTalk(systemArm(name, empty), repo, [spec.find(needle)]))[0]); }
      catch (err) { emptyText = String(err.message ?? err); }
      row.find_ms = Date.now() - foundAt;
      row.wall_ms = Date.now() - started;
      row.store_bytes = dirBytes(store);
      row.found = foundText.includes(fact);
      row.stored = !!filesContain(store, fact);
      row.repo_leak = !!filesContain(repo, fact) || existsSync(join(repo, ".aim"));
      row.other_store = emptyText.includes(fact) || !!filesContain(empty, fact);
      row.home_leak = homeLeaks.some((p) => !!filesContain(p, fact));
      row.find_excerpt = foundText.replace(/\s+/g, " ").slice(0, 240);
      row.ok = row.found && row.stored && !row.repo_leak && !row.other_store && !row.home_leak;
    } catch (err) {
      row.error = String(err.message ?? err).slice(0, 500);
      row.wall_ms = Date.now() - started;
    }
    if (!row.ok) failed++;
    rows.push(row);
    process.stderr.write(`${name}: ${row.ok ? `PASS find ${row.find_ms}ms, store ${row.store_bytes}B` : `FAIL ${row.error ?? JSON.stringify(row)}`}\n`);
  }
  const body = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  if (args.out) writeFileSync(args.out, body);
  else process.stdout.write(body);
  if (failed) process.exit(1);
}

export { systemArm, useAndSave, CANARIES };

const cmd = args._[0];
const isDirect = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  if (cmd === "run") await cmdRun();
  else if (cmd === "chain") await cmdChain();
  else if (cmd === "passes") await cmdPasses();
  else if (cmd === "curve") cmdCurve();
  else if (cmd === "prepare") cmdPrepare();
  else if (cmd === "judge") await cmdJudge();
  else if (cmd === "report") cmdReport();
  else if (cmd === "canary") await cmdCanary();
  else { console.error("usage: run | chain | passes | curve | prepare | judge | report | canary"); process.exit(2); }
}
