#!/usr/bin/env node
// The eval runner loads Claude-style hooks. This runner sends the same events
// with other field names, so a hook that reads last_assistant_message or
// tool_input.file_path sees nothing and saves nothing. Map the payload to the
// names the hooks already read, then run the hook command unchanged.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

const EVENT = {
  stop: "Stop",
  subagent_stop: "SubagentStop",
  post_tool_use: "PostToolUse",
  pre_tool_use: "PreToolUse",
  user_prompt_submit: "UserPromptSubmit",
  session_start: "SessionStart",
  session_end: "SessionEnd",
  pre_compact: "PreCompact",
};

const FIELD = {
  hookEventName: "hook_event_name",
  sessionId: "session_id",
  lastAssistantMessage: "last_assistant_message",
  toolName: "tool_name",
  toolInput: "tool_input",
  stopHookActive: "stop_hook_active",
  transcriptPath: "transcript_path",
  permissionMode: "permission_mode",
  agentType: "agent_type",
  agentTranscriptPath: "agent_transcript_path",
};

export function claudeHookInput(raw) {
  let input;
  try { input = JSON.parse(raw || "{}"); } catch { return raw; }
  if (!input || typeof input !== "object" || Array.isArray(input)) return raw;
  const out = { ...input };
  for (const [from, to] of Object.entries(FIELD)) {
    if (out[to] == null && out[from] != null) out[to] = out[from];
  }
  if (typeof out.hook_event_name === "string") {
    out.hook_event_name = EVENT[out.hook_event_name] ?? out.hook_event_name;
  }
  const tool = out.tool_input;
  if (tool && typeof tool === "object" && !Array.isArray(tool)) {
    const next = { ...tool };
    // This runner's file read names the path target_file.
    if (next.file_path == null && next.path == null && typeof next.target_file === "string") next.file_path = next.target_file;
    out.tool_input = next;
  }
  return JSON.stringify(out);
}

export function wrapHookCommand(node, script, command) {
  return `${node} ${script} ${Buffer.from(command, "utf8").toString("base64url")}`;
}

function readStdin() {
  return readFileSync(0, "utf8");
}

if (basename(process.argv[1] ?? "") === "grok-hook-input.mjs" || process.argv[1] === fileURLToPath(import.meta.url)) {
  const encoded = process.argv[2];
  if (!encoded) {
    process.stderr.write("grok-hook-input: missing hook command\n");
    process.exit(1);
  }
  const command = Buffer.from(encoded, "base64url").toString("utf8");
  const child = spawn("sh", ["-c", command], { stdio: ["pipe", "inherit", "inherit"] });
  child.stdin.end(claudeHookInput(readStdin()));
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}
