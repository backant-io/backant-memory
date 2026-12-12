// Headless agents that have a shell and no hooks. The arm puts `backant-memory`
// on PATH and tells the agent to recall, then write. dontAsk denies any shell
// command that is not on the read-only list, so the arm also carries an allow
// rule for this one command. The store stays outside the repo.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

// Same hit count the prompt-recall hook injects, so the instruction does not
// ask for a larger dump than the hook arm shows.
export const CLI_K = 4;

export function cliToolsSentence() {
  return `It is the shell command backant-memory (\`backant-memory recall --cue "<topic>" --k ${CLI_K}\`, then \`backant-memory write --tier stm --type observation --content "<facts>" --source "<path>"\`).`;
}

// Prefix form: every segment must match, so a chain cannot smuggle another command.
export const CLI_SHELL_ALLOW = ["Bash(backant-memory *)"];

function shQuote(s) {
  return `'${String(s).replaceAll("'", `'\\''`)}'`;
}

/** Executable named backant-memory that runs this build's cli.js. */
export function installCliWrapper(store, dist, node) {
  const binDir = join(store, "bin");
  mkdirSync(binDir, { recursive: true });
  const wrapper = join(binDir, "backant-memory");
  writeFileSync(wrapper, `#!/bin/sh\nexec ${shQuote(node)} ${shQuote(join(dist, "cli.js"))} "$@"\n`);
  chmodSync(wrapper, 0o755);
  return binDir;
}

export function cliPathEnv(binDir, path = "") {
  return path ? `${binDir}${delimiter}${path}` : binDir;
}
