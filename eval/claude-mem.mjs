// Isolated claude-mem competitor (npm claude-mem).
// Each store gets its own CLAUDE_MEM_DATA_DIR and CLAUDE_MEM_WORKER_PORT.
// Telemetry is forced off. The observer stays off: it needs the Claude CLI,
// and this arm is the explicit save/search tools, same instruction shape as
// the other MCP memory systems.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

export const CLAUDE_MEM_VERSION = "17.3.7";
const PORT_START = 43100;
const PORT_SPAN = 800;

export function claudeMemArmEnv(store, port) {
  return {
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    CLAUDE_MEM_DATA_DIR: store,
    CLAUDE_MEM_WORKER_PORT: String(port),
    CLAUDE_MEM_WORKER_HOST: "127.0.0.1",
    CLAUDE_MEM_TELEMETRY: "0",
    CLAUDE_MEM_TELEMETRY_ERRORS: "0",
    DO_NOT_TRACK: "1",
    CLAUDE_MEM_AUTO_UPDATE: "false",
    CLAUDE_MEM_OBSERVER_ENABLED: "false",
    // Product default. Keyword search still answers when uv/chroma is absent.
    CLAUDE_MEM_CHROMA_ENABLED: "true",
  };
}

export function writeClaudeMemSettings(store, port) {
  const file = join(store, "settings.json");
  let cur = {};
  if (existsSync(file)) {
    try { cur = JSON.parse(readFileSync(file, "utf8")); } catch { cur = {}; }
  }
  const next = { ...cur, ...claudeMemArmEnv(store, port) };
  delete next.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
  delete next.DO_NOT_TRACK;
  writeFileSync(file, JSON.stringify(next, null, 2));
  return next;
}

function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function healthBody(port) {
  const r = spawnSync(process.execPath, ["-e", `
    fetch("http://127.0.0.1:${port}/api/health", { signal: AbortSignal.timeout(1500) })
      .then(async (res) => { if (!res.ok) process.exit(1); process.stdout.write(await res.text()); })
      .catch(() => process.exit(1));
  `], { encoding: "utf8", timeout: 4000 });
  if (r.status !== 0 || !r.stdout) return null;
  try { return JSON.parse(r.stdout); } catch { return null; }
}

function processDataDir(pid) {
  try {
    const buf = readFileSync(`/proc/${pid}/environ`);
    for (const entry of buf.toString("utf8").split("\0")) {
      if (entry.startsWith("CLAUDE_MEM_DATA_DIR=")) return entry.slice("CLAUDE_MEM_DATA_DIR=".length);
    }
  } catch { /* process gone, or not linux */ }
  return null;
}

function portFreeOrOurs(store, port) {
  const body = healthBody(port);
  if (!body?.pid) return true;
  return processDataDir(body.pid) === store;
}

export function assignClaudeMemPort(store) {
  const dir = resolve(store);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "worker.port");
  const saved = existsSync(file) ? Number(readFileSync(file, "utf8").trim()) : 0;
  const keep = (port) => {
    writeFileSync(file, `${port}\n`);
    return port;
  };
  if (saved >= PORT_START && saved < PORT_START + PORT_SPAN && portFreeOrOurs(dir, saved)) return keep(saved);
  const preferred = PORT_START + (hash(dir) % PORT_SPAN);
  for (let n = 0; n < PORT_SPAN; n++) {
    const port = PORT_START + ((preferred - PORT_START + n) % PORT_SPAN);
    if (portFreeOrOurs(dir, port)) return keep(port);
  }
  throw new Error("no free port for the claude-mem worker");
}

function findBun() {
  const home = process.env.BUN_INSTALL ? join(process.env.BUN_INSTALL, "bin", "bun") : "";
  const candidates = [process.env.BUN, process.env.BUN_PATH, home, join(homedir(), ".bun", "bin", "bun"), "/usr/local/bin/bun"];
  for (const c of candidates) if (c && existsSync(c)) return c;
  const which = spawnSync("bash", ["-lc", "command -v bun"], { encoding: "utf8" });
  const found = (which.stdout ?? "").trim();
  if (which.status === 0 && found) return found;
  throw new Error("bun is required for the claude-mem worker (https://bun.sh). Install it and re-run.");
}

