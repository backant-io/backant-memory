import { describe, it, expect, afterEach, vi } from "vitest";
import { createClient } from "@libsql/client";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openMemoryDb } from "../src/memory/libsql-db.js";
import type { Embedder } from "../src/ollama/embeddings.js";
import {
  humanAge,
  recallLines,
  runEpisode,
  runForget,
  runRecall,
  runReinforce,
  runSaid,
  runWrite,
  openCliStore,
  type CliStore,
} from "../src/memory-verbs.js";
import { reviseLtm } from "../src/tools/memory/revise-ltm.js";
import { edgePropose } from "../src/tools/edges/propose.js";
import { saveStatement } from "../src/memory/statements.js";
import { CLI_MEMORY_VERBS } from "../src/constants.js";
import { renderUsageReport } from "../src/usage.js";

const fakeEmbedder = { embed: async () => new Float32Array([0.1, 0.2, 0.3, 0.4]) } as unknown as Embedder;
let tempDir: string;
afterEach(() => { if (tempDir) rmSync(tempDir, { recursive: true, force: true }); });

async function store(repo = "o/repo-a"): Promise<CliStore> {
  tempDir = mkdtempSync(join(tmpdir(), "memory-verbs-"));
  const db = await openMemoryDb({ localPath: join(tempDir, "ns.db"), repo });
  return { db, repo, embedder: fakeEmbedder };
}

