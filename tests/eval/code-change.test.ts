import { createClient } from "@libsql/client";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyEdits, countMemoryRows, materializeRepo, memoryOrigin, privateDir, runHiddenTest, transcriptSteps } from "../../eval/code-change.mjs";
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

  it("keeps a one-commit buggy snapshot without the test in it", () => {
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
    expect(readFileSync(join(dest, "lib.js"), "utf8")).not.toContain("FIX_CWD");
  });

  // sandbox-exec is on macOS only; elsewhere the runner refuses to grade.
  const onMac = it.skipIf(process.platform !== "darwin");

  onMac("fails on the bug and passes on the fix", () => {
    const run = tmp();
    const repo = materializeRepo({ src: gitRepo(), dest: join(run, "repo"), edits: [{ file: "lib.js", find: "a + b", replace: "a - b" }] });
    expect(runHiddenTest({ run, cwd: repo, source: hidden }).pass).toBe(false);
    applyEdits(repo, [{ file: "lib.js", find: "a - b", replace: "a + b" }]);
    expect(runHiddenTest({ run, cwd: repo, source: hidden }).pass).toBe(true);
  });

  onMac("grades changed code without its network, outside writes and our variables", () => {
    const run = tmp();
    const outside = join(tmp(), "escape.txt");
    process.env.FIX_TEST_SECRET = "s3cret";
    const attempt = (js: string) => runHiddenTest({ run, cwd: run, source: js });
    try {
      expect(attempt(`require("fs").writeFileSync(process.env.HOME + "/in.txt", "x")`).pass).toBe(true);
      const write = attempt(`require("fs").writeFileSync(${JSON.stringify(outside)}, "x")`);
      expect(write.output).toMatch(/EPERM/);
      expect(existsSync(outside)).toBe(false);
      expect(attempt(`const s = require("net").createServer(); s.on("error", (e) => { console.error(e.code); process.exit(1); }); s.listen(0, "127.0.0.1", () => process.exit(0))`).output).toMatch(/EPERM/);
      expect(attempt(`console.log(JSON.stringify(process.env))`).output).not.toContain("s3cret");
      // An app that LaunchServices starts for the process has no sandbox.
      expect(attempt(`process.exit(require("child_process").spawnSync("/usr/bin/open", ["-g", "-j", "-a", "Calculator"]).status)`).pass).toBe(false);
      // Its output goes to the result file: it must not hold a private file.
      expect(attempt(`require("fs").readdirSync(${JSON.stringify(homedir())})`).output).toMatch(/EPERM/);
    } finally { delete process.env.FIX_TEST_SECRET; }
  });

  it("refuses a dependency directory that is a link or open to other users", () => {
    const root = tmp();
    expect(privateDir(join(root, "ok"))).toBe(join(root, "ok"));
    symlinkSync(join(root, "ok"), join(root, "link"));
    expect(() => privateDir(join(root, "link"))).toThrow(/not a link/);
    chmodSync(join(root, "ok"), 0o755);
    expect(() => privateDir(join(root, "ok"))).toThrow(/0700/);
  });

  it("counts rows in a sqlite memory file and treats a missing home as empty", async () => {
    const home = tmp();
    mkdirSync(join(home, "memory"), { recursive: true });
    const client = createClient({ url: `file:${join(home, "memory", "ns-x.db")}` });
    await client.execute("create table memory (id text)");
    await client.execute("insert into memory (id) values ('a'), ('b')");
    client.close();
    expect((await countMemoryRows(home)).rows).toBe(2);
    expect((await countMemoryRows(tmp())).rows).toBe(0);
  });

  it("counts the tokens of a turn one time and gives them to the kind of its tool call", () => {
    const usage = { input_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 9 };
    const call = (id: string, tool: string, name: string, input: object) => JSON.stringify({ type: "assistant", message: { id, usage, content: [{ type: "tool_use", id: tool, name, input }] } });
    const steps = transcriptSteps([
      call("m1", "t1", "Grep", {}),
      call("m1", "t2", "Read", {}), // same message in a second line: not a new turn
      call("m2", "t3", "Bash", { command: "npm test" }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t3", content: "ok" }] } }),
      JSON.stringify({ type: "assistant", message: { id: "m3", usage, content: [{ type: "text", text: "done" }] } }),
    ].join("\n"));
    expect(steps.map((s: { kind: string }) => s.kind)).toEqual(["search", "test", "answer"]);
    expect(steps.map((s: { tokens: number }) => s.tokens)).toEqual([110, 110, 110]);
    expect(steps[1].result_chars).toBe(4);
  });
});
