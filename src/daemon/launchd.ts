import { execFile } from "node:child_process";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, isAbsolute, relative, resolve } from "node:path";
import { nodePath } from "../paths.js";

export const SERVICE_LABEL = "io.backant.memory";
export type ExecFn = (cmd: string, args: string[]) => Promise<{ stdout: string; code: number }>;

const defaultExec: ExecFn = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, (err, stdout, stderr) =>
      resolve({
        stdout: `${stdout}${stderr}`,
        code: err && typeof (err as NodeJS.ErrnoException).code === "number" ? (err as any).code : err ? 1 : 0,
      }));
  });

export function plistPath(launchAgentsDir?: string): string {
  return join(launchAgentsDir ?? join(homedir(), "Library/LaunchAgents"), `${SERVICE_LABEL}.plist`);
}

export function logDir(dir?: string): string {
  return dir ?? join(homedir(), "Library/Logs/backant-memory");
}

const escapeXml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unescapeXml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** `home`: the data home when it is not the default one. */
export function renderPlist(o: { nodePath: string; cliPath: string; port: number; logDir: string; home?: string }): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${o.nodePath}</string>
    <string>${o.cliPath}</string>
    <string>serve</string>
    <string>--http</string>
    <string>--port</string>
    <string>${o.port}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>EnvironmentVariables</key>
  <dict>
    <key>NODE_OPTIONS</key><string>--expose-gc</string>${o.home ? `
    <key>BACKANT_MEMORY_HOME</key><string>${escapeXml(o.home)}</string>` : ""}
  </dict>
  <key>SoftResourceLimits</key>
  <dict>
    <key>NumberOfFiles</key><integer>4096</integer>
  </dict>
  <key>StandardOutPath</key><string>${o.logDir}/stdout.log</string>
  <key>StandardErrorPath</key><string>${o.logDir}/stderr.log</string>
