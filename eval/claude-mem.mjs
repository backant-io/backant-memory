// claude-mem as a competitor (npm claude-mem). Each store gets its own worker,
// port, data directory and HOME. Telemetry, updates, transcript import and the
// observer are off: the observer starts more model sessions through the Claude
// CLI, and this arm is the explicit save and search tools, as the other arms.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";

export const CLAUDE_MEM_VERSION = "17.3.7";
const workers = new Map(); // store -> promise of { env, script }

export function claudeMemEnv(store, port) {
  const home = join(dirname(store), "home");
  return {
    HOME: home,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CODEX_HOME: join(home, ".codex"),
    CLAUDE_MEM_DATA_DIR: store,
    CLAUDE_MEM_WORKER_PORT: String(port),
    CLAUDE_MEM_WORKER_HOST: "127.0.0.1",
    CLAUDE_MEM_WORKER_AUTOSTART: "false",
    CLAUDE_MEM_TELEMETRY: "0",
    CLAUDE_MEM_TELEMETRY_ERRORS: "0",
    DO_NOT_TRACK: "1",
    ANONYMIZED_TELEMETRY: "False",
    CLAUDE_MEM_AUTO_UPDATE: "false",
    CLAUDE_MEM_OBSERVER_ENABLED: "false",
    CLAUDE_MEM_TRANSCRIPTS_ENABLED: "false",
    // Product default: vector search with a local chroma process.
    CLAUDE_MEM_CHROMA_ENABLED: "true",
  };
}

function installPackage() {
  const root = join(homedir(), ".cache", "backant-eval", `claude-mem-${CLAUDE_MEM_VERSION}`);
  const pkg = join(root, "node_modules", "claude-mem");
  if (!existsSync(join(pkg, "plugin", "scripts", "worker-service.cjs"))) {
    mkdirSync(root, { recursive: true, mode: 0o700 }); // not in /tmp: this code runs, and others can write there
    writeFileSync(join(root, "package.json"), '{"private":true}\n');
    const r = spawnSync("npm", ["install", "--ignore-scripts", "--no-fund", "--no-audit", "--omit=dev", `claude-mem@${CLAUDE_MEM_VERSION}`], { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
    if (r.status !== 0) throw new Error(`npm install claude-mem@${CLAUDE_MEM_VERSION} failed`);
  }
  return pkg;
}

const freePort = () => new Promise((done, fail) => {
  const s = createServer().once("error", fail).listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => done(port)); });
});

async function start(store) {
  mkdirSync(store, { recursive: true });
  const pkg = installPackage();
  const port = await freePort();
  const env = claudeMemEnv(store, port);
  mkdirSync(env.HOME, { recursive: true });
  const settings = Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith("CLAUDE_MEM_")));
  writeFileSync(join(store, "settings.json"), JSON.stringify(settings, null, 2));
  // Only these variables reach the worker, so it gets no key of the caller.
  const { PATH, TMPDIR, LANG } = process.env;
  const log = openSync(join(store, "worker-boot.log"), "a");
  const child = spawn("bun", [join(pkg, "plugin", "scripts", "worker-service.cjs"), "--daemon"], {
    cwd: store, env: { TMPDIR, LANG, ...env, PATH: `${join(homedir(), ".bun", "bin")}${delimiter}${PATH}` }, stdio: ["ignore", log, log],
  });
  closeSync(log);
  child.on("error", () => {}); // no bun: the health check below fails with the log
  child.unref();
  process.on("exit", () => child.kill());
  for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, () => process.exit(1));
  for (let i = 0; i < 120; i++) {
    const healthy = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false);
    if (healthy) return { env, script: join(pkg, "plugin", "scripts", "mcp-server.cjs") };
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`claude-mem worker is not healthy on port ${port} (it needs bun)\n${readFileSync(join(store, "worker-boot.log"), "utf8").slice(-1500)}`);
}

/** Starts one worker for each store. Later calls get the same worker. */
export function claudeMemWorker(store) {
  if (!workers.has(store)) workers.set(store, start(store));
  return workers.get(store);
}
