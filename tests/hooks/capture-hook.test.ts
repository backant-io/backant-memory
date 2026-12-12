import { describe, it, expect, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemoryDb } from "../../src/memory/libsql-db.js";

const DIST_HOOK = join(process.cwd(), "dist/hooks/capture.js");
const DIST_WORKER = join(process.cwd(), "dist/hooks/capture-worker.js");

let home: string;
let server: Server | undefined;

afterEach(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = undefined;
  if (home) rmSync(home, { recursive: true, force: true });
});

function runHook(input: unknown, env: NodeJS.ProcessEnv): Promise<{ code: number | null; ms: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const p = spawn(process.execPath, [DIST_HOOK], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    const timer = setTimeout(() => { p.kill("SIGKILL"); reject(new Error("hook timed out")); }, 10_000);
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, ms: performance.now() - t0, stderr });
    });
    p.stdin.end(JSON.stringify(input));
  });
}

describe("capture hook bundle", () => {
  it("the Read hook bundle does not load the database driver", () => {
    const src = readFileSync(DIST_HOOK, "utf8");
    expect(src).not.toContain("@libsql/client");
    expect(src).not.toContain("vector32");
    expect(readFileSync(DIST_WORKER, "utf8")).toContain("@libsql/client");
  });

  it("PostToolUse records the path and Stop still stores the same row", async () => {
    home = mkdtempSync(join(tmpdir(), "cap-hook-"));
    const cwd = mkdtempSync(join(tmpdir(), "cap-cwd-"));
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ embeddings: [[0.1, 0.2, 0.3, 0.4]] }));
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const env = {
      ...process.env,
      BACKANT_MEMORY_HOME: home,
      BACKANT_MEMORY_PORT: "9",
      BACKANT_MEMORY_OLLAMA_URL: `http://127.0.0.1:${port}`,
    };
    const session = "s1";
    const file = join(cwd, "src/mail.ts");
    const read = await runHook({
      hook_event_name: "PostToolUse",
      session_id: session,
      cwd,
      tool_name: "Read",
      tool_input: { file_path: file },
    }, env);
    expect(read.code).toBe(0);
    const reads = join(home, "memory", ".prompt-recall", `${session}.reads`);
    expect(readFileSync(reads, "utf8").trim()).toBe("src/mail.ts");

    const answer = "The send retries in `src/mail.ts:120-131` only on a network error. " + "x".repeat(180);
    const stop = await runHook({
      hook_event_name: "Stop",
      session_id: session,
      cwd,
      last_assistant_message: answer,
    }, env);
    expect(stop.code).toBe(0);

    const dbPath = join(home, "memory", "ns-__local__.db");
    let content = "";
    let sources = "";
    for (let i = 0; i < 50 && !content; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        const db = await openMemoryDb({ localPath: dbPath, repo: "__local__" });
        const row = await db.get<{ content: string; sources: string }>("SELECT content, sources FROM memory LIMIT 1");
        await db.close();
        if (row) { content = row.content; sources = row.sources; }
      } catch { /* worker still opening the store */ }
    }
    expect(content).toMatch(/^A: The send retries/);
    expect(JSON.parse(sources)).toEqual(["src/mail.ts", "capture:stop"]);
    rmSync(cwd, { recursive: true, force: true });
  });
});
