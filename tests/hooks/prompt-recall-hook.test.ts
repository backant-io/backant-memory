import { describe, it, expect, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemoryDb } from "../../src/memory/libsql-db.js";
import { writeStm } from "../../src/tools/memory/write-stm.js";
import type { Embedder } from "../../src/ollama/embeddings.js";

const HOOK = join(process.cwd(), "dist/hooks/prompt-recall.js");
const COLD = join(process.cwd(), "dist/hooks/prompt-recall-cold.js");

let home: string | undefined;
let server: Server | undefined;

afterEach(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = undefined;
  if (home) rmSync(home, { recursive: true, force: true });
  home = undefined;
});

function runHook(env: NodeJS.ProcessEnv, prompt: string): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [HOOK], { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    const timer = setTimeout(() => { p.kill("SIGKILL"); reject(new Error("hook timed out")); }, 15_000);
    p.stdout.on("data", (d) => (out += d));
    p.on("close", (code) => { clearTimeout(timer); resolve({ code, out }); });
    p.stdin.end(JSON.stringify({
      hook_event_name: "UserPromptSubmit",
      session_id: "s-recall",
      cwd: home,
      prompt,
    }));
  });
}

describe("prompt-recall hook bundle", () => {
  it("does not load the database driver until the cold bundle", () => {
    const src = readFileSync(HOOK, "utf8");
    expect(src).not.toContain("@libsql/client");
    expect(src).toContain("prompt-recall-cold.js");
    expect(readFileSync(COLD, "utf8")).toContain("@libsql/client");
  });

  it("warm path injects the daemon hits and does not need the cold bundle's store", async () => {
    home = mkdtempSync(join(tmpdir(), "pr-warm-"));
    mkdirSync(join(home, "memory"), { recursive: true });
    writeFileSync(join(home, "memory", ".backant-memory-token"), "tok\n");
    server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        repo: "o/r",
        hits: [{
          id: "stm_warm", content: "warm-sentinel-fact", weight: 1, score: 0.9,
          sources: ["src/a.ts"], type: "observation", tier: "stm",
          created: "2026-12-12T00:00:00Z", last_reinforced: "2026-12-12T00:00:00Z",
        }],
      }));
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const r = await runHook({
      ...process.env,
      BACKANT_MEMORY_HOME: home,
      BACKANT_MEMORY_PORT: String(port),
    }, "Where is the warm sentinel fact recorded?");
    expect(r.code).toBe(0);
    expect(r.out).toContain("warm-sentinel-fact");
    expect(r.out).toContain("src/a.ts");
  });

  it("cold path still returns a stored row when the daemon is down", async () => {
    home = mkdtempSync(join(tmpdir(), "pr-cold-"));
    const dbPath = join(home, "memory", "ns-__local__.db");
    const db = await openMemoryDb({ localPath: dbPath, repo: "__local__" });
    const embedder = { embed: async () => new Float32Array([0.1, 0.2, 0.3, 0.4]) } as unknown as Embedder;
    await writeStm({
      db, embedder,
      input: { type: "observation", content: "the postal lane sends cold email first from src/mail.ts", sources: ["src/mail.ts", "capture:stop"] },
    });
    await db.close();
    server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ embeddings: [[0.1, 0.2, 0.3, 0.4]] }));
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const r = await runHook({
      ...process.env,
      BACKANT_MEMORY_HOME: home,
      BACKANT_MEMORY_PORT: "9",
      BACKANT_MEMORY_OLLAMA_URL: `http://127.0.0.1:${port}`,
    }, "How does the postal lane send cold email?");
    expect(r.code).toBe(0);
    expect(r.out).toContain("postal lane sends cold email");
    expect(r.out).toContain("src/mail.ts");
  });
});
