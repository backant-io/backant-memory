// SWE-style code-change sandboxes. The hidden test is graded from outside the
// repo: it is never written into the worktree the agent sees.
import { createClient } from "@libsql/client";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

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
 * Fresh git repo at dest: the tree of src's HEAD, plus edits, one commit, no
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

export function materializeRepo({ src, dest, edits = [], origin = null }) {
  mkdirSync(dest, { recursive: true });
  const tar = execFileSync("git", ["-C", src, "archive", "HEAD"]);
  execFileSync("tar", ["-x", "-C", dest], { input: tar });
  applyEdits(dest, edits);
  execFileSync("git", ["-C", dest, "init", "-q"]);
  execFileSync("git", ["-C", dest, "add", "-A"]);
  execFileSync("git", ["-C", dest, "-c", "commit.gpgsign=false", "-c", "user.email=eval@example.com", "-c", "user.name=eval", "commit", "-q", "-m", "task snapshot"]);
  const remote = memoryOrigin(origin);
  if (remote) execFileSync("git", ["-C", dest, "remote", "add", "origin", remote]);
  mkdirSync(join(dest, ".git", "info"), { recursive: true });
  writeFileSync(join(dest, ".git", "info", "exclude"), "node_modules/\n");
  return dest;
}

/** Runtime deps of a pinned repo, installed once (no lifecycle scripts). */
export function installRuntimeDeps(repoSrc, cacheDir) {
  const mods = join(cacheDir, "node_modules");
  if (existsSync(join(mods, "etag", "package.json"))) return mods;
  mkdirSync(cacheDir, { recursive: true });
  copyFileSync(join(repoSrc, "package.json"), join(cacheDir, "package.json"));
  execFileSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--omit=dev"], {
    cwd: cacheDir, stdio: ["ignore", "inherit", "inherit"],
  });
  if (!existsSync(join(mods, "etag", "package.json"))) throw new Error(`runtime deps missing under ${mods}`);
  return mods;
}

export function copyNodeModules(fromMods, destRepo) {
  execFileSync("cp", ["-a", fromMods, join(destRepo, "node_modules")]);
}

/**
 * Run a hidden test with cwd set to the repo. The test file lives in a temp
 * dir that is not inside the repo. FIX_CWD is the repo path.
 */
export function runHiddenTest({ cwd, source, timeoutMs = 30000 }) {
  const gradeDir = mkdtempSync(join(tmpdir(), "fixgrade-"));
  const resolvedGrade = resolve(gradeDir);
  const resolvedCwd = resolve(cwd);
  if (resolvedGrade === resolvedCwd || resolvedGrade.startsWith(resolvedCwd + sep)) {
    throw new Error("hidden test directory landed inside the repo");
  }
  const file = join(gradeDir, "grade.cjs");
  try {
    writeFileSync(file, source);
    const out = execFileSync(process.execPath, [file], {
      cwd, env: { ...process.env, FIX_CWD: resolvedCwd }, encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"],
    });
    return { pass: true, output: String(out).slice(-1500), exit: 0 };
  } catch (err) {
    const output = `${err.stdout ?? ""}${err.stderr ?? err.message ?? ""}`.slice(-1500);
    return { pass: false, output, exit: err.status ?? 1 };
  } finally {
    rmSync(gradeDir, { recursive: true, force: true });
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
