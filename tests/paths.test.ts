import { expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { nodePath } from "../src/paths.js";

// WHY: the hooks and the service kept `Cellar/node/<version>/bin/node`. `brew upgrade node`
// deletes that folder, and then each hook and the service stopped with no message.
it("takes the link in PATH that stays after an upgrade of node", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "node-")));
  const dir = (name: string) => { mkdirSync(join(root, name), { recursive: true }); return join(root, name); };
  const cellar = join(dir("Cellar/node/25.9.0/bin"), "node");
  writeFileSync(cellar, "");
  const other = dir("other"), bin = dir("bin");
  writeFileSync(join(other, "node"), "a second node");
  symlinkSync(cellar, join(bin, "node"));
  expect(nodePath([dir("empty"), other, bin].join(delimiter), cellar)).toBe(join(bin, "node"));
  // A manager with a start script (volta, asdf): the link proves nothing, so keep the real file.
  expect(nodePath(other, cellar)).toBe(cellar);
  expect(nodePath(["", ".", "bin"].join(delimiter), cellar)).toBe(cellar);
});
