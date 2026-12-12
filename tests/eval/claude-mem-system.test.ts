import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assignClaudeMemPort, claudeMemArmEnv, writeClaudeMemSettings } from "../../eval/claude-mem.mjs";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("claude-mem isolation", () => {
  it("pins the store, port, and telemetry off", () => {
    const store = mkdtempSync(join(tmpdir(), "cmem-env-"));
    dirs.push(store);
    const env = claudeMemArmEnv(store, 43121);
    expect(env.CLAUDE_MEM_DATA_DIR).toBe(store);
    expect(env.CLAUDE_MEM_WORKER_PORT).toBe("43121");
    expect(env.CLAUDE_MEM_TELEMETRY).toBe("0");
    expect(env.DO_NOT_TRACK).toBe("1");
    expect(env.CLAUDE_MEM_OBSERVER_ENABLED).toBe("false");
    expect(env).not.toHaveProperty("CLAUDE_MEM_WORKER_URL");
    const settings = writeClaudeMemSettings(store, 43121);
    expect(settings.CLAUDE_MEM_DATA_DIR).toBe(store);
    expect(settings.CLAUDE_MEM_TELEMETRY).toBe("0");
    expect(settings).not.toHaveProperty("DO_NOT_TRACK");
    const roundTrip = JSON.parse(readFileSync(join(store, "settings.json"), "utf8"));
    expect(roundTrip.CLAUDE_MEM_WORKER_PORT).toBe("43121");
  });

  it("keeps an existing settings key and still forces the data dir", () => {
    const store = mkdtempSync(join(tmpdir(), "cmem-merge-"));
    dirs.push(store);
    writeClaudeMemSettings(store, 43122);
    const first = JSON.parse(readFileSync(join(store, "settings.json"), "utf8"));
    first.CLAUDE_MEM_LOG_LEVEL = "DEBUG";
    first.CLAUDE_MEM_DATA_DIR = join(store, "nope");
    writeFileSync(join(store, "settings.json"), JSON.stringify(first));
    const merged = writeClaudeMemSettings(store, 43122);
    expect(merged.CLAUDE_MEM_LOG_LEVEL).toBe("DEBUG");
    expect(merged.CLAUDE_MEM_DATA_DIR).toBe(store);
  });

  it("assigns a stable port in the worker range", () => {
    const store = mkdtempSync(join(tmpdir(), "cmem-port-"));
    dirs.push(store);
    const a = assignClaudeMemPort(store);
    const b = assignClaudeMemPort(store);
    expect(b).toBe(a);
    expect(a).toBeGreaterThanOrEqual(43100);
    expect(a).toBeLessThan(43900);
  });
});