// WHY: employees are told to reach memory through the CLI and never through MCP
// (owner ruling, hireable-employees spec §12). These four verbs are that surface,
// so each one has to reach the SAME repo-scoped store the MCP tools serve and
// carry the same defaults; a CLI that diverges quietly is worse than no CLI.
describe("the four memory verbs the office CLI exposes", () => {
  it("write --tier stm lands a row stamped with the repo, and recall finds it", async () => {
    const s = await store();
    const written = await runWrite(s, {
      tier: "stm", type: "lesson", source: "docs/thing.md",
      content: "zarquon threadbare lantern: the cue words here appear nowhere else",
    });
    expect(written.id).toMatch(/^stm_/);
    const row = await s.db.get<{ repo: string; tier: string }>(
      "SELECT repo, tier FROM memory WHERE id = ?", [written.id]
    );
    expect(row).toMatchObject({ repo: "o/repo-a", tier: "stm" });
    // A cue that exists in no other test: the recall cache keys on the cue, so a
    // shared one can return a warm result and hide a broken retrieval path.
    const lines = await runRecall(s, { cue: "zarquon threadbare lantern" });
    expect(lines.map((l) => JSON.parse(l).id)).toContain(written.id);
    await s.db.close();
  });

  it("write --tier ltm without a reason is refused, and with one it lands", async () => {
    const s = await store();
    await expect(runWrite(s, {
      tier: "ltm", type: "principle", content: "c", source: "s",
    })).rejects.toThrow(/ltm writes require a reason/);
    const ok = await runWrite(s, {
      tier: "ltm", type: "principle", content: "c", source: "s", reason: "verified twice",
    });
    expect(ok.id).toMatch(/^ltm_/);
    await s.db.close();
  });

  it("write refuses a tier outside the closed set, naming the flag", async () => {
    const s = await store();
    await expect(runWrite(s, {
      tier: "medium", type: "lesson", content: "c", source: "s",
    })).rejects.toThrow(/--tier must be one of stm\|ltm/);
    await s.db.close();
  });

  // WHY: the MCP memory_write schema leaves `type` a free string and live rows
  // carry types outside the MemoryType union. A CLI that closed the set would
  // refuse writes the store it shares already holds.
  it("write accepts a type outside the MemoryType union, as the MCP tool does", async () => {
    const s = await store();
    const written = await runWrite(s, {
      tier: "stm", type: "gotcha", content: "c", source: "s",
    });
    const row = await s.db.get<{ type: string }>("SELECT type FROM memory WHERE id = ?", [written.id]);
    expect(row?.type).toBe("gotcha");
    await expect(runWrite(s, {
      tier: "stm", type: "   ", content: "c", source: "s",
    })).rejects.toThrow(/--type must not be empty/);
    await s.db.close();
  });

  it("reinforce moves the weight and reports the number it moved it to", async () => {
    const s = await store();
    const written = await runWrite(s, {
      tier: "stm", type: "lesson", content: "c", source: "s",
    });
    expect(written.weight).toBe(1.0);
    // Weight is capped at 1.0, so a fresh write cannot go UP: the honest
    // demonstration that the verb moves the number is to move it down first.
    const down = await runReinforce(s, { id: written.id, factor: 0.5, reason: "decay" });
    expect(down.new_weight).toBe(0.5);
    const up = await runReinforce(s, { id: written.id });
    expect(up.new_weight).toBeCloseTo(0.6, 10);
    await s.db.close();
  });

  it("reinforce defaults to the act-cite category, which is what raises verdict_boost", async () => {
    const s = await store();
    const written = await runWrite(s, { tier: "stm", type: "lesson", content: "c", source: "s" });
    await runReinforce(s, { id: written.id });
    const cited = await s.db.get<{ act_citations: number; verdict_boost: number }>(
      "SELECT act_citations, verdict_boost FROM memory WHERE id = ?", [written.id]
    );
    expect(cited).toMatchObject({ act_citations: 1, verdict_boost: 1 });
    // A free-text reason is NOT a note: it is a category, and one outside the
    // citation set records no citation at all.
    await runReinforce(s, { id: written.id, reason: "because it helped" });
    const after = await s.db.get<{ act_citations: number; verdict_boost: number }>(
      "SELECT act_citations, verdict_boost FROM memory WHERE id = ?", [written.id]
    );
    expect(after).toMatchObject({ act_citations: 1, verdict_boost: 1 });
    await s.db.close();
  });

  it("reinforce on an id that is not there fails rather than reporting success", async () => {
    const s = await store();
    await expect(runReinforce(s, { id: "stm_nope" })).rejects.toThrow(/not found/);
    await s.db.close();
  });

  it("episode records the surprise weight and is recallable", async () => {
    const s = await store();
    const matched = await runEpisode(s, {
      situation: "sit", action: "act", expected: "success", outcome: "success",
    });
    expect(matched.weight).toBe(1.0);
    const surprised = await runEpisode(s, {
      situation: "grimble wafting pergola situation", action: "grimble wafting pergola action",
      expected: "success", outcome: "failure", evidence: "the log",
    });
    expect(surprised.weight).toBe(2.0);
    const lines = await runRecall(s, { cue: "grimble wafting pergola" });
    expect(lines.map((l) => JSON.parse(l).id)).toContain(surprised.id);
    await s.db.close();
  });

  it("episode refuses an outcome or expectation outside its closed set", async () => {
    const s = await store();
    await expect(runEpisode(s, {
      situation: "s", action: "a", expected: "partial", outcome: "success",
    })).rejects.toThrow(/--expected must be one of success\|failure/);
    await expect(runEpisode(s, {
      situation: "s", action: "a", expected: "success", outcome: "maybe",
    })).rejects.toThrow(/--outcome must be one of success\|failure\|partial/);
    await s.db.close();
  });

  it("recall prints exactly the five fields the skill documents, one object per line", async () => {
    const hits = [{
      id: "stm_x", content: "c", weight: 1, score: 0.5, sources: ["s"],
      type: "lesson", tier: "stm", created: new Date(Date.now() - 3 * 86_400_000).toISOString(),
      last_reinforced: new Date().toISOString(),
    }];
    const [line] = recallLines(hits);
    expect(Object.keys(JSON.parse(line))).toEqual(["id", "tier", "type", "age", "content"]);
    expect(JSON.parse(line).age).toBe("3d");
  });

  it("an age reads at the scale it happened on, so a months-old note cannot read like yesterday", () => {
    const now = Date.UTC(2026, 0, 1);
    const ago = (ms: number) => new Date(now - ms).toISOString();
    expect(humanAge(ago(5_000), now)).toBe("5s");
    expect(humanAge(ago(5 * 60_000), now)).toBe("5m");
    expect(humanAge(ago(5 * 3_600_000), now)).toBe("5h");
    expect(humanAge(ago(5 * 86_400_000), now)).toBe("5d");
    expect(humanAge(ago(120 * 86_400_000), now)).toBe("4mo");
    expect(humanAge(ago(800 * 86_400_000), now)).toBe("2y");
    expect(humanAge(undefined, now)).toBe("unknown");
  });

  // WHY: the acceptance asks for THE REASON on stderr when the store cannot be
  // reached, and the bare rejection from `fetch` is the words "fetch failed",
  // which names neither the model nor the URL. Three of the four verbs embed
  // before they can touch the store, so this is the error employees actually hit.
  it("a store it cannot reach names the model and the url, not just 'fetch failed'", async () => {
    const dir = mkdtempSync(join(tmpdir(), "memory-verbs-dead-"));
    const prev = { ...process.env };
    process.env.BACKANT_MEMORY_DB = join(dir, "ns.db");
    process.env.BACKANT_MEMORY_OLLAMA_URL = "http://127.0.0.1:9";
    process.env.BACKANT_MEMORY_EMBEDDING_MODEL = "test-embed-model";
    try {
      const s = await openCliStore(process.cwd());
      // A cue nothing has embedded before: embeddings are cached by text, so a
      // reused one is answered from cache and never reaches the dead port.
      const err = await runRecall(s, { cue: `never-embedded-${Date.now()}` }).catch((e) => e as Error);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toContain("embedding model unreachable");
      expect(err.message).toContain("test-embed-model");
      expect(err.message).toContain("http://127.0.0.1:9");
    } finally {
      process.env = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // WHY: serve and the hooks pass kairosHome from BACKANT_MEMORY_HOME. The verbs
  // used to open the default ~/.claude/kairos instead, so an eval store and a
  // hook never saw a CLI write.
  it("opens BACKANT_MEMORY_HOME, the same home serve and the hooks use", async () => {
    const dir = mkdtempSync(join(tmpdir(), "memory-verbs-home-"));
    const repo = join(dir, "repo");
    const home = join(dir, "home");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/example-owner/example-repo"], { cwd: repo });
    const prevHome = process.env.BACKANT_MEMORY_HOME;
    const prevDb = process.env.BACKANT_MEMORY_DB;
    delete process.env.BACKANT_MEMORY_DB;
    process.env.BACKANT_MEMORY_HOME = home;
    try {
      const s = await openCliStore(repo);
      s.embedder = fakeEmbedder;
      const written = await runWrite(s, {
        tier: "stm", type: "observation", content: "quillwort home-scoped row", source: "s",
      });
      await s.db.close();
      const again = await openCliStore(repo);
      const row = await again.db.get<{ id: string }>("SELECT id FROM memory WHERE id = ?", [written.id]);
      expect(row?.id).toBe(written.id);
      await again.db.close();
      expect(s.repo).toBe("example-owner/example-repo");
      expect(existsSync(join(home, "memory", "ns-example-owner.db"))).toBe(true);
    } finally {
      if (prevHome === undefined) delete process.env.BACKANT_MEMORY_HOME;
      else process.env.BACKANT_MEMORY_HOME = prevHome;
      if (prevDb === undefined) delete process.env.BACKANT_MEMORY_DB;
      else process.env.BACKANT_MEMORY_DB = prevDb;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // WHY: a user who finds private text in the store must be able to remove it for
  // good: from the row, from search, from the history, from the logs and from the
  // bytes of the file. A plain DELETE leaves the text in free pages and FTS segments.
  it("forget deletes one row and leaves no byte of it in the file", async () => {
    const s = await store();
    const base = { tier: "ltm", type: "lesson", source: "s", reason: "r" };
    const gone = await runWrite(s, { ...base, content: "grumblefoot private sentence about a person" });
    const kept = await runWrite(s, { ...base, content: "ordinary lesson that stays" });
    await reviseLtm({ db: s.db, embedder: s.embedder, id: gone.id, new_content: "wigglethorp second version", reason: "r", dream_source_id: null });
    await edgePropose({ db: s.db, input: { from: gone.id, to: kept.id, type: "related_to", reason: "r", dream_source_id: null } });
    await runRecall(s, { cue: "lesson" }); // fills the cache with copies of the content
    expect(await runForget(s, { id: gone.id })).toEqual({ ids: [gone.id], other_rows: {}, deleted: true });

    expect(await s.db.all("SELECT id FROM memory")).toEqual([{ id: kept.id }]);
    expect(await s.db.all("SELECT rowid FROM memory_fts")).toHaveLength(1);
    for (const t of ["ltm_history", "memory_edges", "recall_cache"]) expect(await s.db.all(`SELECT * FROM ${t}`), t).toHaveLength(0);
    expect((await runRecall(s, { cue: "ordinary lesson" })).map((l) => JSON.parse(l).id)).toEqual([kept.id]);
    await s.db.close();
    const bytes = readFileSync(join(tempDir, "ns.db"));
    for (const word of ["grumblefoot", "wigglethorp"]) expect(bytes.includes(word), word).toBe(false);
    await expect(runForget(await store(), { id: "stm_none" })).rejects.toThrow(/no memory with id/);
  });

  it("forget --match lists and counts each place that holds the text, and --yes clears them all, also for a secret", async () => {
    const s = await store();
    const secret = "gh" + "p_" + "a1B2c3".repeat(6);
    const { id } = await runWrite(s, { tier: "stm", type: "lesson", source: "s", content: "old row" });
    const other = await runWrite(s, { tier: "stm", type: "lesson", source: "s", content: "other row" });
    // Rows from a version before the redaction: write them past the adapter.
    const raw = (sql: string) => s.db.raw.execute({ sql, args: [secret] });
    await raw(`UPDATE memory SET content = 'key ' || ? WHERE id = '${id}'`);
    await raw("INSERT INTO recall_trace (caller, cue, k, results, timestamp) VALUES ('x', ?, 1, '[]', '')");
    await raw("INSERT INTO memory_ops_log (cycle_id, op, args, timestamp) VALUES ('c', 'recall', ?, '')");
    await raw("INSERT INTO ltm_history (ltm_id, version, old_content, new_content, reason, timestamp) VALUES ('gone', 1, ?, 'n', 'r', '')");
    const { edge_id } = await edgePropose({ db: s.db, input: { from: other.id, to: "x", type: "supports", reason: "r", dream_source_id: null } });
    await raw(`UPDATE memory_edges SET reason = ? WHERE id = ${edge_id}`);
    // Old rows have the column default repo = ''. A row of another repo is not ours to change.
    await raw("INSERT INTO memory_edges (from_id, to_id, edge_type, status, reason, created) VALUES ('y', 'x', 'supports', 'approved', ?, '')");
    await raw("INSERT INTO dream_bucket (id, hypothesis, sources, score, score_breakdown, generator, strategy_level, created) VALUES ('b', ?, '[]', 1, '{}', 'g', 's', '')");
    await s.db.run("INSERT INTO memory_edges (repo, from_id, to_id, edge_type, status, reason, created) VALUES ('o/repo-b', 'y', 'x', 'supports', 'approved', 'theirs', '')");
    await raw("INSERT INTO dream_rejected (id, hypothesis, sources, score, reason, rejected_at, rejected_by) VALUES ('d', 'h', '[]', 1, ?, '', '')");
    const found = { ids: [id], other_rows: { ltm_history: 1, memory_edges: 2, dream_bucket: 1, dream_rejected: 1, recall_trace: 1, memory_ops_log: 1 } };
    expect(await runForget(s, { match: secret })).toEqual({ ...found, deleted: false });
    expect(await s.db.all("SELECT id FROM memory")).toHaveLength(2);
    expect(await runForget(s, { match: secret, yes: true })).toEqual({ ...found, deleted: true });
    expect(await s.db.all("SELECT id FROM memory")).toEqual([{ id: other.id }]);
    expect((await s.db.all<{ reason: string | null }>("SELECT reason FROM memory_edges ORDER BY id")).map((e) => e.reason)).toEqual([null, null, "theirs"]); // the relations stay
    await expect(runForget(s, {})).rejects.toThrow(/--match/);
    await s.db.close();
    expect(readFileSync(join(tempDir, "ns.db")).includes(secret)).toBe(false);
  });

  it("forget --match changes no row of another repo in the same file", async () => {
    const s = await store();
    await runWrite({ ...s, repo: "o/repo-b" }, { tier: "stm", type: "lesson", source: "s", content: "grumblefoot of the other repo" });
    expect(await runForget(s, { match: "grumblefoot", yes: true })).toMatchObject({ ids: [] });
    expect(await s.db.all("SELECT id FROM memory")).toHaveLength(1);
    await s.db.close();
  });

  // WHY: the decay sweep deletes a row but not its copies in the cache and in the
  // FTS segments. "Nothing found, success" would be false while they are there.
  it("forget clears the copies in the cache and the search index when the row is gone already", async () => {
    const s = await store();
    const { id } = await runWrite(s, { tier: "stm", type: "lesson", source: "s", content: "lesson zqxgrumble private" });
    await runRecall(s, { cue: "lesson" });
    await s.db.batch([
      { sql: "DELETE FROM memory_fts WHERE rowid = (SELECT rowid FROM memory WHERE id = ?)", args: [id] },
      { sql: "DELETE FROM memory WHERE id = ?", args: [id] },
    ]);
    const inIndex = () => s.db.all("SELECT id FROM memory_fts_data WHERE instr(block, CAST('zqxgrumbl' AS BLOB))");
    expect(await inIndex()).not.toHaveLength(0);
    expect(await runForget(s, { match: "zqxgrumble" })).toEqual({ ids: [], other_rows: { recall_cache: 1 }, deleted: false });
    expect(await s.db.all("SELECT cue_hash FROM recall_cache")).toHaveLength(1); // a dry run changes nothing
    await runForget(s, { match: "zqxgrumble", yes: true });
    expect(await s.db.all("SELECT cue_hash FROM recall_cache")).toHaveLength(0);
    expect(await inIndex()).toHaveLength(0);
    await s.db.close();
  });

  // WHY: secure_delete belongs to one connection, and the adapter opens a new one
  // after SQLITE_BUSY. Set outside the batch it is lost there and the text stays.
  it("forget still wipes the bytes when a lock forces a new connection, and deletes nothing when secure_delete is off", async () => {
    const s = await store();
    await s.db.close();
    s.db = await openMemoryDb({ localPath: join(tempDir, "ns.db"), repo: s.repo, busyTimeoutMs: 10 });
    const { id } = await runWrite(s, { tier: "stm", type: "lesson", source: "s", content: "grumblefoot private sentence" });
    const noPragma = { ...s.db, batch: (st: Parameters<typeof s.db.batch>[0]) => s.db.batch(st.map((x) => (x.sql.startsWith("PRAGMA") ? { sql: "PRAGMA secure_delete=OFF" } : x))) };
    await expect(runForget({ ...s, db: noPragma }, { id })).rejects.toThrow(/nothing was deleted/);
    expect(await s.db.all("SELECT id FROM memory")).toHaveLength(1);

    const locker = createClient({ url: `file:${join(tempDir, "ns.db")}` });
    const lock = await locker.transaction("write");
    let attempts = 0;
    const counted = { ...s.db, batch: (st: Parameters<typeof s.db.batch>[0]) => { attempts++; return s.db.batch(st); } };
    const reconnect = vi.spyOn(s.db.raw, "reconnect");
    const done = runForget({ ...s, db: counted }, { id });
    await new Promise((r) => setTimeout(r, 60));
    await lock.rollback();
    locker.close();
    expect((await done).deleted).toBe(true);
    expect(attempts).toBe(1);
    expect(reconnect).toHaveBeenCalled(); // the retry did run on a new connection
    await s.db.close();
    expect(readFileSync(join(tempDir, "ns.db")).includes("grumblefoot")).toBe(false);
  });

  // WHY: a blocked checkpoint does not throw. A report of success would leave the
  // text in the WAL file without a word.
  it("forget fails loudly when a reader blocks the WAL cleanup, and a second run finishes it", async () => {
    const s = await store();
    await s.db.close();
    s.db = await openMemoryDb({ localPath: join(tempDir, "ns.db"), repo: s.repo, busyTimeoutMs: 10 });
    const { id } = await runWrite(s, { tier: "stm", type: "lesson", source: "s", content: "grumblefoot private sentence" });
    const reader = createClient({ url: `file:${join(tempDir, "ns.db")}` });
    const read = await reader.transaction("read");
    await read.execute("SELECT count(*) FROM memory");
    await expect(runForget(s, { id })).rejects.toThrow(/deleted: stm_.*-wal file\. Run the same command again/);
    await read.rollback();
    reader.close();
    await expect(runForget(s, { id })).rejects.toThrow(/no memory with id/); // the row went the first time
    for (const f of ["ns.db", "ns.db-wal"]) expect(readFileSync(join(tempDir, f)).includes("grumblefoot"), f).toBe(false);
    await s.db.close();
  });

  // WHY: the hooks save the words of the user with no question, so the user must be able to see each of them.
  it("said lists what the user said in this repo only, newest first, and a row that forget deleted is gone", async () => {
    const s = await store();
    const say = (text: string, day: number) => saveStatement(s.db, s.embedder, text, () => new Date(Date.UTC(2026, 11, day)));
    await say("We deploy on Thursdays only.", 1);
    const { id } = await say("The staging key is in the vault of the team.", 3);
    await runWrite(s, { tier: "stm", type: "observation", source: "x", content: "the agent wrote this one" });
    const other = await say("This was said in another repo.", 2);
    await s.db.run("UPDATE memory SET repo = 'o/repo-b' WHERE id = ?", [other.id]);
    const said = async (k = 20) => (await runSaid(s, k)).map((l) => JSON.parse(l).content);
    expect(await said()).toEqual(["The staging key is in the vault of the team.", "We deploy on Thursdays only."]);
    expect(await said(1)).toEqual(["The staging key is in the vault of the team."]);
    await runForget(s, { id });
    expect(await said()).toEqual(["We deploy on Thursdays only."]);
    await s.db.close();
  });

  it("usage names every verb the CLI registers, so the surface is discoverable from the report", () => {
    const report = renderUsageReport({
      totalSessions: 0, minTurns: 10, byEntrypoint: [], totalMemoryCalls: 0,
      totalAssistantTurns: 0, callsPer1kTurns: 0, memoryCallsByName: {}, topProjects: [],
      recall: { prompts: 0, chars: 0, hits: 0, citedNew: 0, citedOpened: 0 },
    } as unknown as Parameters<typeof renderUsageReport>[0]);
    for (const verb of CLI_MEMORY_VERBS) {
      expect(report).toContain(`backant-memory ${verb}`);
    }
  });
});
