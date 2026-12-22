import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs eval helper, no types
import { claudeMemEnv } from "../../eval/claude-mem.mjs";

describe("claude-mem competitor", () => {
  it("keeps every path out of the real home and sends nothing out", () => {
    const env = claudeMemEnv(join("/stores", "claude-mem", "0"), 4242);
    for (const v of Object.values(env)) expect(String(v)).not.toContain(homedir());
    for (const k of ["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "CLAUDE_MEM_DATA_DIR"]) expect(env[k]).toMatch(/^\/stores\/claude-mem\//);
    expect(env).toMatchObject({ CLAUDE_MEM_TELEMETRY: "0", DO_NOT_TRACK: "1", ANONYMIZED_TELEMETRY: "False", CLAUDE_MEM_OBSERVER_ENABLED: "false", CLAUDE_MEM_WORKER_PORT: "4242" });
  });
});
