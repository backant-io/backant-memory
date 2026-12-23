import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { backfill } from "../src/backfill.js";

let root = "";
let server: Server | undefined;
afterEach(() => { vi.unstubAllEnvs(); server?.close(); rmSync(root, { recursive: true, force: true }); });

const NOW = Date.parse("2026-12-22T12:00:00Z");
const RULE = "We deploy on Thursdays only, because nobody watches the systems on Friday.";

async function setup() {
  root = realpathSync(mkdtempSync(join(tmpdir(), "backfill-")));
  const repo = (name: string) => {
    const dir = join(root, name);
    mkdirSync(dir);
    execFileSync("git", ["-C", dir, "init", "-q"]);
    execFileSync("git", ["-C", dir, "remote", "add", "origin", `https://github.com/acme/${name}.git`]);
    return dir;
  };
  const [shop, site] = [repo("shop"), repo("site")];
  let n = 0;
  const user = (content: unknown, o: object = {}) => ({ type: "user", uuid: `u${n++}`, cwd: shop, timestamp: "2026-12-20T09:00:00.000Z", entrypoint: "cli", message: { content }, ...o });
  const first = user(RULE);
  const lines = [
    first,
    first, // a resumed session copies the line
    user([{ type: "text", text: `${RULE} ` }], { timestamp: "2026-12-21T09:00:00.000Z" }), // said again
    user("The agent went to another repo here, and we still talk about the shop.", { cwd: site }),
    user("Implement the plan: we must always use the new client.", { origin: { kind: "auto-continuation" } }),
    user("fix the test"),
    user("Where do we keep the list of hosts?"),
    user("<task-notification>We always need this output.</task-notification>"),
    user("You must always read this summary first.", { isCompactSummary: true }),
    user("We must never ask a subagent for this.", { isSidechain: true }),
    user("We told this one a long time ago, so it is not in the window.", { timestamp: "2026-10-01T09:00:00.000Z" }),
    user("You must always answer with JSON.", { entrypoint: "sdk-ts" }),
    { ...user([{ type: "tool_result", content: "x" }]), toolUseResult: { answers: { "Which region?": "Frankfurt" } } },
    { type: "attachment", uuid: "q1", cwd: shop, timestamp: "2026-12-20T10:00:00.000Z", attachment: { type: "queued_command", prompt: "we never merge without the green check" } },
  ];
  mkdirSync(join(root, "projects/p"), { recursive: true });
  writeFileSync(join(root, "projects/p/s.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\nnot json {\"type\":\"user\"\n");
  writeFileSync(join(root, "projects/p/site.jsonl"), JSON.stringify(user("The site must never load a font from another host.", { cwd: site })) + "\n");
  writeFileSync(join(root, "projects/p/gone.jsonl"), JSON.stringify(user("We always work in a folder that is not there now.", { cwd: join(root, "gone") })) + "\n");
  // What can lie in this folder too: a link to a file that is gone, a folder with such a name, a file next to the folders.
  symlinkSync(join(root, "nothing"), join(root, "projects/p/link.jsonl"));
  mkdirSync(join(root, "projects/p/folder.jsonl"));
  writeFileSync(join(root, "projects/notes.txt"), "x");
  server = createServer((q, res) => { q.resume(); res.end(JSON.stringify({ embeddings: [Array.from({ length: 1024 }, () => 0.03)] })); });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  vi.stubEnv("BACKANT_MEMORY_HOME", join(root, "home"));
  vi.stubEnv("BACKANT_MEMORY_OLLAMA_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  mkdirSync(join(root, "home/memory"), { recursive: true });
  return { days: 30, projects: join(root, "projects"), now: NOW };
}
const rows = async () => {
  const c = createClient({ url: `file:${join(root, "home/memory/ns-acme.db")}` });
  try { return (await c.execute("SELECT repo, content, created FROM memory WHERE type = 'user_said' ORDER BY repo, content")).rows.map((r) => [r.repo, r.content, r.created]); } finally { c.close(); }
};

describe("backfill", () => {
  it("saves what the user told in old sessions, each in the store of its repo, with the time of the message", async () => {
    const opts = await setup();
    const counted = await backfill({ ...opts, write: false });
    expect(counted).toMatchObject({ sessions: 3, gone: 1, repos: { "acme/shop": { found: 5, saved: 0 }, "acme/site": { found: 1, saved: 0 } } });
    expect(counted.errors).toEqual([expect.stringContaining("link.jsonl")]);
    expect(await rows()).toEqual([]);

    expect((await backfill({ ...opts, write: true })).repos).toEqual({ "acme/shop": { found: 5, saved: 4 }, "acme/site": { found: 1, saved: 1 } });
    const saved = [
      ["acme/shop", "Question of the agent: Which region? Answer: Frankfurt", "2026-12-20T09:00:00.000Z"],
      ["acme/shop", "The agent went to another repo here, and we still talk about the shop.", "2026-12-20T09:00:00.000Z"],
      ["acme/shop", RULE, "2026-12-21T09:00:00.000Z"],
      ["acme/shop", "we never merge without the green check", "2026-12-20T10:00:00.000Z"],
      ["acme/site", "The site must never load a font from another host.", "2026-12-20T09:00:00.000Z"],
    ];
    expect(await rows()).toEqual(saved);
    // A second run adds nothing and does not set a time back.
    expect((await backfill({ ...opts, write: true })).repos["acme/shop"]).toEqual({ found: 5, saved: 0 });
    expect(await rows()).toEqual(saved);
  }, 20_000);

  it("one store that does not open costs only its own messages, and the switch of the hook is valid here too", async () => {
    const opts = await setup();
    const other = join(root, "damaged");
    mkdirSync(other);
    execFileSync("git", ["-C", other, "init", "-q"]);
    execFileSync("git", ["-C", other, "remote", "add", "origin", "https://github.com/broken/x.git"]);
    writeFileSync(join(root, "home/memory/ns-broken.db"), "this is not a database, but it has the name of one. ".repeat(100));
    writeFileSync(join(root, "projects/p/other.jsonl"), JSON.stringify({ type: "user", uuid: "o1", cwd: other, timestamp: "2026-12-19T09:00:00.000Z", message: { content: "We never touch the damaged store." } }) + "\n");
    const r = await backfill({ ...opts, write: true });
    expect(r.repos).toMatchObject({ "acme/shop": { saved: 4 }, "acme/site": { saved: 1 } });
    expect(r.errors.join()).toContain("damaged");
    vi.stubEnv("BACKANT_MEMORY_SAID", "Off");
    await expect(backfill({ ...opts, write: true })).rejects.toThrow(/BACKANT_MEMORY_SAID is off/);
  }, 20_000);

  it("saves nothing when the model does not answer: rows with no vector are hard to find", async () => {
    const opts = await setup();
    server!.close();
    vi.stubEnv("BACKANT_MEMORY_OLLAMA_URL", "http://127.0.0.1:9");
    await expect(backfill({ ...opts, write: true })).rejects.toThrow(/nothing was saved: the embedding model does not answer at http[^]*Start Ollama/);
  }, 20_000);
});
