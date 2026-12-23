#!/usr/bin/env node
// PreToolUse hook. Reads the tool call on stdin and prints a permission decision.
// Extra prefixes (one per line) come from the file named in argv[2], written per run.
import { readFileSync } from "node:fs";
import { shellDecision } from "./readonly-shell.mjs";

const raw = readFileSync(0, "utf8");
let command = "";
try {
  const j = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
  const input = j.tool_input ?? j.toolInput ?? j.input ?? {};
  command = input.command ?? input.cmd ?? "";
} catch {
  command = "";
}
let extra = [];
const extraPath = process.argv[2];
if (extraPath) {
  try { extra = JSON.parse(readFileSync(extraPath, "utf8")); } catch { extra = []; }
}
process.stdout.write(JSON.stringify(shellDecision(command, extra)));
