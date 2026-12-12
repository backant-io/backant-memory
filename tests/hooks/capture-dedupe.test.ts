import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openMemoryDb, type MemoryDb } from "../../src/memory/libsql-db.js";
import { Embedder } from "../../src/ollama/embeddings.js";
import { OllamaClient } from "../../src/ollama/client.js";
import { recall } from "../../src/tools/memory/recall.js";
import { writeStm } from "../../src/tools/memory/write-stm.js";
import { buildCapture } from "../../src/hooks/capture.js";
import {
  mergeCaptureContent,
  mergeCaptureSources,
  questionJaccard,
  sameCaptureArea,
  storeCapture,
} from "../../src/hooks/capture-dedupe.js";

let tempDir: string;
afterEach(() => { if (tempDir) rmSync(tempDir, { recursive: true, force: true }); });

const PAD = "x".repeat(180);

function citing(prompt: string, files: string[], reads: string[] = [], sentence = "The behavior lives here.") {
  const body = `${sentence} ${files.map((f, i) => `\`${f}:${20 + i}\``).join(" ")} ${PAD}`;
  return buildCapture(prompt, body, reads)!;
}

async function setup() {
  tempDir = mkdtempSync(join(tmpdir(), "capture-dedupe-"));
  const db = await openMemoryDb({ localPath: join(tempDir, "mem.db"), repo: "o/flask" });
  const client = new OllamaClient();
  vi.spyOn(client, "embed").mockResolvedValue(new Float32Array([1, 0, 0, 0]));
  const embedder = new Embedder({ client, model: "test" });
  return { db, embedder };
}

async function validRows(db: MemoryDb) {
  return db.all<{ id: string; content: string; sources: string; valid_to: string | null; revision_count: number }>(
    "SELECT id, content, sources, valid_to, revision_count FROM memory WHERE valid_to IS NULL ORDER BY created"
  );
}

describe("capture dedupe (same code area)", () => {
  // WHY: recall has a few slots. Two captures of the same files fill them with
  // copies, and the older answer is the one a later question should not prefer.
  const sign = "how does flask sign the session cookie with itsdangerous";
  const fallback = "how does flask sign the session cookie with a fallback key";

  it("treats cited files that share half their union as the same area", () => {
    const a = citing(sign, ["src/flask/sessions.py"]);
    const b = citing("unrelated wording about headers", ["src/flask/sessions.py", "src/flask/app.py"]);
    expect(sameCaptureArea(a.sources, b.sources, a.content, b.content)).toBe(true);
  });

  it("does not treat a shared read, or one shared citation, as the same area", () => {
    // WHY: neighboring areas read the same hub files. Merging those would
    // leave one row for the whole repo and drop the other area's map.
    const sessions = citing("how does flask sign the session cookie", ["src/flask/sessions.py", "src/flask/app.py"], ["src/flask/app.py"]);
    const blueprints = citing("how are nested blueprint url prefixes joined", ["src/flask/sansio/blueprints.py"], ["src/flask/app.py"]);
    expect(sameCaptureArea(sessions.sources, blueprints.sources, sessions.content, blueprints.content)).toBe(false);
    const partial = citing("why do some responses get a vary cookie header", ["src/flask/sessions.py", "src/flask/ctx.py"]);
    expect(sameCaptureArea(sessions.sources, partial.sources, sessions.content, partial.content)).toBe(false);
  });

  it("merges a similar question that shares one cited file", () => {
    expect(questionJaccard(sign, fallback)).toBeGreaterThanOrEqual(0.45);
    const a = citing(sign, ["src/flask/sessions.py", "src/flask/app.py"]);
    const b = citing(fallback, ["src/flask/json/tag.py", "src/flask/sessions.py"]);
    expect(sameCaptureArea(a.sources, b.sources, a.content, b.content)).toBe(true);
  });

  it("keeps the new answer and the earlier question, with newest files first", () => {
    const prev = citing(sign, ["src/flask/sessions.py"], ["src/flask/app.py"]);
    const next = citing(fallback, ["src/flask/sessions.py", "src/flask/json/tag.py"]);
    const content = mergeCaptureContent(prev.content, next.content);
    expect(content).toContain("fallback key");
    expect(content).toContain("earlier:");
    expect(content).toContain("itsdangerous");
    expect(content).not.toContain("The behavior lives here. The behavior");
    const sources = mergeCaptureSources(prev.sources, next.sources);
    expect(sources.slice(0, 3)).toEqual(["src/flask/sessions.py", "src/flask/json/tag.py", "src/flask/app.py"]);
    expect(sources).toContain("capture:n=2");
    expect(sources.at(-1)).toBe("capture:stop");
  });

  it("caps a merged file map at 8 so a growing area does not become a long list", () => {
    const mark = (files: string[], n: number) => [...files, `capture:n=${n}`, "capture:stop"];
    const prev = mark(["src/a/1.ts", "src/a/2.ts", "src/a/3.ts", "src/a/4.ts", "src/a/5.ts"], 5);
    const next = mark(["src/b/1.ts", "src/b/2.ts", "src/b/3.ts", "src/b/4.ts", "src/b/5.ts"], 5);
    const merged = mergeCaptureSources(prev, next);
    const paths = merged.filter((s) => !s.startsWith("capture:"));
    expect(paths).toHaveLength(8);
    expect(paths.slice(0, 5)).toEqual(["src/b/1.ts", "src/b/2.ts", "src/b/3.ts", "src/b/4.ts", "src/b/5.ts"]);
    expect(merged).toContain("capture:n=8");
  });

  it("replaces the older row and leaves one valid capture recall can return", async () => {
    const { db, embedder } = await setup();
    const first = citing(sign, ["src/flask/sessions.py", "src/flask/app.py"]);
    const inserted = await storeCapture({ db, embedder, content: first.content, sources: first.sources });
    expect(inserted.action).toBe("insert");

    const second = citing(fallback, ["src/flask/sessions.py", "src/flask/app.py"], [], "Rotation uses the fallback list.");
    const replaced = await storeCapture({ db, embedder, content: second.content, sources: second.sources });
    expect(replaced.action).toBe("replace");
    expect(replaced.id).toBe(inserted.id);
    expect(replaced.invalidated).toEqual([]);

    const rows = await validRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.content).toContain("Rotation uses the fallback list.");
    expect(rows[0]!.content).toContain("itsdangerous");
    expect(rows[0]!.revision_count).toBe(1);

    const hits = await recall({ db, embedder, input: { cue: "itsdangerous session cookie", k: 5 } });
    expect(hits.map((h) => h.id)).toEqual([inserted.id]);
    expect(hits[0]!.content).toContain("fallback");

    const third = citing(fallback, ["src/flask/sessions.py", "src/flask/app.py"], [], "A third pass notes the max age.");
    const again = await storeCapture({ db, embedder, content: third.content, sources: third.sources });
    expect(again.action).toBe("replace");
    expect(await validRows(db)).toHaveLength(1);
    await db.close();
  });

  it("keeps a different area and a non-capture row", async () => {
    const { db, embedder } = await setup();
    const sessions = citing(sign, ["src/flask/sessions.py", "src/flask/app.py"]);
    const blueprints = citing("how are nested blueprint url prefixes joined", ["src/flask/sansio/blueprints.py"], ["src/flask/app.py"]);
    await storeCapture({ db, embedder, content: sessions.content, sources: sessions.sources });
    await storeCapture({ db, embedder, content: blueprints.content, sources: blueprints.sources });
    await writeStm({
      db, embedder,
      input: { type: "observation", content: sessions.content, sources: ["src/flask/sessions.py", "note"] },
    });
    const rows = await validRows(db);
    expect(rows).toHaveLength(3);
    const hits = await recall({ db, embedder, input: { cue: "blueprint url prefixes", k: 5 } });
    expect(hits.length).toBeGreaterThanOrEqual(1);
    await db.close();
  });

  it("invalidates the extra copies when two stored captures match the new one", async () => {
    const { db, embedder } = await setup();
    const files = ["src/flask/sessions.py", "src/flask/app.py"];
    const a = await storeCapture({ db, embedder, ...citing(sign, files) });
    // A second row of the same area, as stores written before dedupe still have.
    const dup = citing(sign, files);
    const b = await writeStm({ db, embedder, input: { type: "observation", content: dup.content, sources: dup.sources } });
    const next = citing(fallback, files, [], "Only the fallback path remains.");
    const replaced = await storeCapture({ db, embedder, content: next.content, sources: next.sources });
    expect(replaced.action).toBe("replace");
    expect(replaced.invalidated).toHaveLength(1);
    const rows = await validRows(db);
    expect(rows).toHaveLength(1);
    expect([a.id, b.id]).toContain(rows[0]!.id);
    const gone = replaced.invalidated[0]!;
    const dead = await db.get<{ valid_to: string }>("SELECT valid_to FROM memory WHERE id = ?", [gone]);
    expect(dead?.valid_to).toBeTruthy();
    const fts = await db.all("SELECT rowid FROM memory_fts WHERE memory_fts MATCH ?", ["itsdangerous"]);
    expect(fts).toHaveLength(1);
    await db.close();
  });
});
