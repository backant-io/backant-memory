import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs eval helper, no types
import { grokMemoryUse, memoryUse } from "../../eval/memory-use.mjs";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const init = (status: string) => ({ type: "system", subtype: "init", mcp_servers: [{ name: "memory", status }] });
const call = { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "mcp__memory__search_nodes", input: { query: "x" } }] } };
const reply = (text: string, is_error = false) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error, content: text }] } });

// A run without its memory must not count as a result of that memory.
describe("memoryUse", () => {
  it("counts a session whose memory operated", () => {
    expect(memoryUse([init("connected"), call, reply("note: the request timed out after 5 s in v1")])).toEqual({ memory_calls: 1, memory_fault: undefined });
  });
  it("marks a hook that was stopped at its limit", () => {
    expect(memoryUse([{ type: "system", subtype: "hook_response", hook_event: "UserPromptSubmit", outcome: "cancelled" }]).memory_fault).toBe("hook UserPromptSubmit timed out");
  });
  it("marks a server that did not connect, at the start or later", () => {
    expect(memoryUse([init("failed")]).memory_fault).toContain("failed to connect");
    expect(memoryUse([init("pending"), reply("dead (CONNECT_TIMEOUT): connection timed out")]).memory_fault).toBe("server connection timed out");
  });
  it("marks a memory call that got no answer", () => {
    expect(memoryUse([init("connected"), call, reply("Request timed out after 30000ms", true)]).memory_fault).toContain("memory call timed out");
  });
});

describe("grokMemoryUse", () => {
  it("counts MCP calls from session events and marks a timeout", () => {
    const home = mkdtempSync(join(tmpdir(), "grok-mem-"));
    const dir = join(home, "sessions", "cwd", "sid");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "events.jsonl"), [
      JSON.stringify({ type: "tool_started", tool_name: "search_tool" }),
      JSON.stringify({ type: "mcp_tool_call_started", server_name: "memory", tool_name: "create_entities" }),
      JSON.stringify({ type: "mcp_tool_call_completed", server_name: "memory", tool_name: "create_entities", success: true, is_timeout: false }),
      JSON.stringify({ type: "mcp_tool_call_started", server_name: "memory", tool_name: "search_nodes" }),
      JSON.stringify({ type: "mcp_tool_call_completed", server_name: "memory", tool_name: "search_nodes", success: false, is_timeout: true }),
    ].join("\n") + "\n");
    expect(grokMemoryUse(home)).toEqual({
      memory_calls: 2,
      memory_search_calls: 1,
      memory_fault: "memory call timed out: memory search_nodes",
    });
  });
});
