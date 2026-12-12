import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyEdits, countMemoryRows, materializeRepo, memoryOrigin, runHiddenTest } from "../../eval/code-change.mjs";

const require = createRequire(import.meta.url);
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "cchange-"));
  dirs.push(d);
  return d;
};
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function gitRepo() {
  const src = tmp();
  writeFileSync(join(src, "lib.js"), "exports.add = (a, b) => a + b;\n");
  execFileSync("git", ["-C", src, "init", "-q"]);
  execFileSync("git", ["-C", src, "add", "-A"]);
  execFileSync("git", ["-C", src, "-c", "commit.gpgsign=false", "-c", "user.email=dev@example.com", "-c", "user.name=Dev", "commit", "-q", "-m", "base"]);
  return src;
}

const hidden = `const assert = require("assert");
const path = require("path");
const lib = require(path.join(process.env.FIX_CWD, "lib.js"));
assert.equal(lib.add(2, 2), 4);
`;

describe("code-change sandbox", () => {
  it("applies a snippet once and rejects a missing snippet", () => {
    const root = tmp();
    writeFileSync(join(root, "a.js"), "return a + b;\n");
    applyEdits(root, [{ file: "a.js", find: "return a + b;", replace: "return a - b;" }]);
    expect(readFileSync(join(root, "a.js"), "utf8")).toContain("a - b");
    expect(() => applyEdits(root, [{ file: "a.js", find: "nope", replace: "x" }])).toThrow(/matched 0/);
  });

  it("keeps a one-commit buggy snapshot and grades from outside the repo", () => {
    const src = gitRepo();
    const dest = tmp();
    materializeRepo({
      src, dest,
      edits: [{ file: "lib.js", find: "a + b", replace: "a - b" }],
      origin: "https://github.com/expressjs/express.git",
    });
    expect(execFileSync("git", ["-C", dest, "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim()).toBe("1");
    expect(execFileSync("git", ["-C", dest, "show", "HEAD:lib.js"], { encoding: "utf8" })).toContain("a - b");
    const stored = execFileSync("git", ["-C", dest, "config", "--get", "remote.origin.url"], { encoding: "utf8" }).trim();
    expect(stored).toBe("git@github.com:expressjs/express.git");
    expect(stored).not.toMatch(/token|ghs_|x-access/);
    expect(memoryOrigin("https://github.com/expressjs/express.git")).toBe(stored);
    const names = execFileSync("git", ["-C", dest, "ls-files"], { encoding: "utf8" });
    expect(names).not.toContain("grade");
    const bug = runHiddenTest({ cwd: dest, source: hidden });
    expect(bug.pass).toBe(false);
    expect(readFileSync(join(dest, "lib.js"), "utf8")).not.toContain("FIX_CWD");
    applyEdits(dest, [{ file: "lib.js", find: "a - b", replace: "a + b" }]);
    expect(runHiddenTest({ cwd: dest, source: hidden }).pass).toBe(true);
  });

  it("counts rows in a sqlite memory file and treats a missing home as empty", () => {
    const home = tmp();
    mkdirSync(join(home, "memory"), { recursive: true });
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(join(home, "memory", "ns-x.db"));
    db.exec("create table memory (id text)");
    db.exec("insert into memory (id) values ('a'), ('b')");
    db.close();
    expect(countMemoryRows(home).rows).toBe(2);
    expect(countMemoryRows(tmp()).rows).toBe(0);
  });
});