</dict>
</plist>
`;
}

/**
 * Ownership rules for the one launchd plist on the machine (issue #3).
 *
 * postinstall runs for every install of this package, including as a
 * dependency of something else. Rewriting the plist unconditionally repoints
 * the live service at whatever tree is being installed — and when that tree is
 * a git worktree's node_modules it later disappears, leaving KeepAlive to
 * respawn a missing file forever. So only the service's owner may rewrite it.
 */

/**
 * Semantics verified against npm 10.9.9 and 11.12.1: `-g` exports
 * npm_config_global="true"; `--location=global` exports
 * npm_config_location="global" and leaves npm_config_global unset; a
 * dependency install exports neither key (npm omits configs left at default).
 */
export function isGlobalNpmInstall(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.npm_config_global === "true" || env.npm_config_location === "global";
}

/** The script path an existing plist runs, or undefined if it does not parse. */
export function parsePlistProgramPath(xml: string): string | undefined {
  const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(xml);
  if (!block) return undefined;
  // renderPlist emits [nodePath, cliPath, "serve", …] — the script is second.
  const args = [...block[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => m[1].trim());
  return args.length > 1 ? args[1] : undefined;
}

/** Port and data home of an existing plist: a refresh after an update must keep them. */
export function parsePlistSettings(xml: string): { port?: number; home?: string } {
  const port = /<string>--port<\/string>\s*<string>(\d+)<\/string>/.exec(xml)?.[1];
  const home = /<key>BACKANT_MEMORY_HOME<\/key>\s*<string>([^<]*)<\/string>/.exec(xml)?.[1];
  return { port: port ? Number(port) : undefined, home: home ? unescapeXml(home) : undefined };
}

function isInsidePrefix(prefix: string, target: string): boolean {
  // A relative target proves nothing: npm runs postinstall with cwd set to the
  // package root — which IS installPrefix — so resolve() would land any bare
  // token ("node", "--enable-source-maps", …) inside the prefix and forge
  // ownership. Rejected here rather than in parsePlistProgramPath so the parser
  // keeps reporting the plist faithfully and every caller gets the guarantee.
  if (!isAbsolute(target)) return false;
  // Path containment, not string prefixing: `/x/pkg-old` is not inside `/x/pkg`.
  const rel = relative(resolve(prefix), resolve(target));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * npm exports npm_config_global=true for the *dependencies* of a global install
 * too, so the flag alone would let `npm i -g backant-kairos` seize the plist
 * from the standalone global backant-memory that owns it — and uninstalling
 * kairos would then leave KeepAlive respawning a deleted path. Only a top-level
 * global install may claim ownership.
 *
 * Detected by counting `node_modules` segments (top-level global installs land
 * at <prefix>/lib/node_modules/<name>, nested ones gain a second segment —
 * both verified against npm 11.12.1) rather than by comparing against
 * npm_config_global_prefix: this needs no env var, assumes no `lib/node_modules`
 * layout (Windows global installs have no `lib`), and needs no realpath
 * normalisation between two independently derived paths.
 */
function isTopLevelInstall(installPrefix: string): boolean {
  return installPrefix.split(/[\\/]+/).filter((s) => s === "node_modules").length <= 1;
}

export function shouldRewritePlist(o: {
  plistExists: boolean;
  isGlobalInstall: boolean;
  plistProgramPath?: string;
  installPrefix: string;
}): boolean {
  // postinstall never creates the service — `backant-memory install` does.
  if (!o.plistExists) return false;
  // A top-level global install owns the machine's service, whatever it points
  // at today; a copy bundled inside someone else's global install does not.
  if (o.isGlobalInstall && isTopLevelInstall(o.installPrefix)) return true;
  // Otherwise only a self-refresh: the plist already runs files from this tree.
  return o.plistProgramPath !== undefined && isInsidePrefix(o.installPrefix, o.plistProgramPath);
}

/** The service is launchd only. On another system the hooks open the store themselves. */
export const hasLaunchd = process.platform === "darwin";

function uid(): number { return process.getuid ? process.getuid() : 501; }

export async function installService(
  opts: { exec?: ExecFn; port?: number; launchAgentsDir?: string; logDir?: string; cliPath?: string; home?: string } = {}
): Promise<void> {
  const exec = opts.exec ?? defaultExec;
  const port = opts.port ?? 41414;
  const ld = logDir(opts.logDir);
  const plist = plistPath(opts.launchAgentsDir);
  mkdirSync(ld, { recursive: true });
  mkdirSync(dirname(plist), { recursive: true });
  // Callers must pass an explicit cliPath pointing at dist/cli.js. argv[1] is
  // only a back-compat fallback: under the global bin it is the bin shim, and
  // under npm postinstall it is dist/postinstall.js — both wrong for the plist.
  const cliPath = opts.cliPath ?? process.argv[1];
  writeFileSync(plist, renderPlist({ nodePath: nodePath(), cliPath, port, logDir: ld, home: opts.home }));
  // launchd keeps the definition it loaded: bootstrap on a loaded job returns 5
  // and kickstart restarts the old one, so plist changes never take effect.
  // Boot it out first; "not loaded" is fine.
  await exec("launchctl", ["bootout", `gui/${uid()}/${SERVICE_LABEL}`]);
  // Acceptable bootstrap codes: 0 (loaded) and 5 (already bootstrapped). Anything
  // else is a real failure — surface it instead of reporting a false success.
  const boot = await exec("launchctl", ["bootstrap", `gui/${uid()}`, plist]);
  if (boot.code !== 0 && boot.code !== 5) {
    throw new Error(`launchctl bootstrap failed (code ${boot.code}): ${boot.stdout}`);
  }
  const kick = await exec("launchctl", ["kickstart", "-k", `gui/${uid()}/${SERVICE_LABEL}`]);
  if (kick.code !== 0) {
    throw new Error(`launchctl kickstart failed (code ${kick.code}): ${kick.stdout}`);
  }
}

export async function uninstallService(
  opts: { exec?: ExecFn; launchAgentsDir?: string } = {}
): Promise<void> {
  const exec = opts.exec ?? defaultExec;
  await exec("launchctl", ["bootout", `gui/${uid()}/${SERVICE_LABEL}`]); // not-loaded: fine
  rmSync(plistPath(opts.launchAgentsDir), { force: true });
}

export async function serviceStatus(
  opts: { exec?: ExecFn } = {}
): Promise<"running" | "loaded" | "not-installed"> {
  const exec = opts.exec ?? defaultExec;
  const { stdout, code } = await exec("launchctl", ["print", `gui/${uid()}/${SERVICE_LABEL}`]);
  if (code !== 0) return "not-installed";
  return /state = running/.test(stdout) ? "running" : "loaded";
}
