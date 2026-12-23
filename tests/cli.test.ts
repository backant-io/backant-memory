import { describe, it, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOOKS, runInstall, runUninstall } from "../src/install/installer.js";
import { commandsOf } from "../src/install/hook-registration.js";
import { parsePlistSettings } from "../src/daemon/launchd.js";
import { hookChecks } from "../src/doctor.js";

describe("runInstall", () => {
  // On a Mac this call would change the real service.
  it.skipIf(process.platform === "darwin")("registers the hooks on a system with no launchd", async () => {
    // WHY: 0.4.1 stopped at launchctl, so a Linux user got no hook and no MCP server.
    const root = mkdtempSync(join(tmpdir(), "inst-"));
    await runInstall({ home: join(root, "h"), claudeDir: join(root, ".claude"), claudeJsonPath: join(root, ".claude.json"), launchAgentsDir: join(root, "LaunchAgents"), assetDir: join(process.cwd(), "assets") });
    const { hooks } = JSON.parse(readFileSync(join(root, ".claude", "settings.json"), "utf8"));
    for (const { event, file } of HOOKS) expect(commandsOf(hooks, event).filter((c) => c.includes(`${file}.js`)), event).toHaveLength(1);
    expect(existsSync(join(root, "LaunchAgents"))).toBe(false);
  });

  it("wires token, plist, mcp registration, CLAUDE.md, skill, hook — idempotently", async () => {
    const root = mkdtempSync(join(tmpdir(), "inst-"));
    const exec = vi.fn(async () => ({ stdout: "", code: 0 }));
    const cliPath = "/opt/backant/dist/cli.js";
    const binPath = "/opt/backant/bin/backant-memory.js";
    const opts = {
      home: join(root, "kairos-home"),
      claudeDir: join(root, ".claude"),
      claudeJsonPath: join(root, ".claude.json"),
      launchAgentsDir: join(root, "LaunchAgents"),
      logDir: join(root, "Logs"),
      assetDir: join(process.cwd(), "assets"),
      cliPath,
      binPath,
      port: 45999,
      exec,
    };
    const r1 = await runInstall(opts);
    const r2 = await runInstall(opts);
    expect(r1.token).toBe(r2.token);
    const plistFile = join(root, "LaunchAgents", "io.backant.memory.plist");
    expect(existsSync(plistFile)).toBe(true);
    // plist ProgramArguments must point at the injected cli bundle, never a bin shim
    expect(readFileSync(plistFile, "utf8")).toContain(`<string>${cliPath}</string>`);
    // Claude Code is registered over STDIO: spawn the executable bin shim with `serve`.
    const cj = JSON.parse(readFileSync(join(root, ".claude.json"), "utf8"));
    const entry = cj.mcpServers["backant-memory"];
    expect(entry.type).toBe("stdio");
    expect(entry.command.endsWith("bin/backant-memory.js")).toBe(true);
    expect(entry.command).toBe(binPath);
    expect(entry.args).toEqual(["serve"]);
    // WHY: with alwaysLoad the definitions of all nine tools are in each model call (2,171 tokens, 10%
    // of a short session). The server names the two that a session needs often.
    expect(entry.alwaysLoad).toBeUndefined();
    const claudeMd = readFileSync(join(root, ".claude/CLAUDE.md"), "utf8");
    expect(claudeMd).toContain("backant-memory:start");
    // exactly ONE managed block after two installs
    expect((claudeMd.match(/backant-memory:start/g) ?? []).length).toBe(1);
    expect(existsSync(join(root, ".claude/skills/backant-memory/SKILL.md"))).toBe(true);
    const st = JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8"));
    expect(JSON.stringify(st.hooks.SessionStart)).toContain("session-start-recall");
    // exactly ONE SessionStart hook command after two installs
    const hookCmds = (st.hooks.SessionStart as Array<{ hooks?: Array<{ command?: string }> }>)
      .flatMap((entry) => entry.hooks ?? [])
      .filter((h) => String(h.command ?? "").includes("session-start-recall"));
    expect(hookCmds.length).toBe(1);
    // Mid-session and end-of-session hooks are wired too (once each).
    expect(JSON.stringify(st.hooks.UserPromptSubmit).split("prompt-recall").length).toBe(2);
    // Subagents get no UserPromptSubmit: recall is wired on the Agent tool, for that tool only.
    expect(st.hooks.PreToolUse.length).toBe(1);
    expect(st.hooks.PreToolUse[0].matcher).toBe("Agent|Task");
    expect(st.hooks.PreToolUse[0].hooks[0].command).toContain("hooks/prompt-recall.js");
    // The answers of the user to questions of the agent are decisions: saved after that tool only.
    expect(st.hooks.PostToolUse).toHaveLength(1);
    expect(st.hooks.PostToolUse[0].matcher).toBe("AskUserQuestion");
    expect(JSON.stringify(st.hooks.PreCompact).split("session-summary").length).toBe(2);
    expect(JSON.stringify(st.hooks.SessionEnd).split("session-summary").length).toBe(2);
    expect(st.hooks.SessionEnd[0].hooks[0].timeout).toBe(20);
    expect(exec).toHaveBeenCalled(); // launchctl bootstrap + kickstart
  });

  it("refuses a wrong compact window before it changes anything", async () => {
    // WHY: the check ran last, so a wrong number reported a failure after the
    // service, the hooks and ~/.claude.json were changed.
    const root = mkdtempSync(join(tmpdir(), "inst-"));
    const exec = vi.fn(async () => ({ stdout: "", code: 0 }));
    await expect(runInstall({
      home: join(root, "h"), claudeDir: join(root, ".claude"), claudeJsonPath: join(root, ".claude.json"),
      launchAgentsDir: join(root, "LaunchAgents"), logDir: join(root, "Logs"), assetDir: join(process.cwd(), "assets"),
      exec, compactWindow: 50_000,
    })).rejects.toThrow(/>= 100000/);
    expect(exec).not.toHaveBeenCalled();
    expect(readdirSync(root)).toEqual([]);
  });

  it("refuses a compact window smaller than two times the fixed part of the user's sessions", async () => {
    // WHY: with 407 tools in the fixed part, one session compacted 169 times.
    const root = mkdtempSync(join(tmpdir(), "inst-"));
    mkdirSync(join(root, ".claude/projects/p"), { recursive: true });
    writeFileSync(join(root, ".claude/projects/p/s.jsonl"), JSON.stringify({ type: "assistant", entrypoint: "cli", message: { id: "m", usage: { input_tokens: 120_000 } } }));
    const exec = vi.fn(async () => ({ stdout: "", code: 0 }));
    await expect(runInstall({
      home: join(root, "h"), claudeDir: join(root, ".claude"), claudeJsonPath: join(root, ".claude.json"),
      launchAgentsDir: join(root, "LaunchAgents"), logDir: join(root, "Logs"), assetDir: join(process.cwd(), "assets"),
      exec, compactWindow: 200_000,
    })).rejects.toThrow(/fixed part of about 120K tokens .* Use 250000, or switch/);
    expect(exec).not.toHaveBeenCalled();
    expect(readdirSync(join(root, ".claude"))).toEqual(["projects"]);
  });

  const isolated = (root: string) => ({
    claudeDir: join(root, ".claude"), claudeJsonPath: join(root, ".claude.json"), launchAgentsDir: join(root, "LaunchAgents"),
    logDir: join(root, "Logs"), assetDir: join(process.cwd(), "assets"), exec: async () => ({ stdout: "", code: 0 }),
  });

  it("puts the token and the service in BACKANT_MEMORY_HOME", async () => {
    // WHY: the hooks read the token from this home and got none, so each prompt used
    // the slow path, and the daemon answered from the default store.
    const root = mkdtempSync(join(tmpdir(), "inst-"));
    vi.stubEnv("BACKANT_MEMORY_HOME", join(root, "data"));
    try { await runInstall(isolated(root)); } finally { vi.unstubAllEnvs(); }
    expect(existsSync(join(root, "data/memory/.backant-memory-token"))).toBe(true);
    const plist = join(root, "LaunchAgents", "io.backant.memory.plist");
    expect(parsePlistSettings(readFileSync(plist, "utf8")).home).toBe(join(root, "data"));
    vi.stubEnv("BACKANT_MEMORY_HOME", "");
    vi.stubEnv("HOME", root); // the default home, not the one of the developer
    try { await runInstall(isolated(root)); } finally { vi.unstubAllEnvs(); }
    expect(parsePlistSettings(readFileSync(plist, "utf8")).home).toBeUndefined();
  });

  it("an update adds the new hook, replaces the entries of an older path and keeps foreign hooks", async () => {
    // WHY: with another node version or npm prefix the command text differs, so each
    // hook was added again and ran two times for each prompt.
    const root = mkdtempSync(join(tmpdir(), "inst-"));
    const old = (f: string) => ({ hooks: [{ type: "command", command: `/old/node /old/lib/node_modules/backant-memory/dist/hooks/${f}.js` }] });
    const mine = { matcher: "Bash", hooks: [{ type: "command", command: "my-guard" }] };
    const odd = { matcher: "Write" };
    mkdirSync(join(root, ".claude"));
    const settings = join(root, ".claude/settings.json");
    writeFileSync(settings, JSON.stringify({ model: "opus", hooks: {
      SessionStart: [old("session-start-recall")], UserPromptSubmit: [old("prompt-recall")], PreToolUse: [mine, odd],
      PreCompact: [old("session-summary")], SessionEnd: [old("session-summary")],
    } }));
    const o = { ...isolated(root), home: join(root, "h") };
    await runInstall(o);
    await runInstall(o);
    const read = () => JSON.parse(readFileSync(settings, "utf8"));
    expect(readFileSync(settings, "utf8")).not.toContain("/old/node");
    for (const { event, file } of HOOKS) expect(commandsOf(read().hooks, event).filter((c) => c.includes(file)), event).toHaveLength(1);
    await runUninstall(o);
    expect(read()).toEqual({ model: "opus", hooks: { PreToolUse: [mine, odd] } });
  });
});

