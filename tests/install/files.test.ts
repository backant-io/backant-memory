import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJson, replaceFile, writeJson } from "../../src/install/files.js";
import { runInstall, runUninstall, withoutHooks } from "../../src/install/installer.js";
import { deniedFiles } from "../../src/hooks/denied.js";

const dir = () => mkdtempSync(join(tmpdir(), "files-"));
afterEach(() => vi.unstubAllEnvs());

describe("the settings files of the user", () => {
  it("keeps the old file complete when the new one cannot be written", () => {
    // WHY: with a full disk the direct write left a cut ~/.claude.json: login and projects gone.
    const d = dir(), f = join(d, ".claude.json");
    writeFileSync(f, '{"login":1}');
    chmodSync(d, 0o500); // no new file is possible here, as on a full disk
    try { expect(() => writeJson(f, { login: 1, mcpServers: {} })).toThrow(); } finally { chmodSync(d, 0o700); }
    expect(readFileSync(f, "utf8")).toBe('{"login":1}');
    expect(readdirSync(d)).toEqual([".claude.json"]);
  });

  it("keeps the mode and a link into a dotfiles repo", () => {
    const d = dir(), real = join(d, "dotfiles.json"), link = join(d, "settings.json");
    writeFileSync(real, "{}");
    chmodSync(real, 0o600);
    symlinkSync(real, link);
    replaceFile(link, '{"a":1}');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe('{"a":1}');
    expect(statSync(real).mode & 0o777).toBe(0o600);
    chmodSync(real, 0o644);
    replaceFile(link, "{}");
    expect(statSync(real).mode & 0o777).toBe(0o644);
    replaceFile(join(d, "new.json"), "{}"); // ~/.claude.json holds the login
    expect(statSync(join(d, "new.json")).mode & 0o777).toBe(0o600);
  });

  it("keeps a link whose file is not there yet, and does not change a file that the user made read-only", () => {
    // WHY: the dotfiles repo is cloned later, and a rename over a link or a 0444 file does not ask.
    const d = dir(), link = join(d, "settings.json"), locked = join(d, "locked.json");
    symlinkSync("dotfiles.json", link);
    replaceFile(link, '{"a":1}');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(d, "dotfiles.json"), "utf8")).toBe('{"a":1}');
    writeFileSync(locked, "{}");
    chmodSync(locked, 0o444);
    expect(() => replaceFile(locked, '{"a":1}')).toThrow(/EACCES/);
    expect(readFileSync(locked, "utf8")).toBe("{}");
  });

  it("names the file that is not valid JSON", () => {
    const f = join(dir(), "settings.json");
    writeFileSync(f, '{"hooks": {},}');
    expect(() => readJson(f)).toThrow(f);
  });
});

it("tells the model to save by itself when the hooks are not installed", () => {
  // WHY: with --no-hook the section said "do not save it again", so nobody saved what the user told.
  const section = readFileSync(join(process.cwd(), "assets/claude-md-section.md"), "utf8").trim();
  expect(section).toMatch(/saved automatically/);
  const text = withoutHooks(section);
  expect(text).not.toMatch(/\*\*[^*]*automatic|do not save it again|no memory call/i);
  expect(text).toContain("Save the decisions, rules and facts that the user tells you with `memory_write`");
  expect(text).toMatch(/^#[^]*\*\*Save what you found out yourself/);
});

it("follows CLAUDE_CONFIG_DIR: install, uninstall and the deny rules", async () => {
  // WHY: Claude Code reads all its files from this folder. `install` wrote to ~/.claude, said
  // "installed", and no session had the memory.
  const home = dir(), cfg = join(home, "work-account"), repo = join(home, "repo");
  mkdirSync(repo);
  vi.stubEnv("HOME", home);
  vi.stubEnv("CLAUDE_CONFIG_DIR", cfg);
  const o = { home: join(home, "mem"), launchAgentsDir: join(home, "agents"), logDir: join(home, "logs"), assetDir: join(process.cwd(), "assets"), exec: async () => ({ stdout: "", code: 0 }) };
  await runInstall(o);
  expect(JSON.parse(readFileSync(join(cfg, ".claude.json"), "utf8")).mcpServers["backant-memory"]).toBeDefined();
  expect(Object.keys(JSON.parse(readFileSync(join(cfg, "settings.json"), "utf8")).hooks)).toHaveLength(6);
  expect(existsSync(join(cfg, "skills/backant-memory/SKILL.md"))).toBe(true);
  expect(existsSync(join(home, ".claude"))).toBe(false);
  expect(existsSync(join(home, ".claude.json"))).toBe(false);
  writeJson(join(cfg, "settings.json"), { ...readJson(join(cfg, "settings.json")), permissions: { deny: [`Read(/${repo}/private/**)`] } });
  expect(deniedFiles(repo)(join(repo, "private/a.ts"))).toBe(true);
  await runUninstall(o);
  expect(readJson(join(cfg, ".claude.json")).mcpServers).toEqual({});
  expect(readJson(join(cfg, "settings.json")).hooks).toEqual({});
});