function resolveClaudeMemPackage() {
  const root = join(homedir(), ".cache", "backant-eval", "claude-mem", CLAUDE_MEM_VERSION);
  const pkg = join(root, "node_modules", "claude-mem");
  const script = join(pkg, "plugin", "scripts", "worker-service.cjs");
  if (!existsSync(script)) {
    mkdirSync(root, { recursive: true });
    if (!existsSync(join(root, "package.json"))) writeFileSync(join(root, "package.json"), "{\"private\":true}\n");
    const r = spawnSync("npm", ["install", "--silent", "--no-fund", "--no-audit", "--omit=dev", `claude-mem@${CLAUDE_MEM_VERSION}`], {
      cwd: root, stdio: ["ignore", "inherit", "inherit"], env: process.env,
    });
    if (r.status !== 0 || !existsSync(script)) throw new Error(`npm install claude-mem@${CLAUDE_MEM_VERSION} failed`);
  }
  return pkg;
}

function workerSpawnEnv(store, port) {
  const bun = findBun();
  const env = { ...process.env, ...claudeMemArmEnv(store, port) };
  delete env.CLAUDE_MEM_WORKER_URL;
  const bunDir = dirname(bun);
  env.BUN_INSTALL = dirname(bunDir);
  env.PATH = `${bunDir}:${env.PATH ?? ""}`;
  return { env, bun };
}

function workerOwns(store, port) {
  const body = healthBody(port);
  if (!body?.pid) return false;
  return processDataDir(body.pid) === store;
}

function acquireLock(dir) {
  const lock = join(dir, ".worker-lock");
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    try { mkdirSync(lock); return lock; }
    catch (e) {
      if (e.code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 60000) rmSync(lock, { recursive: true, force: true });
      } catch { /* raced */ }
      sleepMs(200);
    }
  }
  throw new Error(`claude-mem worker lock held: ${lock}`);
}

function tail(file, n = 1200) {
  try {
    const s = readFileSync(file, "utf8");
    return s.slice(-n);
  } catch { return ""; }
}

export function ensureClaudeMemWorker(store) {
  const dir = resolve(store);
  mkdirSync(dir, { recursive: true });
  const lock = acquireLock(dir);
  try {
    const pkg = resolveClaudeMemPackage();
    const port = assignClaudeMemPort(dir);
    writeClaudeMemSettings(dir, port);
    if (!workerOwns(dir, port)) {
      const { env, bun } = workerSpawnEnv(dir, port);
      const script = join(pkg, "plugin", "scripts", "worker-service.cjs");
      const logFd = openSync(join(dir, "worker-boot.log"), "a");
      const child = spawn(bun, [script, "--daemon"], { cwd: dir, env, detached: true, stdio: ["ignore", logFd, logFd] });
      child.unref();
      closeSync(logFd);
      const deadline = Date.now() + 30000;
      while (Date.now() < deadline && !workerOwns(dir, port)) sleepMs(300);
      if (!workerOwns(dir, port)) {
        throw new Error(`claude-mem worker did not become healthy on port ${port}\n${tail(join(dir, "worker-boot.log"))}\n${tail(join(dir, "logs", newestLog(dir)))}`);
      }
    }
    return {
      port,
      store: dir,
      version: CLAUDE_MEM_VERSION,
      mcpScript: join(pkg, "plugin", "scripts", "mcp-server.cjs"),
      cli: join(pkg, "dist", "npx-cli", "index.js"),
      env: claudeMemArmEnv(dir, port),
    };
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

function newestLog(dir) {
  try {
    const names = readdirSync(join(dir, "logs")).filter((n) => n.endsWith(".log"));
    return names.sort().at(-1) ?? "";
  } catch { return ""; }
}

function treeStamp(root) {
  if (!existsSync(root)) return null;
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      let st;
      try { st = lstatSync(p); } catch { continue; }
      out.push(`${p}\t${st.mode}\t${st.size}\t${Math.round(st.mtimeMs)}`);
      if (st.isDirectory()) walk(p);
    }
  };
  walk(root);
  out.sort();
  return out.join("\n");
}

function mcpText(msg) {
  const content = msg?.result?.content;
  if (Array.isArray(content)) return content.map((c) => c?.text ?? "").join("\n");
  if (msg?.error) return JSON.stringify(msg.error);
  return JSON.stringify(msg?.result ?? msg);
}

