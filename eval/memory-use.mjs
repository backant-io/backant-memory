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
