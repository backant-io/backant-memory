import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

export interface RepoIdentity {
  owner: string;
  repo: string;
  /** "owner/repo" — stamped on every row. */
  repoKey: string;
  /** libSQL namespace (one per owner). */
  namespace: string;
  /** True when there is no git origin: local-only, never provisions a remote. */
  isLocalOnly: boolean;
}

/**
 * Parse a GitHub remote URL into owner/repo identity, or null if unparseable.
 * `git remote get-url` on a machine with a credential helper returns
 * `https://user:token@github.com/owner/repo`. Userinfo is not part of the path.
 */
export function parseOriginUrl(url: string): Omit<RepoIdentity, "isLocalOnly"> | null {
  const cleaned = url
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?github\.com\//, "")
    .replace(/^git@github\.com:/, "")
    .replace(/\/$/, "")
    .replace(/\.git$/, "");
  const m = cleaned.match(/^([^/]+)\/([^/]+)$/);
  if (!m || m[1].startsWith(".")) return null; // "../repo" is a path
  const owner = m[1];
  const repo = m[2];
  return { owner, repo, repoKey: `${owner}/${repo}`, namespace: sanitizeNamespace(owner) };
}

/** libSQL namespace charset is [a-zA-Z0-9_-]; map anything else to '-'. */
export function sanitizeNamespace(s: string): string {
  return s.replace(/[^a-zA-Z0-9_-]/g, "-");
}

/** Synchronous, so a git that hangs must not hold a hook or the daemon: these give the short time. */
export const GIT_FAST_MS = 1_000;
const GIT_MS = 10_000;

/** Read `git remote get-url origin` for a directory, or null if none / not a repo. */
export function readOrigin(cwd: string, timeout = GIT_MS): string | null {
  return git(cwd, ["remote", "get-url", "origin"], timeout);
}

function git(cwd: string, args: string[], timeout: number): string | null {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout,
    }).trim();
  } catch (err) {
    // "No answer" is not "no repo": the text would go to the store of another place.
    if ((err as NodeJS.ErrnoException).code === "ETIMEDOUT") throw new Error(`git did not answer in ${timeout / 1000} s in ${cwd}`);
    return null;
  }
}

/** The git directory that all worktrees of a repo share, or null outside a repo. */
export function gitCommonDir(cwd: string, timeout = GIT_MS): string | null {
  const dir = git(cwd, ["rev-parse", "--git-common-dir"], timeout);
  return dir ? resolve(cwd, dir) : null;
}

/** Up to 0.4.1 the key of every repo without a github.com origin; now only of old rows. */
export const SHARED_LOCAL_KEY = "__local__";

const LOCAL: RepoIdentity = {
  owner: "",
  repo: "",
  repoKey: SHARED_LOCAL_KEY,
  namespace: "__local__",
  isLocalOnly: true,
};

/** `host/path` of a remote on another host, the same for each clone; null for a path on this disk. */
function remoteKey(url: string): string | null {
  // User name, token, port and query are not part of the identity.
  const m = url.trim().split(/[?#]/, 1)[0]!.match(/^(?:[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:@]+)(?::\d+)?\/|(?:[^@/:]+@)?([^/:@]{2,}):(?!\/\/))(.+)$/i);
  const path = m?.[3].split("/").filter(Boolean).join("/").replace(/\.git$/, "");
  return path ? `${(m![1] ?? m![2]).toLowerCase()}/${path}` : null;
}

/**
 * Key of a repo with no remote: its git directory, which all its worktrees share.
 * A folder that is not in a repo is its own place: one shared key would show the
 * notes of one folder in all others, and a note that is not found does less harm.
 */
function folderKey(cwd: string, timeout?: number): string {
  let path = gitCommonDir(cwd, timeout) ?? resolve(cwd);
  try { path = realpathSync.native(path); } catch { /* the folder is gone */ }
  const name = basename(basename(path) === ".git" ? dirname(path) : path);
  return `${SHARED_LOCAL_KEY}/${sanitizeNamespace(name)}-${createHash("sha256").update(path).digest("hex").slice(0, 8)}`;
}

/**
 * Identity of a checkout. Without a github.com origin the store is one local file
 * for all, and `cwd` gives each repo its own key in it.
 */
export function deriveIdentity(originUrl: string | null, cwd?: string, timeout?: number): RepoIdentity {
  const parsed = originUrl ? parseOriginUrl(originUrl) : null;
  if (parsed) return { ...parsed, isLocalOnly: false };
  if (cwd === undefined) return LOCAL;
  return { ...LOCAL, repoKey: (originUrl && remoteKey(originUrl)) || folderKey(cwd, timeout) };
}
