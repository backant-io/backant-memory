import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CANARIES, systemArm, useAndSave } from "../../eval/run.mjs";

const PREFIX = "You have a memory system that keeps what earlier sessions learned.";

describe("competitor arms", () => {
  it("uses the shared instruction and pins an empty store", () => {
    const root = mkdtempSync(join(tmpdir(), "arms-"));
    const lean = systemArm("lean", join(root, "lean"));
    const bank = systemArm("bank", join(root, "bank"));
    const sqlite = systemArm("sqlite", join(root, "sqlite"));
    const kg = systemArm("kg", join(root, "kg"));
    const tail = "Check it first for this topic before you search the code. Before your final answer, save the facts you found (which files, the names, how the parts connect) with it, so that a later session can use them.";
    for (const arm of [lean, bank, sqlite, kg]) {
      expect(arm.append.startsWith(PREFIX)).toBe(true);
      expect(arm.append.endsWith(tail)).toBe(true);
      expect(arm.append).toBe(useAndSave(arm.append.slice(PREFIX.length, arm.append.length - tail.length).trim()));
      expect(arm.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
      expect(arm.checkDaemon).toBe(false);
    }
    expect(lean.mcp["memory-lean"].args).toEqual(["-y", "memory-lean@1.7.0"]);
    expect(lean.mcp["memory-lean"].env.MEMORY_FILE_PATH).toBe(join(root, "lean", "memory.jsonl"));
    expect(lean.mcp["memory-lean"].env.MEMORY_INSTRUCTIONS).toBe("off");
    expect(bank.mcp["memory-bank"].args).toEqual(["-y", "@allpepper/memory-bank-mcp@0.2.2"]);
    expect(bank.mcp["memory-bank"].env.MEMORY_BANK_ROOT).toBe(join(root, "bank"));
    expect(sqlite.mcp["memory-sqlite"].args).toEqual(["-y", "@pepk/mcp-memory-sqlite@1.1.1"]);
    expect(sqlite.mcp["memory-sqlite"].env.HOME).toBe(join(root, "sqlite", "home"));
    expect(sqlite.mcp["memory-sqlite"].env.npm_config_cache).toBeTruthy();
    expect(kg.mcp.memory.args).toContain("@modelcontextprotocol/server-memory@2.2.3");
    expect(CANARIES.lean.save("X").name).toBe("create_entities");
    expect(CANARIES.bank.save("X").name).toBe("memory_bank_write");
    expect(CANARIES.sqlite.find("X").name).toBe("search_nodes");
  });
});
