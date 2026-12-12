import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cliPathEnv, cliToolsSentence, CLI_K, CLI_SHELL_ALLOW, installCliWrapper } from "../../eval/cli-arm.mjs";

let dir: string;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

describe("cli arm for agents without hooks", () => {
  it("names recall and write, with the same hit count the prompt hook injects", () => {
    const text = cliToolsSentence();
    expect(CLI_K).toBe(4);
    expect(text).toContain("backant-memory recall");
    expect(text).toContain("--k 4");
    expect(text).toContain("backant-memory write");
    expect(text).toContain("--tier stm");
    expect(CLI_SHELL_ALLOW).toEqual(["Bash(backant-memory *)"]);
  });

  it("installs a wrapper that runs this build's cli.js and is first on PATH", () => {
    dir = mkdtempSync(join(tmpdir(), "cli-arm-"));
    const binDir = installCliWrapper(dir, "/build/dist", "/usr/bin/node");
    const script = readFileSync(join(binDir, "backant-memory"), "utf8");
    expect(script).toBe("#!/bin/sh\nexec '/usr/bin/node' '/build/dist/cli.js' \"$@\"\n");
    expect(cliPathEnv(binDir, "/usr/bin")).toBe(`${binDir}:/usr/bin`);
  });
});
