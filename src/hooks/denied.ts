import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gitCommonDir } from "../memory/repo-identity.js";

/**
 * Files that the user closed with `permissions.deny: ["Read(...)"]`. Claude Code applies
 * these rules to its own tools and not to the program of a hook, so a hook that shows
 * file text must apply them. In doubt a rule covers more here than in Claude Code: the
 * agent can still try to read the file, and then Claude Code decides.
 */
const MANAGED = process.platform === "darwin" ? "/Library/Application Support/ClaudeCode" : "/etc/claude-code";

function denyRules(file: string): string[] {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { return []; }
  try {
    const deny = JSON.parse(text)?.permissions?.deny;
    return Array.isArray(deny) ? deny.filter((r) => typeof r === "string") : [];
  } catch { return ["Read"]; } // The rules are there and cannot be read: show nothing.
}

const list = (dir: string): string[] => { try { return readdirSync(dir).map((f) => join(dir, f)); } catch { return []; } };

/** gitignore wildcards for an absolute path; a pattern for a directory covers all below it. */
function toRegExp(pattern: string): RegExp {
  const parts = pattern.replace(/\/+$/, "").split(/(\*\*\/|\*\*|\*|\?|\[[^\]/]*\])/);
  const any: Record<string, string> = { "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*" };
  return new RegExp(`^${parts.map((p, i) => (i % 2 ? any[p] ?? "[^/]" : p.replace(/[\\^$.|?*+(){}[\]]/g, "\\$&"))).join("")}(?:/.*)?$`, "i");
}

/** The same pattern with the links in its fixed first part resolved. */
function resolved(pattern: string): string[] {
  const wild = pattern.search(/[*?[]/);
  const fixed = wild < 0 ? pattern : pattern.slice(0, pattern.lastIndexOf("/", wild));
  try { return [pattern, realpathSync(fixed || "/").replace(/\/$/, "") + pattern.slice(fixed.length)]; } catch { return [pattern]; }
}

/** Absolute patterns of a rule. `roots` are the places that a leading `/` can stand for. */
function patterns(rule: string, roots: string[]): string[] {
  if (rule === "*" || rule === "Read") return ["/**"];
  const p = /^Read\((.+)\)$/s.exec(rule.trim())?.[1]?.trim();
  // `!` opens a file again: not applied, so that file stays closed here.
  if (!p || p.startsWith("!")) return [];
  if (p.startsWith("//")) return resolved(p.slice(1));
  if (p.startsWith("~/")) return resolved(homedir() + p.slice(1));
  if (p.startsWith("/")) return roots.flatMap((r) => resolved(r + p));
  return [`/**/${p.replace(/^(?:\.\/)+/, "")}`];
}

/** Says if the text of a file must not be shown. Give it the path and the path with all links resolved. */
export function deniedFiles(cwd: string): (path: string) => boolean {
  const project = process.env.CLAUDE_PROJECT_DIR || cwd;
  const user = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const common = gitCommonDir(cwd);
  const dirs = new Set([project, ...(common ? [dirname(common)] : [])]);
  for (let d = resolve(cwd); ; d = dirname(d)) { dirs.add(d); if (d === dirname(d)) break; }
  const found = [
    ...denyRules(join(user, "settings.json")).flatMap((r) => patterns(r, [user])),
    ...[join(MANAGED, "managed-settings.json"), ...list(join(MANAGED, "managed-settings.d"))].flatMap(denyRules).flatMap((r) => patterns(r, [project])),
    ...[...dirs].flatMap((d) => ["settings.json", "settings.local.json"].flatMap((f) => denyRules(join(d, ".claude", f))).flatMap((r) => patterns(r, [d, project]))),
  ];
  const all = [...new Set(found)].map(toRegExp);
  return (path) => all.some((re) => re.test(path));
}
