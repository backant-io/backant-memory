import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
    user("The site must never load a font from another host.", { cwd: site }),
    user("fix the test"),
    user("Where do we keep the list of hosts?"),
    user("<task-notification>We always need this output.</task-notification>"),
    user("You must always read this summary first.", { isCompactSummary: true }),
    user("We must never ask a subagent for this.", { isSidechain: true }),
    user("We told this one a long time ago, so it is not in the window.", { timestamp: "2026-10-01T09:00:00.000Z" }),
    user("We always work in a folder that is not there now.", { cwd: join(root, "gone") }),
    user(`You must always answer with JSON. ${"Read the next file and write a report. ".repeat(40)}`, { entrypoint: "sdk-ts" }),
    { ...user([{ type: "tool_result", content: "x" }]), toolUseResult: { answers: { "Which region?": "Frankfurt" } } },
    { type: "attachment", uuid: "q1", cwd: shop, timestamp: "2026-12-20T10:00:00.000Z", attachment: { type: "queued_command", prompt: "we never merge without the green check" } },
  ];
  mkdirSync(join(root, "projects/p"), { recursive: true });
  writeFileSync(join(root, "projects/p/s.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\nnot json {\"type\":\"user\"\n");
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
    expect(await backfill({ ...opts, write: false })).toMatchObject({ gone: 1, repos: { "acme/shop": { found: 4, saved: 0 }, "acme/site": { found: 1, saved: 0 } } });
    expect(await rows()).toEqual([]);

    expect((await backfill({ ...opts, write: true })).repos).toEqual({ "acme/shop": { found: 4, saved: 3 }, "acme/site": { found: 1, saved: 1 } });
    const saved = [
      ["acme/shop", "Question of the agent: Which region? Answer: Frankfurt", "2026-12-20T09:00:00.000Z"],
      ["acme/shop", RULE, "2026-12-21T09:00:00.000Z"],
      ["acme/shop", "we never merge without the green check", "2026-12-20T10:00:00.000Z"],
      ["acme/site", "The site must never load a font from another host.", "2026-12-20T09:00:00.000Z"],
    ];
    expect(await rows()).toEqual(saved);
    // A second run adds nothing and does not set a time back.
    expect((await backfill({ ...opts, write: true })).repos["acme/shop"]).toEqual({ found: 4, saved: 0 });
    expect(await rows()).toEqual(saved);
  }, 20_000);

  it("saves nothing when the model does not answer: rows with no vector are hard to find", async () => {
    const opts = await setup();
    server!.close();
    vi.stubEnv("BACKANT_MEMORY_OLLAMA_URL", "http://127.0.0.1:9");
    await expect(backfill({ ...opts, write: true })).rejects.toThrow();
  }, 20_000);
});
