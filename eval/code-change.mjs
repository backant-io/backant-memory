// SWE-style code-change sandboxes. The hidden test is graded from outside the
// repo: it is never written into the worktree the agent sees.
import { createClient } from "@libsql/client";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Replace each unique snippet. Throws if a snippet matches anything but once. */
export function applyEdits(root, edits) {
  for (const e of edits ?? []) {
    const file = join(root, e.file);
    const text = readFileSync(file, "utf8");
    const n = text.split(e.find).length - 1;
    if (n !== 1) throw new Error(`${e.file}: bug snippet matched ${n} times`);
    writeFileSync(file, text.replace(e.find, e.replace));
  }
}

/**
 * Fresh git repo at dest: the tree of src at sha, plus edits, one commit, no
 * parents. origin is set when given so memory scopes to that GitHub repo,
 * but nothing is fetched, so the pre-bug blob is not in history.
 * The snapshot commit sets its own author with -c so a runner without a
 * global git identity can still create it. That does not change this repo's author.
 */
/** GitHub https remotes are rewritten by local insteadOf rules into credentialed URLs. Store an ssh remote so `git remote get-url` cannot print a token. */
export function memoryOrigin(url) {
  if (!url) return null;
  const m = String(url).match(/^https:\/\/github\.com\/([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/);
  if (!m) return String(url);
  return `git@github.com:${m[1]}.git`;
}

export function materializeRepo({ src, dest, sha = "HEAD", edits = [], origin = null }) {
  mkdirSync(dest, { recursive: true });
  const tar = execFileSync("git", ["-C", src, "archive", sha], { maxBuffer: 1 << 28 });
  execFileSync("tar", ["-x", "-C", dest], { input: tar });
  applyEdits(dest, edits);
  execFileSync("git", ["-C", dest, "init", "-q"]);
  execFileSync("git", ["-C", dest, "add", "-A"]);
  execFileSync("git", ["-C", dest, "-c", "commit.gpgsign=false", "-c", "user.email=eval@example.com", "-c", "user.name=eval", "commit", "-q", "-m", "task snapshot"]);
  const remote = memoryOrigin(origin);
  if (remote) execFileSync("git", ["-C", dest, "remote", "add", "origin", remote]);
  mkdirSync(join(dest, ".git", "info"), { recursive: true });
  writeFileSync(join(dest, ".git", "info", "exclude"), "node_modules\n__pycache__/\n.pytest_cache/\n");
  return dest;
}

/** A directory of this user only (0700). The code in it runs, so a link or a directory of another user is refused. */
export function privateDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const st = lstatSync(path);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077) !== 0) throw new Error(`${path} must be a directory of this user with mode 0700, not a link`);
  return path;
}

