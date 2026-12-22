import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { GIT_FAST_MS, gitCommonDir } from "../memory/repo-identity.js";
import { claudePaths } from "../paths.js";

/**
 * Files that the user closed with `permissions.deny: ["Read(...)"]`. Claude Code applies
 * these rules to its own tools and not to the program of a hook, so a hook that shows
 * file text must apply them. In doubt a rule covers more here than in Claude Code: the
 * agent can still try to read the file, and then Claude Code decides.
 *
 * ponytail: settings files only. A hook cannot see `--settings`, `--disallowedTools` or a
 * policy helper; BACKANT_MEMORY_CODE=off is for these sessions.
 */
const MANAGED = process.platform === "darwin" ? "/Library/Application Support/ClaudeCode" : "/etc/claude-code";
const MANAGED_PREFERENCES = "/Library/Managed Preferences";

function denyRules(file: string): string[] {
  if (!existsSync(file)) return [];
  try {
    const text = file.endsWith(".plist") ? execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8", timeout: 1000 }) : readFileSync(file, "utf8");
    const deny = JSON.parse(text)?.permissions?.deny;
    return Array.isArray(deny) ? deny.filter((r) => typeof r === "string") : [];
  } catch { return ["Read"]; } // The rules are there and cannot be read: show nothing.
}

const list = (dir: string): string[] => { try { return readdirSync(dir).map((f) => join(dir, f)); } catch { return []; } };

/** `root` is the name of a folder as it is on the disk, `glob` is the part that comes from the rule. */
interface Pattern { root: string; glob: string }

const literal = (s: string) => s.replace(/[\\^$.|?*+(){}[\]]/g, "\\$&");

/** gitignore wildcards; a pattern for a directory covers all below it. */
function toRegExp({ root, glob }: Pattern): RegExp {
  const parts = glob.replace(/\/+$/, "").split(/(\\.|\*\*\/|\*\*|\*|\?|\[[^\]/]*\])/);
  const wild = (p: string) => ({ "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]" })[p]
    // `app/[id]/x.ts`: a set of characters for gitignore, but mostly the name of a folder.
    ?? (p.startsWith("[") ? `(?:[^/]|${literal(p)})` : literal(p.slice(1)));
  return new RegExp(`^${literal(root)}${parts.map((p, i) => (i % 2 ? wild(p) : literal(p))).join("")}(?:/.*)?$`, "i");
}

/** The same pattern with the links in its fixed first part resolved. */
function resolved(root: string, glob: string): Pattern[] {
  // First read `[` as a part of a name: when that folder is not there, it is a wildcard.
  for (const wild of [/[*?\\]/, /[*?[\\]/]) {
    const i = glob.search(wild);
    const at = i < 0 ? glob.length : glob.lastIndexOf("/", i);
    try { return [{ root, glob }, { root: realpathSync(root + glob.slice(0, at) || "/").replace(/\/$/, ""), glob: glob.slice(at) }]; } catch { /* not there */ }
  }
  return [{ root, glob }];
}

/** `roots` are the places that a leading `/` can stand for. */
function patterns(rule: string, roots: string[]): Pattern[] {
  if (rule === "*" || rule === "Read") return [{ root: "", glob: "/**" }];
  const p = /^Read\((.+)\)$/s.exec(rule.trim())?.[1]?.trim();
  // `!` opens a file again: not applied, so that file stays closed here.
  if (!p || p.startsWith("!")) return [];
  if (p.startsWith("//")) return resolved("", p.slice(1));
  if (p.startsWith("~/")) return resolved(homedir(), p.slice(1));
  if (p.startsWith("/")) return roots.flatMap((r) => resolved(r, p));
  return [{ root: "", glob: `/**/${p.replace(/^(?:\.\/)+/, "")}` }];
}

/** Says if the text of a file must not be shown. Give it the path and the path with all links resolved. */
export function deniedFiles(cwd: string): (path: string) => boolean {
  // Other places for the rules and other paths, and no test on that system: show nothing.
  if (process.platform === "win32") return () => true;
  const project = process.env.CLAUDE_PROJECT_DIR || cwd;
  const user = claudePaths().dir;
  let common: string | null;
  try { common = gitCommonDir(cwd, GIT_FAST_MS); } catch { return () => true; } // the rules of the main checkout are not known
  const dirs = new Set([project, ...(common ? [dirname(common)] : [])]);
  for (let d = resolve(cwd); ; d = dirname(d)) { dirs.add(d); if (d === dirname(d)) break; }
  const found = [
    ...denyRules(join(user, "settings.json")).flatMap((r) => patterns(r, [user])),
    ...[
      join(user, "remote-settings.json"), // what the organization sets on claude.ai
      join(MANAGED, "managed-settings.json"), ...list(join(MANAGED, "managed-settings.d")),
      ...[MANAGED_PREFERENCES, join(MANAGED_PREFERENCES, userInfo().username)].map((d) => join(d, "com.anthropic.claudecode.plist")),
    ].flatMap(denyRules).flatMap((r) => patterns(r, [project])),
    ...[...dirs].flatMap((d) => ["settings.json", "settings.local.json"].flatMap((f) => denyRules(join(d, ".claude", f))).flatMap((r) => patterns(r, [d, project]))),
  ];
  const all = found.map(toRegExp);
  return (path) => all.some((re) => re.test(path));
}
