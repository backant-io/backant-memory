import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { claudePaths, defaultHome, resolvePaths } from "./paths.js";
import { hasLaunchd, serviceStatus, plistPath, parsePlistSettings } from "./daemon/launchd.js";
import { siblingIsHealthy } from "./daemon/supervisor.js";
import { OllamaClient } from "./ollama/client.js";
import { HOOKS } from "./install/installer.js";
import { commandsOf } from "./install/hook-registration.js";
import { SHARED_LOCAL_KEY } from "./memory/repo-identity.js";
import { contextLine, recentLoad } from "./context-load.js";

/** One line for each hook: true when its event runs it exactly one time and the file exists. */
export function hookChecks(hooks: unknown): Array<[string, boolean]> {
  return HOOKS.map(({ event, file, what }) => {
    const path = new RegExp(`"([^"]*hooks/${file}\\.js)"|(\\S*hooks/${file}\\.js)`);
    const found = commandsOf(hooks, event).filter((c) => path.test(c));
    // An upgrade of node can delete the node of the command.
    const gone = found.flatMap((c) => [/^"([^"]+)"|^(\S+)/.exec(c)!, path.exec(c)!]).map((m) => m[1] ?? m[2]!).find((f) => isAbsolute(f) && !existsSync(f));
    return [`hook: ${event} ${what}${found.length > 1 ? ` (registered ${found.length} times)` : ""}${gone ? ` (${gone} is not there; run 'backant-memory install')` : ""}`, found.length === 1 && !gone];
  });
}

/** Rows that exist and do not show: not a failure of the install. */
async function hiddenRows(dbDir: string): Promise<string[]> {
  const notes: string[] = [];
  const other = join(defaultHome(), "memory");
  if (other !== dbDir && existsSync(other) && readdirSync(other).some((f) => /^ns-.*\.db$/.test(f))) {
    notes.push(`${other} holds stores that BACKANT_MEMORY_HOME hides; the README says how to move them`);
  }
  const file = join(dbDir, `ns-${SHARED_LOCAL_KEY}.db`);
  if (existsSync(file)) {
    const { openMemoryDb } = await import("./memory/libsql-db.js");
    const { assignKnownRows } = await import("./memory/local-rows.js");
    const db = await openMemoryDb({ localPath: file });
    const n = await assignKnownRows(db);
    await db.close();
    if (n > 0) notes.push(`${n} older rows have no known repo; 'backant-memory adopt' lists them`);
  }
  return notes;
}

export async function runDoctor(opts: { verifyRestart?: boolean } = {}): Promise<number> {
  const paths = resolvePaths();
  const checks: Array<[string, boolean | string]> = [];
  // Without these nothing can be saved, and recall has only the words.
  const models = await new OllamaClient({ baseUrl: paths.ollamaUrl }).listModels().catch(() => null);
  checks.push([`ollama at ${paths.ollamaUrl}`, models !== null]);
  checks.push([`embedding model ${paths.embeddingModel}${models?.includes(paths.embeddingModel) ? "" : " ('backant-memory install' downloads it)"}`, !!models?.includes(paths.embeddingModel)]);
  if (hasLaunchd) {
    checks.push(["launchd service", await serviceStatus()]);
    checks.push(["plist present", existsSync(plistPath())]);
  }
  if (existsSync(plistPath())) {
    const home = parsePlistSettings(readFileSync(plistPath(), "utf8")).home ?? defaultHome();
    checks.push([`service data home ${home}`, home === resolve(paths.home)]);
  }
  const healthy = await siblingIsHealthy(paths.port);
  if (hasLaunchd) checks.push([`http healthz :${paths.port}`, healthy]);
  checks.push(["token file 0600", existsSync(paths.tokenPath) && (statSync(paths.tokenPath).mode & 0o777) === 0o600]);
  const { dir: claudeDir, json: cj } = claudePaths();
  const mcpEntry = existsSync(cj) ? (JSON.parse(readFileSync(cj, "utf8")).mcpServers ?? {})["backant-memory"] : undefined;
  checks.push(["mcp registered", mcpEntry !== undefined]);
  checks.push(["mcp tools load only when needed (no alwaysLoad: it adds 2,000 tokens to each model call)", mcpEntry !== undefined && !mcpEntry.alwaysLoad]);
  const settingsPath = join(claudeDir, "settings.json");
  checks.push(...hookChecks(existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")).hooks : undefined));
  const cmd = join(claudeDir, "CLAUDE.md");
  checks.push(["CLAUDE.md block", existsSync(cmd) && readFileSync(cmd, "utf8").includes("backant-memory:start")]);
  checks.push(["skill installed", existsSync(join(claudeDir, "skills/backant-memory/SKILL.md"))]);

  if (opts.verifyRestart && healthy) {
    try {
      const pidBefore = (await (await fetch(`http://127.0.0.1:${paths.port}/healthz`)).json()).pid;
      if (typeof pidBefore !== "number" || pidBefore <= 1) {
        checks.push(["relaunch after SIGKILL (no valid pid)", false]);
      } else {
        process.kill(pidBefore, "SIGKILL");
        let pidAfter = pidBefore;
        for (let i = 0; i < 30; i++) {
          await new Promise((r) => setTimeout(r, 1000));
          try {
            pidAfter = (await (await fetch(`http://127.0.0.1:${paths.port}/healthz`)).json()).pid;
            if (pidAfter !== pidBefore) break;
          } catch {}
        }
        checks.push(["relaunch after SIGKILL", pidAfter !== pidBefore]);
      }
    } catch (e) {
      checks.push([`relaunch after SIGKILL (error: ${e})`, false]);
    }
  }

  // Not a check of the install: it does not change the exit code.
  const load = recentLoad(join(claudeDir, "projects"));
  if (load) console.log(contextLine(load, existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")).autoCompactWindow : undefined));

  let ok = true;
  for (const [name, val] of checks) {
    const pass = val === true || val === "running";
    if (!pass) ok = false;
    console.log(`${pass ? "PASS" : "FAIL"}  ${name}${typeof val === "string" ? ` (${val})` : ""}`);
  }
  for (const note of await hiddenRows(paths.dbDir).catch(() => [])) console.log(`NOTE  ${note}`);
  return ok ? 0 : 1;
}