describe("doctor hook checks", () => {
  // WHY: the check looked for a name in the full text: a hook on one event passed for
  // all events, and a hook whose file is gone or that runs two times passed too.
  it("wants each event to run its hook one time, from a file that exists", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "doc tor-")), "hooks");
    mkdirSync(dir);
    const entry = (f: string, d = dir, node = process.execPath) => ({ hooks: [{ command: `"${node}" "${d}/${f}.js"` }] });
    for (const f of ["session-start-recall", "prompt-recall", "session-summary"]) writeFileSync(join(dir, `${f}.js`), "");
    const good = {
      SessionStart: [entry("session-start-recall")], UserPromptSubmit: [entry("prompt-recall")], PreToolUse: [entry("prompt-recall")], PostToolUse: [entry("prompt-recall")],
      PreCompact: [entry("session-summary")], SessionEnd: [entry("session-summary")],
    };
    const failed = (hooks: unknown) => hookChecks(hooks).filter(([, ok]) => !ok).map(([name]) => name.split(" ")[1]);
    expect(failed(good)).toEqual([]);
    expect(failed(undefined)).toHaveLength(6);
    expect(failed({ ...good, PreToolUse: [] })).toEqual(["PreToolUse"]);
    expect(failed({ ...good, SessionEnd: [entry("session-summary", "/gone/hooks")] })).toEqual(["SessionEnd"]);
    expect(failed({ ...good, UserPromptSubmit: [entry("prompt-recall"), entry("prompt-recall")] })).toEqual(["UserPromptSubmit"]);
    // `brew upgrade node` deletes the folder of the old version.
    expect(failed({ ...good, PreCompact: [entry("session-summary", dir, "/gone/Cellar/node/25.9.0/bin/node")] })).toEqual(["PreCompact"]);
  });
});
