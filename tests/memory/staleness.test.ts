import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { anchors, checkStale } from "../../src/memory/staleness.js";
import { citations } from "../../src/hooks/capture.js";

// WHY: a stale row that looks fresh gives a confident wrong answer, and a flag on
// each edit of the file sends the agent back to code that did not change.
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const BASE = ["import x", "", "function send() {", "  retry(3);", "}", "function other() {", "  log();", "}", ""].join("\n");

function repo(git = true) {
  const dir = mkdtempSync(join(tmpdir(), "stale-")); dirs.push(dir);
  const g = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: dir, stdio: "pipe" });
  mkdirSync(join(dir, "src"));
  const put = (text: string, f = "src/a.ts") => writeFileSync(join(dir, f), text);
  put(BASE);
  if (git) { g("init", "-q", "-b", "main"); g("add", "."); g("commit", "-qm", "base"); }
  return { dir, g, put, commit: (m: string) => { g("add", "-A"); g("commit", "-qm", m); } };
}
const row = (dir: string, text = "Retry is in src/a.ts:3-5.", files = ["src/a.ts"]) => ({ id: "s", sources: [...files, "capture:stop", ...anchors(dir, citations(text), files)] });
const changed = (dir: string, r: { sources: string[] }) => checkStale(dir, [r])[0]!.changed;

describe("checkStale", () => {
  it("flags only a change of the cited lines", () => {
    const { dir, put, commit } = repo();
    const r = row(dir);
    expect(changed(dir, r)).toBeUndefined();
    put("// new header\n" + BASE.replace("log()", "log(1)")); commit("other code, and the lines move");
    expect(changed(dir, r)).toBeUndefined();
    put(BASE.replace("retry(3)", "retry(5)")); commit("cited code");
    expect(changed(dir, r)).toEqual(["src/a.ts:3-5"]);
  });

  it("names each file one time, with its changed lines", () => {
    const { dir, put } = repo();
    const r = row(dir, "Retry is in src/a.ts:3-5, the count is src/a.ts:4, the log is src/a.ts:7.");
    put(BASE.replace("retry(3)", "retry(5)"));
    expect(changed(dir, r)).toEqual(["src/a.ts:3-5,4"]);
  });

  it("flags a cited line that has a copy at another place in the file", () => {
    // WHY: "}" is always somewhere in the file. Only the number of copies shows the change.
    const { dir, put } = repo();
    const r = row(dir, "The end is src/a.ts:5.");
    put(BASE.replace("  retry(3);\n}", "  retry(3);\n};"));
    expect(changed(dir, r)).toEqual(["src/a.ts:5"]);
  });

  it("says that a deleted or renamed file is gone", () => {
    const { dir, g, commit } = repo();
    const r = row(dir), noLine = row(dir, "See src/a.ts.");
    g("mv", "src/a.ts", "src/b.ts"); commit("rename");
    expect(changed(dir, r)).toEqual(["src/a.ts (gone)"]);
    expect(changed(dir, noLine)).toEqual(["src/a.ts (gone)"]);
  });

  it("follows the branch that is checked out, and a rebase of the same code is not a change", () => {
    const { dir, g, put, commit } = repo();
    g("checkout", "-qb", "feature"); put(BASE.replace("retry(3)", "retry(9)")); commit("feature");
    const r = row(dir);
    g("checkout", "-q", "main");
    expect(changed(dir, r)).toEqual(["src/a.ts:3-5"]);
    put("readme", "README.md"); commit("main moves");
    g("checkout", "-q", "feature"); g("rebase", "-q", "main");
    expect(changed(dir, r)).toBeUndefined();
  });

  it("works without git, and from a subfolder of a repo", () => {
    const plain = repo(false);
    const r = row(plain.dir);
    expect(changed(plain.dir, r)).toBeUndefined();
    renameSync(join(plain.dir, "src/a.ts"), join(plain.dir, "src/c.ts"));
    expect(changed(plain.dir, r)).toEqual(["src/a.ts (gone)"]);
    const { dir, put } = repo();
    const sub = join(dir, "src");
    const s = row(sub, "Retry is in a.ts:4.", ["a.ts"]);
    expect(changed(dir, s)).toBeUndefined();
    put(BASE.replace("retry(3)", "retry(5)"));
    expect(changed(sub, s)).toEqual(["src/a.ts:4"]);
  });

  it("makes no anchor for a file outside the repo, a file that is not there, or lines that are not there", () => {
    const { dir } = repo();
    expect(anchors(join(dir, "src"), citations("see ../../x.ts:1 and src/no.ts:1 and ../src/a.ts:999"), [])).toEqual([]);
  });

  it("removes the anchors from the sources and leaves other rows as they are", () => {
    const { dir } = repo();
    const note = { sources: ["docs/a.md"] };
    const [a, b] = checkStale(dir, [row(dir), note]);
    expect(a!.sources).toEqual(["src/a.ts", "capture:stop"]);
    expect(b).toBe(note);
  });

  it("stops inside the search when the time is over, and then makes no flag", () => {
    // WHY: 100,000 equal lines are 100,000 candidates for each range. The prompt hook must not wait for them.
    const { dir, put } = repo(false);
    const same = Array.from({ length: 100_000 }, () => "aaaa");
    put(same.join("\n"));
    const t = performance.now();
    const r = row(dir, Array.from({ length: 20 }, (_, i) => `src/a.ts:${i + 1}-${i + 150}`).join(" "));
    expect(performance.now() - t).toBeLessThan(6000);
    const mark = { sources: ["at:src/a.ts:1-150:9:4.000000000000"] };
    const t2 = performance.now();
    expect(checkStale(dir, [mark, mark, mark, r], 20)[0]!.changed).toBeUndefined();
    expect(performance.now() - t2).toBeLessThan(1500);
  });

  it("checks only the file, not the lines, for a very long range", () => {
    const { dir, put } = repo(false);
    put("a\n".repeat(500));
    expect(anchors(dir, citations("src/a.ts:1-400"), [])).toEqual(["at:src/a.ts"]);
    expect(checkStale(dir, [{ sources: ["at:src/a.ts:1-400:9:1.000000000000"] }])[0]!.changed).toBeUndefined();
  });
});
