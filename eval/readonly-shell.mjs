// dontAsk cancels a headless grok run when a shell command is not already
// approved (stopReason "cancelled", is_error true, empty answer). A PreToolUse
// deny returns the reason to the model and the run continues, so one python
// call does not drop the task. The allow list is the built-in read-only
// commands plus the arm's own Bash rules (the cli arm's backant-memory verbs).
// mkdir, touch and tee stay off the list: dontAsk would run them.

export const SAFE_SHELL_PREFIXES = [
  "ls", "cat", "pwd", "head", "tail", "wc", "sort", "uniq", "tr", "cut", "grep", "rg",
  "git status", "git branch", "git log", "git diff", "git show", "git rev-parse",
  "git blame", "git ls-files", "git grep",
];

const NEVER = new Set(["mkdir", "touch", "tee", "python", "python3", "node", "rm", "sed", "perl", "ruby", "bash", "sh"]);

export function bashPrefixes(rules) {
  const out = [];
  for (const rule of rules ?? []) {
    const m = /^Bash\((.*)\)\s*$/.exec(String(rule));
    if (!m) continue;
    let body = m[1].trim();
    if (body.endsWith(":*")) body = body.slice(0, -2).trim();
    else if (body.endsWith("*")) body = body.slice(0, -1).trim();
    if (body) out.push(body);
  }
  return out;
}

function deny(reason) {
  return { decision: "deny", reason };
}

export function shellDecision(command, extraPrefixes = []) {
  const cmd = String(command ?? "");
  if (!cmd.trim()) return deny("empty command");
  if (/[<>`]|\$\(|[\n\r]/.test(cmd)) return deny("redirection or substitution is not allowed");
  const prefixes = [...extraPrefixes, ...SAFE_SHELL_PREFIXES]
    .map((p) => String(p).trim())
    .filter((p) => p && !NEVER.has(p.split(/\s+/)[0]))
    .sort((a, b) => b.length - a.length);
  const segments = cmd.split(/&&|\|\||;|\|/).map((s) => s.trim()).filter(Boolean);
  if (!segments.length) return deny("empty command");
  for (const seg of segments) {
    if (/^\S+=\S/.test(seg)) return deny("environment assignment is not allowed");
    const ok = prefixes.some((p) => seg === p || seg.startsWith(`${p} `));
    if (!ok) return deny(`not a read-only command: ${seg}`);
  }
  return { decision: "allow" };
}

export function allowRulesFor(prefixes) {
  return [...new Set(prefixes.filter(Boolean))].map((p) => `Bash(${p}:*)`);
}
