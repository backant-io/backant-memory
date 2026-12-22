import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildMemoryContext } from "../../src/memory/context.js";
import { openMemoryDb } from "../../src/memory/libsql-db.js";
import { deriveIdentity } from "../../src/memory/repo-identity.js";
import { recall } from "../../src/tools/memory/recall.js";
import { writeStm } from "../../src/tools/memory/write-stm.js";
import { taskStateRead } from "../../src/tools/memory/task-state-read.js";
import { taskStateWrite } from "../../src/tools/memory/task-state-write.js";
import { runAdopt, runForgetAll } from "../../src/memory-verbs.js";
import type { Embedder } from "../../src/ollama/embeddings.js";

const embedder = { embed: async () => new Float32Array([0.1, 0.2, 0.3, 0.4]) } as unknown as Embedder;
vi.setConfig({ testTimeout: 20_000 }); // many git calls and store opens
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "local-rows-"));
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

function repo(name: string, origin?: string): string {
  const dir = join(root, name);
  mkdirSync(join(dir, "src"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  if (origin) execFileSync("git", ["remote", "add", "origin", origin], { cwd: dir });
  return dir;
}
const open = (cwd: string) => buildMemoryContext({ workspaceCwd: cwd, kairosHome: root, forceLocal: true });
const observe = (db: Awaited<ReturnType<typeof open>>["db"], content: string, sources: string[]) =>
  writeStm({ db, embedder, input: { type: "observation", content, sources } });
async function seen(cwd: string): Promise<string[]> {
  const { db } = await open(cwd);
  const hits = await recall({ db, embedder, input: { cue: "billing key" } });
  await db.close();
  return hits.map((h) => h.content).sort();
}
/** Rows as 0.4.1 wrote them: one key for all repos. */
async function oldStore(write: (db: Awaited<ReturnType<typeof openMemoryDb>>) => Promise<unknown>): Promise<void> {
  const db = await openMemoryDb({ localPath: join(root, "memory", "ns-__local__.db"), repo: "__local__" });
  await write(db);
  await db.close();
}
const count = async () => {
  const db = await openMemoryDb({ localPath: join(root, "memory", "ns-__local__.db") });
  const n = Number((await db.get<{ n: number }>("SELECT count(*) AS n FROM memory"))!.n);
  await db.close();
  return n;
};

describe("repos without a github.com origin", () => {
  it("do not see the rows of each other", async () => {
    // WHY: all of them had the key __local__, and the prompt hook showed the
    // private notes of repo A in repo B.
    const dirs = [repo("a", "https://gitlab.com/team/a.git"), repo("b", "https://gitlab.com/team/b.git"), repo("c"), repo("d")];
    mkdirSync(join(root, "folder"));
    dirs.push(join(root, "folder"));
    for (const dir of dirs) {
      const { db } = await open(dir);
      await observe(db, `billing key of ${dir}`, []);
      await db.close();
    }
    for (const dir of dirs) expect(await seen(dir)).toEqual([`billing key of ${dir}`]);
  });

  it("old rows go to the repo that their source names, the others stay in the file", async () => {
    // WHY: the update must not hide what a repo learned, must not guess, and must not delete.
    const [a, b] = [repo("a", "https://gitlab.com/team/a.git"), repo("b")];
    await oldStore(async (db) => {
      await observe(db, "billing key A", [`${a}/src/pay.ts:12`]);
      await observe(db, "billing key B", [join(b, "README.md")]);
      await observe(db, "billing key of a repo that is not known", ["src/pay.ts"]);
      await observe(db, "billing key in both", [join(a, "x.ts"), join(b, "x.ts")]);
    });
    expect(await seen(a)).toEqual(["billing key A"]);
    expect(await seen(b)).toEqual(["billing key B"]);
    expect(await count()).toBe(4);
  });

  it("adopt lists the rows with no known repo and gives them to this repo", async () => {
    const a = repo("a");
    await oldStore(async (db) => {
      await observe(db, "billing key one", ["src/pay.ts"]);
      await observe(db, "billing key two", ["src/pay.ts"]);
      await taskStateWrite({ db, embedder, input: { epic_id: "e1", title: "ship", status: "active", plan: [], touched: [] } as never });
    });
    const { db, repo: key } = await open(a);
    const store = { db, repo: key, embedder };
    const dir = join(root, "memory");
    const { rows, adopted } = await runAdopt(store, {}, dir);
    expect([rows.length, adopted]).toEqual([3, null]);
    expect(await seen(a)).toEqual([]);
    await runAdopt(store, { ids: [rows.find((r) => r.content.includes("one"))!.id] }, dir);
    expect(await seen(a)).toEqual(["billing key one"]);
    await expect(runAdopt(store, { ids: ["stm_none"] }, dir)).rejects.toThrow(/stm_none/);
    expect((await runAdopt(store, { all: true }, dir)).adopted).toBe(2);
    // The plan is found by its epic: its id holds the repo key.
    expect((await taskStateRead({ db, input: { epic_id: "e1" } })).state?.title).toBe("ship");
    await db.close();
    expect(await count()).toBe(3);
  });

  it("adopt copies the rows when the repo has a github.com origin, and keeps the originals", async () => {
    // WHY: 0.4.1 did not read a remote with a token, so rows of a GitHub repo are in this file too.
    const gh = repo("gh", "https://user:tok@github.com/o/gh.git");
    await oldStore((db) => observe(db, "billing key gh", ["src/pay.ts"]));
    const { db, repo: key } = await open(gh);
    for (let i = 0; i < 2; i++) await runAdopt({ db, repo: key, embedder }, { all: true }, join(root, "memory"));
    await db.close();
    expect(await seen(gh)).toEqual(["billing key gh"]);
    expect(await count()).toBe(1);
  });

  it("forget reaches the old rows too: a secret must not stay in the file of 0.4.1", async () => {
    // WHY: an adopted row has its original there, and a row with no known repo shows in no recall.
    const gh = repo("gh", "https://user:tok@github.com/o/gh.git"), local = repo("a");
    const dir = join(root, "memory");
    await oldStore(async (db) => { await observe(db, "billing key gh", ["src/pay.ts"]); await observe(db, "billing key other", ["src/pay.ts"]); });
    const one = await open(gh);
    const store = { db: one.db, repo: one.repo, embedder };
    const { rows } = await runAdopt(store, { all: true }, dir);
    expect(await runForgetAll(store, { id: rows[0]!.id }, dir)).toMatchObject({ ids: [rows[0]!.id], old_store: { ids: [rows[0]!.id] } });
    expect(await count()).toBe(1);
    // Without --yes: only a list, in both files.
    expect(await runForgetAll(store, { match: "billing key" }, dir)).toMatchObject({ deleted: false, ids: [rows[1]!.id], old_store: { ids: [rows[1]!.id] } });
    expect(await count()).toBe(1);
    await one.db.close();
    // From a repo that uses the same file.
    const two = await open(local);
    expect(await runForgetAll({ db: two.db, repo: two.repo, embedder }, { match: "billing key", yes: true }, dir)).toMatchObject({ deleted: true, ids: [rows[1]!.id] });
    await two.db.close();
    expect(await count()).toBe(0);
  });

  it("forget cleans both files when only one has the row, and names a plan that has a different id in the other file", async () => {
    // WHY: "deleted" is false while a copy of the text is in a cache of the other file or in the original of an adopted plan.
    const dir = join(root, "memory");
    await oldStore(async (db) => {
      await observe(db, "billing key old", ["src/pay.ts"]);
      await taskStateWrite({ db, embedder, input: { epic_id: "e1", title: "ship", status: "active", plan: [], touched: [] } as never });
    });
    const { db, repo: key } = await open(repo("gh", "https://user:tok@github.com/o/gh.git"));
    const store = { db, repo: key, embedder };
    const { rows } = await runAdopt(store, {}, dir);
    const id = rows.find((r) => r.content.includes("billing"))!.id;
    await db.run("INSERT INTO recall_cache (cue_hash, result, memory_seq_at_recall, created) VALUES ('x', 'billing key old', 0, '2026-01-01')");
    expect(await runForgetAll(store, { id }, dir)).toMatchObject({ ids: [], old_store: { ids: [id] } });
    expect(await db.all("SELECT * FROM recall_cache")).toEqual([]);

    await runAdopt(store, { all: true }, dir);
    const plan = (await db.get<{ id: string }>("SELECT id FROM memory WHERE type = 'task_state'"))!.id;
    await expect(runForgetAll(store, { id: plan }, dir)).rejects.toThrow(/ts___local___e1/);
    expect(await count()).toBe(1);
    await runForgetAll(store, { id: "ts___local___e1" }, dir);
    expect(await count()).toBe(0);
    await expect(runForgetAll(store, { id: plan }, dir)).rejects.toThrow(/no memory with id/);
    await db.close();
  });
});

describe("deriveIdentity without a github.com origin", () => {
  it("is the same for each clone URL of one repo, and holds no user name or token", () => {
    for (const url of ["https://gitlab.com/g/sub/r.git", "https://me:s3cret@GitLab.com/g/sub/r/", "ssh://git@gitlab.com:2222/g/sub/r.git", "git@gitlab.com:g/sub/r.git", "https://gitlab.com/g/sub/r?token=s3cret"]) {
      expect(deriveIdentity(url, root).repoKey, url).toBe("gitlab.com/g/sub/r");
    }
  });

  it("is the same in each worktree and subfolder, and differs for a repo with the same name", () => {
    const a = repo("x/proj");
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=/dev/null", "commit", "-q", "--allow-empty", "-m", "x"], { cwd: a });
    execFileSync("git", ["worktree", "add", "-q", join(root, "wt")], { cwd: a, stdio: "ignore" });
    const key = deriveIdentity(null, a).repoKey;
    expect(key).toMatch(/^__local__\/proj-[0-9a-f]{8}$/);
    expect(deriveIdentity(null, join(a, "src")).repoKey).toBe(key);
    expect(deriveIdentity(null, join(root, "wt")).repoKey).toBe(key);
    expect(deriveIdentity(null, repo("y/proj")).repoKey).not.toBe(key);
    // A remote that is a path names no repo of its own.
    expect(deriveIdentity("../proj", a).repoKey).toBe(key);
    expect(deriveIdentity("file:///srv/proj.git", a).repoKey).toBe(key);
  });
});
