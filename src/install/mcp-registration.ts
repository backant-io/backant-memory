import { readJson, writeJson } from "./files.js";

const KEY = "backant-memory";

/**
 * Write the `backant-memory` server entry into ~/.claude.json, merging into any
 * existing config without touching sibling keys. `entry` is the full server
 * object the caller wants under the key — this module stays dumb about transport
 * shape (stdio for Claude Code, http for other agents); the installer decides.
 */
export function registerMcpServer(o: { claudeJsonPath: string; entry: object }): void {
  const j = readJson(o.claudeJsonPath);
  j.mcpServers = j.mcpServers ?? {};
  j.mcpServers[KEY] = o.entry;
  writeJson(o.claudeJsonPath, j);
}

export function unregisterMcpServer(o: { claudeJsonPath: string }): void {
  const j = readJson(o.claudeJsonPath);
  if (j.mcpServers && KEY in j.mcpServers) {
    delete j.mcpServers[KEY];
    writeJson(o.claudeJsonPath, j);
  }
}
