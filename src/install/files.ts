import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** A JSON file of the user, {} when it is not there. The bare parse error does not name the file. */
export function readJson(path: string): any {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`${path} is not valid JSON (${(err as Error).message}). Repair it and run the command again; the file was not changed`);
  }
}

/** Where a link goes whose file is not there yet; any other path as it is. */
function linkTarget(path: string): string {
  try { return resolve(dirname(path), readlinkSync(path)); } catch { return path; }
}

/**
 * Write the full new file next to the old one, then put it in place. A direct write first empties
 * the file: with a full disk ~/.claude.json was cut, and it holds the login and the projects.
 */
export function replaceFile(path: string, text: string): void {
  const old = existsSync(path);
  const target = old ? realpathSync(path) : linkTarget(path); // a link into a dotfiles repo stays a link
  if (old) accessSync(target, constants.W_OK); // the user made it read-only, and a rename does not ask
  const tmp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    // Private from the start: the text can hold the login.
    writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    if (old) chmodSync(tmp, statSync(target).mode & 0o777);
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export const writeJson = (path: string, value: unknown): void => replaceFile(path, JSON.stringify(value, null, 2) + "\n");
