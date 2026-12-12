import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  citedSpans,
  lineHash,
  anchorSources,
  staleLabels,
  spanPresent,
  applyStaleness,
  readRepoText,
  fileHash,
} from "../../src/memory/staleness.js";

const FILE = ["alpha", "cited line", "omega", "tail"].join("\n") + "\n";

describe("cited line anchors", () => {
  it("keeps a path with its line range and ignores a bare filename", () => {
    const spans = citedSpans("see README.md and src/mail.ts:120-131 then src/mail.ts:127");
    expect(spans.map((s) => [s.path, s.start, s.end])).toEqual([
      ["README.md", null, null],
      ["src/mail.ts", 120, 131],
      ["src/mail.ts", 127, 127],
    ]);
  });

  it("anchors every cited line up to the parser cap", () => {
    // WHY: a cap of 8 hid line changes that sat past the eighth citation.
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i}`);
    const text = lines.join("\n") + "\n";
    const answer = lines.map((_, i) => `src/a.ts:${i + 1}`).join(" ");
    const anchors = anchorSources(answer, new Map([["src/a.ts", text]]), ["src/a.ts"]);
    expect(anchors.filter((a) => a.startsWith("span:")).length).toBe(32);
    expect(anchors.filter((a) => a.startsWith("blob:")).length).toBe(1);
  });

  it("stores a span hash and a whole-file hash for each cited file", () => {
    const files = new Map([["src/mail.ts", FILE]]);
    const anchors = anchorSources("look at src/mail.ts:2 and src/other.ts:1", files, ["src/mail.ts", "capture:stop"]);
    const hash = lineHash(FILE, 2, 2);
    expect(anchors).toContain(`span:src/mail.ts:2-2:${hash}`);
    expect(anchors).toContain(`blob:src/mail.ts:${fileHash(FILE)}`);
    // a citation whose path is not one of the row's files is not anchored
    expect(anchors.some((a) => a.includes("other.ts"))).toBe(false);
  });
});

describe("stale when the cited lines change, not when the file does", () => {
  const files = new Map([["src/mail.ts", FILE]]);
  const hash = lineHash(FILE, 2, 2)!;
  const sources = [`span:src/mail.ts:2-2:${hash}`, `blob:src/mail.ts:${fileHash(FILE)}`];

  it("stays fresh when an unrelated line changes or lines are inserted above", () => {
    const edited = FILE.replace("alpha", "ALPHA");
    const shifted = "inserted\n" + FILE;
    expect(spanPresent(edited, 2, 2, hash)).toBe(true);
    expect(spanPresent(shifted, 2, 2, hash)).toBe(true);
    expect(staleLabels(sources, new Map([["src/mail.ts", edited]]), "span")).toEqual([]);
    expect(staleLabels(sources, new Map([["src/mail.ts", shifted]]), "span")).toEqual([]);
    // the file-level baseline flags both edits
    expect(staleLabels(sources, new Map([["src/mail.ts", edited]]), "file")).toEqual(["src/mail.ts"]);
    expect(staleLabels(sources, new Map([["src/mail.ts", shifted]]), "file")).toEqual(["src/mail.ts"]);
  });

  it("flags the cited range when that text is gone, and when the file is gone", () => {
    const edited = FILE.replace("cited line", "rewritten");
    expect(staleLabels(sources, new Map([["src/mail.ts", edited]]), "span")).toEqual(["src/mail.ts:2-2"]);
    expect(staleLabels(sources, new Map([["src/mail.ts", edited]]), "file")).toEqual(["src/mail.ts"]);
    expect(staleLabels(sources, new Map([["src/mail.ts", null]]), "span")).toEqual(["src/mail.ts:2-2"]);
    expect(staleLabels(sources, new Map([["src/mail.ts", null]]), "file")).toEqual(["src/mail.ts"]);
  });

  it("does not flag a row that has no anchors", () => {
    expect(staleLabels(["src/mail.ts", "capture:stop"], files, "span")).toEqual([]);
    expect(staleLabels(["src/mail.ts", "capture:stop"], files, "file")).toEqual([]);
  });
});

describe("applyStaleness", () => {
  it("adds a stale label only for the mode that matches the edit", () => {
    const dir = mkdtempSync(join(tmpdir(), "stale-"));
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src/mail.ts"), FILE);
    const hash = lineHash(FILE, 2, 2)!;
    const hit = { id: "stm_1", sources: [`src/mail.ts`, `span:src/mail.ts:2-2:${hash}`, `blob:src/mail.ts:${fileHash(FILE)}`] };
    expect(applyStaleness(dir, [hit], "span")[0]!.sources.some((s) => s.startsWith("stale:"))).toBe(false);
    writeFileSync(join(dir, "src/mail.ts"), FILE.replace("alpha", "ALPHA"));
    const spanHit = applyStaleness(dir, [hit], "span")[0]!;
    const fileHit = applyStaleness(dir, [hit], "file")[0]!;
    expect(spanHit.sources.some((s) => s.startsWith("stale:"))).toBe(false);
    expect(fileHit.sources).toContain("stale:src/mail.ts");
    writeFileSync(join(dir, "src/mail.ts"), FILE.replace("cited line", "rewritten"));
    expect(applyStaleness(dir, [hit], "span")[0]!.sources).toContain("stale:src/mail.ts:2-2");
  });

  it("refuses a path that escapes the repo", () => {
    const dir = mkdtempSync(join(tmpdir(), "stale-"));
    expect(readRepoText(dir, "../etc/passwd")).toBeNull();
    expect(readRepoText(dir, "src/../../etc/passwd")).toBeNull();
    expect(readRepoText(dir, "-rf")).toBeNull();
  });
});
