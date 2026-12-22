import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Reads the messages of one Claude session (stream-json with hook events).
// memory_calls: calls to the memory (MCP tools, or files in the auto-memory directory).
// memory_fault: the memory did not operate, so the run does not measure it.
export function memoryUse(messages) {
  const blocks = (type) => messages.filter((m) => m.type === type).flatMap((m) => (Array.isArray(m.message?.content) ? m.message.content : []));
  const calls = blocks("assistant").filter((c) => c.type === "tool_use" && (c.name.startsWith("mcp__") || JSON.stringify(c.input).includes("/automem")));
  const mcpIds = new Set(calls.filter((c) => c.name.startsWith("mcp__")).map((c) => c.id));
  const hook = messages.find((m) => m.subtype === "hook_response" && m.outcome === "cancelled");
  const server = messages.find((m) => m.subtype === "init")?.mcp_servers?.find((s) => s.status === "failed");
  const results = blocks("user").filter((c) => c.type === "tool_result").map((c) => ({ ...c, text: JSON.stringify(c.content ?? "") }));
  const late = results.find((c) => c.text.includes("(CONNECT_TIMEOUT)"));
  const call = results.find((c) => c.is_error && mcpIds.has(c.tool_use_id) && /timed? ?out|did(n't| not) answer|could not complete/i.test(c.text));
  const fault = hook ? `hook ${hook.hook_event} timed out` : server ? `server ${server.name} failed to connect` : late ? "server connection timed out" : call ? `memory call timed out: ${call.text.slice(0, 200)}` : undefined;
  return { memory_calls: calls.length, memory_fault: fault };
}

function walkFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, name.name);
    if (name.isDirectory()) out.push(...walkFiles(p));
    else out.push(p);
  }
  return out;
}

// Grok json output has no tool list. Count MCP calls from the session events
// written under GROK_HOME before the run directory is removed.
export function grokMemoryUse(home) {
  const events = walkFiles(join(home, "sessions")).filter((p) => p.endsWith("/events.jsonl"));
  let calls = 0, searches = 0, fault;
  for (const file of events) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line) continue;
      let j;
      try { j = JSON.parse(line); } catch { continue; }
      if (j.type === "mcp_tool_call_started") calls++;
      if (j.type === "tool_started" && j.tool_name === "search_tool") searches++;
      if (j.type === "mcp_tool_call_completed" && j.is_timeout) {
        fault = `memory call timed out: ${j.server_name ?? ""} ${j.tool_name ?? ""}`.trim();
      }
      if ((j.type === "mcp_server_failed" || j.type === "mcp_init_failed") && !fault) {
        fault = `server ${j.server_name ?? j.name ?? "mcp"} failed to connect`;
      }
    }
  }
  return { memory_calls: calls, memory_search_calls: searches, memory_fault: fault };
}
