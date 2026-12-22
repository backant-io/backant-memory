import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync, readFileSync } from "node:fs";
import { claudePaths, defaultHome, nodePath, resolvePaths } from "../paths.js";
import { ensureToken } from "../daemon/token.js";
import { hasLaunchd, installService, uninstallService, type ExecFn } from "../daemon/launchd.js";
import { registerMcpServer, unregisterMcpServer } from "./mcp-registration.js";
import { upsertManagedBlock, removeManagedBlock } from "./claude-md.js";
import { registerHook, unregisterHook, type HookEvent, assertCompactWindow, setCompactWindow } from "./hook-registration.js";
import { installSkill } from "./skill-install.js";
import { assertWindowFits, recentLoad } from "../context-load.js";

export interface InstallOptions {
  home?: string;
  claudeDir?: string;
  claudeJsonPath?: string;
  launchAgentsDir?: string;
  logDir?: string;
  assetDir?: string;
  cliPath?: string;
  binPath?: string;
  port?: number;
  noHook?: boolean;
  /** Write Claude Code's autoCompactWindow (tokens); unset = leave it alone. */
  compactWindow?: number;
  exec?: ExecFn;
}
export interface InstallReport {
  token: string;
  port: number;
  url: string;
}

// In production every tsup entry lives in dist/ and inlines this module
// (splitting:false), so bundleDir === <pkgroot>/dist regardless of entry
// (cli.js OR postinstall.js). Never use process.argv[1]: via the global bin
// it is the bin shim (or npm symlink), and in postinstall it is postinstall.js.
// In dev/vitest bundleDir is src/install — fine, tests inject all paths.
const bundleDir = dirname(fileURLToPath(import.meta.url));
const defaultAssetDir = () => join(bundleDir, "../assets");
/** SessionEnd's default hook budget is 1.5s total; the summary hook hands off to
 *  a detached worker immediately, but give it headroom to spawn. Seconds. */
const SESSION_SUMMARY_HOOK_TIMEOUT_S = 20;
/** The hooks that install writes, uninstall removes and doctor checks. capture.js is not one of them. */
export const HOOKS: { event: HookEvent; file: string; what: string; timeout?: number; matcher?: string }[] = [
  { event: "SessionStart", file: "session-start-recall", what: "digest" },
  // Ambient recall: every prompt is a cue (no model judgment needed).
  { event: "UserPromptSubmit", file: "prompt-recall", what: "auto-recall" },
  // A subagent gets no UserPromptSubmit: add the recall to its prompt. "Task" is the old tool name.
  { event: "PreToolUse", file: "prompt-recall", what: "subagent recall", matcher: "Agent|Task" },
  { event: "PostToolUse", file: "prompt-recall", what: "answers to questions of the agent", matcher: "AskUserQuestion" },
  // Close the write side: a deterministic session summary at compaction and exit.
  { event: "PreCompact", file: "session-summary", what: "summary", timeout: SESSION_SUMMARY_HOOK_TIMEOUT_S },
  { event: "SessionEnd", file: "session-summary", what: "summary", timeout: SESSION_SUMMARY_HOOK_TIMEOUT_S },
];
/** The part of a command that says that the hook is ours, for each install path. */
const PACKAGE_HOOKS = "backant-memory/dist/hooks/";
// A shell runs the command: a path with a space needs quotes.
const quote = (p: string) => (/\s/.test(p) ? `"${p}"` : p);
export const defaultCliPath = () => join(bundleDir, "cli.js");
// The executable stdio shim (#!/usr/bin/env node → dist/cli.js). Absolute and
// upgrade-stable: Claude Code spawns it directly as `<binPath> serve`.
export const defaultBinPath = () => join(bundleDir, "../bin/backant-memory.js");

export async function runInstall(o: InstallOptions = {}): Promise<InstallReport> {
  // Absolute: launchd starts the service in another folder.
  const home = resolve(o.home ?? resolvePaths().home);
  const claudeDir = o.claudeDir ?? claudePaths().dir;
  // A wrong value must stop the install before it changes a file.
  if (o.compactWindow !== undefined) {
    assertCompactWindow(o.compactWindow);
    assertWindowFits(o.compactWindow, recentLoad(join(claudeDir, "projects")));
  }
  const claudeJsonPath = o.claudeJsonPath ?? claudePaths().json;
  const assetDir = o.assetDir ?? defaultAssetDir();
  const port = o.port ?? 41414;
  const url = `http://127.0.0.1:${port}/mcp`;
  const binPath = o.binPath ?? defaultBinPath();

  const token = ensureToken(join(home, "memory", ".backant-memory-token"));
  // A test gives its own exec.
  if (hasLaunchd || o.exec) await installService({
    exec: o.exec,
    port,
    launchAgentsDir: o.launchAgentsDir,
    logDir: o.logDir,
    cliPath: o.cliPath ?? defaultCliPath(),
    // launchd does not see the environment of the shell.
    home: home === defaultHome() ? undefined : home,
  });
  // Claude Code is registered over STDIO: each session spawns `backant-memory
  // serve`, which resolves the repo-scoped store for its own cwd (isolation +
  // kairos sharing). The launchd daemon stays up as the Ollama supervisor and
  // authenticated /digest + HTTP /mcp surface for other agents.
  // alwaysLoad: with MCP tool search on (the default), a server's tools are
  // deferred behind ToolSearch unless it opts out. Every session that used
  // memory in the transcript audit had to ToolSearch for it first — pin it.
  mkdirSync(claudeDir, { recursive: true });
  registerMcpServer({ claudeJsonPath, entry: { type: "stdio", command: binPath, args: ["serve"], alwaysLoad: true } });
  const section = readFileSync(join(assetDir, "claude-md-section.md"), "utf8").trim();
  upsertManagedBlock(
    join(claudeDir, "CLAUDE.md"),
    o.noHook ? withoutHooks(section) : section
  );
  installSkill(join(claudeDir, "skills"), assetDir);
  if (!o.noHook) {
    const settings = join(claudeDir, "settings.json");
    for (const { event, file, timeout, matcher } of HOOKS) {
      const command = `${quote(nodePath())} ${quote(join(bundleDir, `hooks/${file}.js`))}`;
      // Another node version or npm prefix wrote another command: the hook would run two times.
      unregisterHook(settings, `${PACKAGE_HOOKS}${file}.js`, event, command);
      registerHook(settings, command, { event, timeout, matcher });
    }
  }
  if (o.compactWindow !== undefined) setCompactWindow(join(claudeDir, "settings.json"), o.compactWindow);
  return { token, port, url };
}

/** Without the hooks nothing is automatic: "do not save them again" would lose what the user says. */
export const withoutHooks = (section: string): string => [
  ...section.split("\n\n").filter((p) => !/^\*\*[^*]*automatic/.test(p)),
  "**Recall and save yourself.** Call `memory_recall` at the start of a task and before a decision. Save the decisions, rules and facts that the user tells you with `memory_write`.",
].join("\n\n");

export async function runUninstall(o: InstallOptions = {}): Promise<void> {
  const claudeDir = o.claudeDir ?? claudePaths().dir;
  const claudeJsonPath = o.claudeJsonPath ?? claudePaths().json;
  await uninstallService({ exec: o.exec, launchAgentsDir: o.launchAgentsDir });
  unregisterMcpServer({ claudeJsonPath });
  removeManagedBlock(join(claudeDir, "CLAUDE.md"));
  for (const { event, file } of HOOKS) unregisterHook(join(claudeDir, "settings.json"), `hooks/${file}`, event);
  // skill dir left in place on purpose: harmless, and removal risks deleting user edits
}