function openMcp(script, env) {
  const proc = spawn(process.execPath, [script], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  let stderr = "";
  const waiters = new Map();
  proc.stdout.setEncoding("utf8");
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (c) => { stderr += c; });
  proc.stdout.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const waiter = msg.id != null ? waiters.get(msg.id) : undefined;
      if (waiter) { waiters.delete(msg.id); waiter(msg); }
    }
  });
  let next = 1;
  const request = (method, params, timeoutMs = 20000) => new Promise((res, rej) => {
    const id = next++;
    const t = setTimeout(() => { waiters.delete(id); rej(new Error(`mcp ${method} timed out\n${stderr.slice(-800)}`)); }, timeoutMs);
    waiters.set(id, (msg) => { clearTimeout(t); res(msg); });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  const notify = (method, params) => {
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  };
  const close = () => { try { proc.kill("SIGTERM"); } catch { /* already gone */ } };
  return { request, notify, close };
}

function dbBytes(store) {
  let n = 0;
  for (const name of ["claude-mem.db", "claude-mem.db-wal", "claude-mem.db-shm"]) {
    try { n += statSync(join(store, name)).size; } catch { /* missing */ }
  }
  return n;
}

export async function runClaudeMemCanary({ store, home } = {}) {
  const dir = resolve(store);
  const homeDir = home ?? join(homedir(), ".claude-mem");
  const beforeHome = treeStamp(homeDir);
  const token = `canary-${randomUUID()}`;
  const started = ensureClaudeMemWorker(dir);
  const mcpEnv = { ...process.env, ...started.env };
  delete mcpEnv.CLAUDE_MEM_WORKER_URL;
  const session = openMcp(started.mcpScript, mcpEnv);
  try {
    const init = await session.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "backant-eval-canary", version: "0" },
    });
    if (init.error) throw new Error(`mcp initialize failed: ${JSON.stringify(init.error)}`);
    session.notify("notifications/initialized");
    const before = await session.request("tools/call", { name: "search", arguments: { query: token, limit: 5 } });
    const beforeText = mcpText(before);
    if (beforeText.includes(token)) throw new Error("store was not empty: search hit the canary token before save");
    const saved = await session.request("tools/call", {
      name: "save_memory",
      arguments: { text: `The isolated claude-mem canary token is ${token}.`, title: "Eval canary", project: "eval-canary" },
    });
    const savedText = mcpText(saved);
    if (saved.result?.isError || !/saved memory/i.test(savedText)) throw new Error(`save_memory failed: ${savedText.slice(0, 500)}`);
    const t0 = Date.now();
    const found = await session.request("tools/call", { name: "search", arguments: { query: token, limit: 5 } });
    const searchMs = Date.now() - t0;
    const foundText = mcpText(found);
    if (found.result?.isError || !foundText.includes(token)) throw new Error(`search did not return the canary token: ${foundText.slice(0, 500)}`);
    const tel = spawnSync(process.execPath, [started.cli, "telemetry", "status"], {
      env: mcpEnv, encoding: "utf8", timeout: 20000,
    });
    const telemetry = `${tel.stdout ?? ""}${tel.stderr ?? ""}`.trim();
    if (!/DISABLED/i.test(telemetry) || !/DO_NOT_TRACK/.test(telemetry)) {
      throw new Error(`telemetry was not forced off:\n${telemetry.slice(0, 500)}`);
    }
    const afterHome = treeStamp(homeDir);
    if (beforeHome !== afterHome) throw new Error(`default data dir changed: ${homeDir}`);
    if (!existsSync(join(dir, "claude-mem.db"))) throw new Error("claude-mem.db was not created inside the isolated store");
    const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
    if (settings.CLAUDE_MEM_DATA_DIR !== dir) throw new Error(`settings data dir is ${settings.CLAUDE_MEM_DATA_DIR}`);
    if (String(settings.CLAUDE_MEM_WORKER_PORT) !== String(started.port)) throw new Error("settings port does not match the worker");
    return {
      ok: true,
      system: "claude-mem",
      version: CLAUDE_MEM_VERSION,
      store: dir,
      port: started.port,
      token,
      search_before: false,
      search_after: true,
      search_ms: searchMs,
      db_bytes: dbBytes(dir),
      telemetry: telemetry.split("\n").slice(0, 3).join(" | "),
      home_unchanged: true,
      observer: settings.CLAUDE_MEM_OBSERVER_ENABLED,
    };
  } finally {
    session.close();
  }
}
