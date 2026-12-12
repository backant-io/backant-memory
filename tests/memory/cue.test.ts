import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openMemoryDb } from "../../src/memory/libsql-db.js";
import { lexicalCue } from "../../src/memory/cue.js";
import { recall } from "../../src/tools/memory/recall.js";
import { embeddingToJson } from "../../src/memory/embedding-util.js";

let tempDir: string;
afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

const fakeEmbedder = {
  async embed(text: string) {
    const v = new Float32Array(8);
    for (let i = 0; i < text.length; i++) v[i % 8] += (text.charCodeAt(i) % 13) / 10;
    return v;
  },
} as never as import("../../src/ollama/embeddings.js").Embedder;

describe("lexicalCue", () => {
  it("keeps a short session-start phrase intact", () => {
    // WHY: those cues have no identifier. Stripping the one function word would
    // change a recall path this formulation does not measure.
    expect(lexicalCue("known pitfalls and failure signatures")).toBe("known pitfalls and failure signatures");
    expect(lexicalCue("deployment health check command")).toBe("deployment health check command");
  });

  it("leads with the identifier, expands it, and drops function words", () => {
    // WHY: FTS ORs every token. "how"/"the"/"when" then outrank the area term
    // when a later question shares only those words with the wrong capture.
    const cue = lexicalCue("How does Flask sign the session cookie, and what happens to existing user sessions when I rotate SECRET_KEY?");
    expect(cue).toBe("SECRET_KEY secret key Flask sign session cookie happens existing user sessions rotate");
    expect(cue.split(" ")).not.toContain("how");
    expect(cue.split(" ")).not.toContain("the");
  });

  it("expands a path hint into the directory and file stem", () => {
    const parts = lexicalCue("read src/flask/sessions.py before answering the question").split(" ");
    expect(parts.slice(0, 5)).toEqual(["src/flask/sessions.py", "src", "flask", "sessions", "py"]);
  });
});

describe("recall FTS uses the lexical cue", () => {
  // Same embedding on every row, so cosine cannot break the tie. The prompt is a
  // later question about shell completion. The flag-group capture shares the
  // function words ("how", "what", "flag"); the completion capture shares the
  // content words. Raw OR-of-every-token ranks the flag group first.
  it("ranks the area that shares the content words above the area that shares function words", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "cue-"));
    const db = await openMemoryDb({ localPath: join(tempDir, "mem.db"), repo: "spf13/cobra" });
    const vec = embeddingToJson(await fakeEmbedder.embed("tied"));
    const rows: [string, string][] = [
      ["life", "Q: In what order do Cobra's run hooks fire, and if both the root command and a subcommand define PersistentPreRun, which on\nA: execute runs PersistentPreRun(E), then PreRun(E), Run(E), PostRun(E) and PersistentPostRun(E). For each pair the E version wins if both are set. By default Cobra walks from the command up through its "],
      ["shell", "Q: How do the shell completion scripts that Cobra generates get the candidates from my program at run time?\nA: The scripts call the program with a hidden command '__complete' (alias '__completeNoDesc'). ExecuteC adds it with initCompleteCmd, and removes it again unless it is the command being called, so it doe"],
      ["flags", "Q: How does MarkFlagsMutuallyExclusive work under the hood, and what error does the user see when they break it?\nA: MarkFlagsMutuallyExclusive (like MarkFlagsRequiredTogether and MarkFlagsOneRequired) first merges persistent flags, then stores the group on each flag as a pflag annotation: key cobra_annotation_mutua"],
    ];
    for (const [id, content] of rows) {
      await db.batch([
        {
          sql: `INSERT INTO memory (id,repo,tier,type,content,sources,weight,created,last_reinforced,embedding)
                VALUES (?,?,?,?,?,?,?,?,?, vector32(?))`,
          args: [id, "spf13/cobra", "stm", "observation", content, "[]", 1, "2026-01-01", "2026-01-01", vec],
        },
        {
          sql: "INSERT INTO memory_fts(rowid, content) VALUES ((SELECT rowid FROM memory WHERE id = ?), ?)",
          args: [id, content],
        },
      ]);
    }
    const hits = await recall({
      db,
      embedder: fakeEmbedder,
      repo: "spf13/cobra",
      input: { cue: "How do I give dynamic completions for a flag's value, and what do the ShellCompDirective values mean?", k: 3 },
    });
    expect(hits[0]?.id).toBe("shell");
    await db.close();
  });
});