/** Dependencies and test tools of a task repo, installed one time in cacheDir. */
export function installDeps({ lang, src, sha, cacheDir }) {
  privateDir(cacheDir);
  const ready = join(cacheDir, "ready");
  if (existsSync(ready)) return cacheDir;
  const opts = { cwd: cacheDir, stdio: ["ignore", "ignore", "inherit"] };
  if (lang === "py") {
    execFileSync("uv", ["venv", "-q", "venv"], opts);
    const toml = execFileSync("git", ["-C", src, "show", `${sha}:pyproject.toml`], { encoding: "utf8" });
    const deps = [...toml.match(/^dependencies = \[([^\]]*)\]/m)[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    execFileSync("uv", ["pip", "install", "-q", "--python", "venv/bin/python", ...deps, "pytest", "python-dotenv"], opts);
  } else {
    writeFileSync(join(cacheDir, "package.json"), execFileSync("git", ["-C", src, "show", `${sha}:package.json`]));
    execFileSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund"], opts);
  }
  writeFileSync(ready, "");
  return cacheDir;
}

/** Give a sandbox its dependencies. Returns the environment that the agent and the test need. */
export function linkDeps({ lang, deps, repo }) {
  if (lang === "py") return { PATH: `${join(deps, "venv", "bin")}:/usr/bin:/bin`, PYTHONPATH: join(repo, "src"), PYTHONDONTWRITEBYTECODE: "1" };
  // A link is safe: the sandbox of `fix` denies writes outside the run directory.
  symlinkSync(join(deps, "node_modules"), join(repo, "node_modules"));
  return {};
}

/**
 * Seatbelt rules for a grading process: no network but unix sockets in the run directory,
 * writes only there, no other app or service that could work for it outside the sandbox
 * (`open` starts an app with no sandbox), and from the home folder only what the test needs.
 */
function gradeProfile(run, readable) {
  const sub = (p) => `(subpath ${JSON.stringify(p)})`;
  const dir = sub(run);
  return `(version 1)(allow default)(deny network*)(allow network* (local unix-socket ${dir}))(allow network* (remote unix-socket ${dir}))(deny file-write*)(allow file-write* ${dir} (literal "/dev/null"))`
    + `(deny lsopen)(deny appleevent-send)(deny job-creation)(deny mach-lookup (global-name-prefix "com.apple.launchd") (global-name-prefix "com.apple.coreservices") (global-name-prefix "com.apple.lsd"))`
    + `(deny file-read-data ${sub(realpathSync(homedir()))})(allow file-read-data ${[run, ...readable].map(sub).join(" ")})`;
}

/**
 * Run a hidden test on the changed clone. The agent wrote that code, so the
 * process gets a sandbox and no variable of this process. The source goes in on
 * stdin: no file with the test is on the disk that a parallel run could read.
 */
export function runHiddenTest({ run, cwd, source, lang = "js", env = {}, deps = [], timeoutMs = 30000 }) {
  if (process.platform !== "darwin") throw new Error("the hidden test needs sandbox-exec (macOS)");
  const dir = realpathSync(run);
  const home = mkdtempSync(join(dir, "home-"));
  // A venv is a link to a Python that is somewhere else, mostly in the home folder.
  const program = lang === "py" ? join(env.PATH.split(":")[0], "python") : process.execPath;
  const readable = [dirname(dirname(realpathSync(program))), ...deps];
  const cmd = lang === "py" ? [program, "-P", "-"] : [program, "-"];
  try {
    const out = execFileSync("/usr/bin/sandbox-exec", ["-p", gradeProfile(dir, readable), ...cmd], {
      cwd, input: source, encoding: "utf8", timeout: timeoutMs, stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: "/usr/bin:/bin", ...env, HOME: home, TMPDIR: home, FIX_CWD: realpathSync(cwd) },
    });
    return { pass: true, output: String(out).slice(-1500) };
  } catch (err) {
    return { pass: false, output: `${err.stdout ?? ""}${err.stderr ?? err.message ?? ""}`.slice(-1500) };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** Rows and bytes of memory stores under a home. A missing store is 0. Uses libsql so Node 20 (CI) does not need node:sqlite. */
export async function countMemoryRows(home) {
  const dir = join(home, "memory");
  if (!existsSync(dir)) return { rows: 0, bytes: 0 };
  let rows = 0;
  let bytes = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".db")) continue;
    const p = join(dir, name);
    try { bytes += statSync(p).size; } catch { /* skip */ }
    const client = createClient({ url: `file:${p}` });
    try {
      const rs = await client.execute("select count(*) as c from memory");
      rows += Number(rs.rows[0]?.c ?? 0);
    } catch { /* not a memory db, or locked */ }
    finally { client.close(); }
  }
  return { rows, bytes };
}

/** True when the store holds a recall trace for this prompt. A hook that timed out leaves none, and the run is then no test of memory. */
export async function recallTraced(home, prompt) {
  const dir = join(home, "memory");
  if (!existsSync(dir)) return false;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".db")) continue;
    const client = createClient({ url: `file:${join(dir, name)}` });
    try {
      const rs = await client.execute({ sql: "select count(*) as c from recall_trace where instr(cue, ?) > 0", args: [prompt.slice(0, 60)] });
      if (Number(rs.rows[0]?.c ?? 0) > 0) return true;
    } catch { /* not a memory db */ }
    finally { client.close(); }
  }
  return false;
}

/** Tool calls of one stream-json transcript: kind, characters of the result, and tokens of the turn that made the call. */
export function transcriptSteps(text) {
  const msgs = new Map();
  const size = new Map();
  for (const l of text.split("\n")) {
    let j; try { j = JSON.parse(l); } catch { continue; }
    if (j.type === "assistant") {
      const m = msgs.get(j.message.id) ?? { usage: j.message.usage, tools: [] };
      for (const c of j.message.content) if (c.type === "tool_use") m.tools.push(c);
      msgs.set(j.message.id, m);
    } else if (j.type === "user" && Array.isArray(j.message?.content)) {
      for (const c of j.message.content) if (c.type === "tool_result") size.set(c.tool_use_id, JSON.stringify(c.content ?? "").length);
    }
  }
  return [...msgs.values()].map((m) => ({
    kind: m.tools.length ? stepKind(m.tools[0]) : "answer",
    tokens: (m.usage.input_tokens ?? 0) + (m.usage.cache_read_input_tokens ?? 0) + (m.usage.cache_creation_input_tokens ?? 0),
    fresh: (m.usage.input_tokens ?? 0) + (m.usage.cache_creation_input_tokens ?? 0),
    result_chars: m.tools.reduce((a, c) => a + (size.get(c.id) ?? 0), 0),
  }));
}

export function stepKind(call) {
  if (call.name === "Read") return "read";
  if (call.name === "Grep" || call.name === "Glob") return "search";
  if (call.name === "Edit" || call.name === "Write") return "edit";
  const cmd = String(call.input?.command ?? "");
  if (/\b(pytest|mocha|npm (run )?test|npm t|node|python3?)\b/.test(cmd)) return "test";
  if (/\b(cat|sed -n|head|tail)\b/.test(cmd) && !/\bgrep\b/.test(cmd)) return "read";
  if (/\b(grep|rg|find|ls|git)\b/.test(cmd)) return "search";
  return "other";
}
