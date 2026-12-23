import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { FAIL_FAST, openMemoryDb } from "../../src/memory/libsql-db.js";
import { recall } from "../../src/tools/memory/recall.js";
import { writeStm } from "../../src/tools/memory/write-stm.js";
import { takeTask, workerInput } from "../../src/hooks/capture.js";
import { stashPrompt } from "../../src/hooks/prompt-recall.js";
import { deriveIdentity } from "../../src/memory/repo-identity.js";
import type { Embedder } from "../../src/ollama/embeddings.js";

// WHY: the user waits for these processes on each prompt, file read and session
// start. A part that is down, slow, locked or damaged can cost its memory, but it
// must not hold or break the session: exit 0, valid output or nothing, in time.
// These tests run the built hooks (dist/), as Claude Code does.

const DOWN = 9; // no listener
const VEC = Array.from({ length: 1024 }, (_, i) => (i % 7) / 7);

let root: string;
let home: string;
let servers: Server[] = [];
const sockets = new Set<Socket>();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hook-fail-")); // not a git repo: every case also covers "no origin"
  home = join(root, "mem");
  mkdirSync(join(home, "memory"), { recursive: true });
  writeFileSync(join(home, "memory", ".backant-memory-token"), "tok\n");
});
afterEach(async () => {
  for (const s of sockets) s.destroy();
  sockets.clear();
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  servers = [];
  chmodSync(home, 0o755);
  chmodSync(join(home, "memory"), 0o755);
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function listen(s: Server): Promise<number> {
  servers.push(s);
  s.on("connection", (c) => { sockets.add(c); c.on("error", () => {}); });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as AddressInfo).port;
}
const silent = () => listen(createServer(() => {}));
const http = (body: unknown) => listen(createHttpServer((_q, res) => res.end(JSON.stringify(body))) as unknown as Server);
const ollama = () => http({ embeddings: [VEC] });

interface Ports { daemon?: number; ollama?: number }
interface Result { code: number | null; out: string; ms: number }

/** `input` null: stdin stays open. */
function run(hook: string, input: string | null, ports: Ports = {}, env: Record<string, string> = {}): Promise<Result> {
  return new Promise((resolve) => {
    const vars = {
      PATH: process.env.PATH, HOME: root, BACKANT_MEMORY_HOME: home, CLAUDE_PROJECT_DIR: root,
      BACKANT_MEMORY_PORT: String(ports.daemon ?? DOWN),
      BACKANT_MEMORY_OLLAMA_URL: `http://127.0.0.1:${ports.ollama ?? DOWN}`,
      ...env,
    };
    const t0 = performance.now();
    const p = spawn(process.execPath, [join(process.cwd(), "dist/hooks", `${hook}.js`)], { cwd: root, env: vars, stdio: ["pipe", "pipe", "ignore"] });
    const kill = setTimeout(() => p.kill("SIGKILL"), 12_000);
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stdin.on("error", () => {});
    p.on("close", (code) => { clearTimeout(kill); resolve({ code, out, ms: performance.now() - t0 }); });
    if (input !== null) p.stdin.end(input);
  });
}

const PROMPT = "How does the postal lane send cold email?";
const FACT = "the postal lane sends cold email from src/mail.ts";
const promptInput = (prompt: string, session = "s1") => JSON.stringify({ session_id: session, cwd: root, prompt });
const ANSWER = "The postal lane sends cold email from `src/mail.ts:12`. " + "x".repeat(250);
const HOOKS: [hook: string, input: () => string, limitMs: number][] = [
  ["prompt-recall", () => promptInput(PROMPT), 2500],
  ["session-start-recall", () => "{}", 5000],
  ["capture", () => JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s1", cwd: root, tool_name: "Read", tool_input: { file_path: join(root, "a.ts") } }), 2000],
  ["capture", () => JSON.stringify({ hook_event_name: "Stop", session_id: "s1", cwd: root, last_assistant_message: ANSWER }), 2000],
  ["session-summary", () => JSON.stringify({ hook_event_name: "SessionEnd", session_id: "s1", cwd: root, transcript_path: join(root, "none.jsonl") }), 1400],
];

/** Time to start and stop node with no work, now: a loaded machine must not fail the limits. */
async function startCost(): Promise<number> {
  const t0 = performance.now();
  await new Promise((r) => spawn(process.execPath, ["-e", "0"]).on("close", r));
  return performance.now() - t0;
}

function expectHarmless(hook: string, r: Result, limitMs: number, startMs: number): void {
  expect(r.code, hook).toBe(0);
  expect(r.ms, hook).toBeLessThan(limitMs + 1000 + 3 * startMs);
  if (hook === "prompt-recall" && r.out) expect(() => JSON.parse(r.out)).not.toThrow();
}
async function allHarmless(ports: Ports): Promise<void> {
  const [startMs, ...rs] = await Promise.all([startCost(), ...HOOKS.map(([h, input]) => run(h, input(), ports))]);
  rs.forEach((r, i) => expectHarmless(HOOKS[i]![0], r, HOOKS[i]![2], startMs));
}

const localKey = () => deriveIdentity(null, root).repoKey;
const dbPath = () => join(home, "memory", "ns-__local__.db");
async function seed(): Promise<void> {
  const db = await openMemoryDb({ localPath: dbPath(), repo: localKey() });
  const embedder = { embed: async () => new Float32Array(VEC) } as unknown as Embedder;
  await writeStm({ db, embedder, input: { type: "observation", content: FACT, sources: ["src/mail.ts"] } });
  await db.close();
}

describe("hooks with a broken part", () => {
  it("daemon down, Ollama down", () => allHarmless({}), 20_000);
  it("Ollama accepts but never answers", async () => allHarmless({ ollama: await silent() }), 20_000);
  it("daemon and Ollama both hang", async () => allHarmless({ daemon: await silent(), ollama: await silent() }), 20_000);

  it("Ollama down or without an answer: the words of the prompt still find the row, in time", { timeout: 20_000, retry: 2 }, async () => {
    // WHY: the model is a program of its own (often in Docker). It must not take the memory with it.
    await seed();
    for (const [i, ports] of [{}, { ollama: await silent() }, { daemon: await silent(), ollama: await silent() }].entries()) {
      const r = await run("prompt-recall", promptInput(PROMPT, `down${i}`), ports);
      expect(r.out, JSON.stringify(ports)).toContain(FACT);
      expect(r.ms).toBeLessThan(2500 + 1000);
    }
  });

  it("daemon accepts but never answers: the local store still answers", { timeout: 20_000, retry: 2 }, async () => {
    await seed();
    const ports = { daemon: await silent(), ollama: await ollama() };
    await allHarmless(ports);
    expect((await run("prompt-recall", promptInput(PROMPT, "s2"), ports)).out).toContain(FACT);
  });

  it("store locked by a writer: in time, and recall still returns the stored row", async () => {
    await seed();
    const holder = createClient({ url: `file:${dbPath()}` });
    const tx = await holder.transaction("write");
    try {
      await allHarmless({ ollama: await ollama() });
      const db = await openMemoryDb({ localPath: dbPath(), repo: localKey(), ...FAIL_FAST });
      const embedder = { embed: async () => new Float32Array(VEC) } as unknown as Embedder;
      const t0 = performance.now();
      expect((await recall({ db, embedder, input: { cue: PROMPT } })).map((h) => h.content)).toEqual([FACT]);
      expect(performance.now() - t0).toBeLessThan(1900); // one default lock wait is 2000
      await db.close();
    } finally { await tx.rollback(); holder.close(); }
  }, 30_000);

  it("store file damaged", async () => {
    const ports = { ollama: await ollama() };
    writeFileSync(dbPath(), "this is not a database ".repeat(500));
    await allHarmless(ports);
    rmSync(dbPath());
    await seed();
    const bytes = readFileSync(dbPath());
    bytes.fill(0x5a, 4096); // good header, bad pages
    writeFileSync(dbPath(), bytes);
    await allHarmless(ports);
  }, 30_000);

  it.skipIf(process.getuid?.() === 0)("memory home not writable", async () => {
    rmSync(join(home, "memory", ".backant-memory-token"));
    chmodSync(join(home, "memory"), 0o555);
    chmodSync(home, 0o555);
    await allHarmless({ ollama: await ollama() });
  }, 20_000);

  it("a hook loads the database driver only when it opens a store", () => {
    // WHY: a static import of the native driver fails before any try/catch runs, and
    // it is also the largest cost of the runs that open no store.
    for (const [h] of HOOKS) {
      expect(readFileSync(join(process.cwd(), "dist/hooks", `${h}.js`), "utf8")).not.toMatch(/^import .*@libsql\/client/m);
    }
  });
});

describe("hooks with unusual input", () => {
  it("prompt of 200 KB, of only spaces, not JSON, empty", { timeout: 30_000, retry: 2 }, async () => {
    await seed();
    const ports = { ollama: await ollama() };
    const startMs = await startCost();
    const long = await run("prompt-recall", promptInput("postal lane \u{1F4EE} ".repeat(12_000)), ports);
    expectHarmless("prompt-recall", long, 2500, startMs);
    expect(long.out).toContain(FACT);
    for (const input of [promptInput(" ".repeat(5000)), "not json", "", "null"]) {
      const r = await run("prompt-recall", input, ports);
      expectHarmless("prompt-recall", r, 2500, startMs);
      expect(r.out).toBe("");
    }
  });

  it("stdin that never closes", async () => {
    const [startMs, ...rs] = await Promise.all([startCost(), ...HOOKS.map(([h]) => run(h, null))]);
    rs.forEach((r, i) => expectHarmless(HOOKS[i]![0], r, HOOKS[i]![2], startMs));
  }, 20_000);

  it("a very long answer fits in one environment string of the capture worker", () => {
    // WHY: Linux limits one string to 128 KB; the spawn failed and the row was lost.
    const s = workerInput({ session_id: "s1", cwd: root, last_assistant_message: "\u6f22\n".repeat(200_000) });
    expect(Buffer.byteLength(s)).toBeLessThan(128 * 1024);
  });
});

describe("capture pairs a question with its own answer", () => {
  const stop = (extra: object = {}) => JSON.stringify({ hook_event_name: "Stop", session_id: "s1", cwd: root, last_assistant_message: ANSWER, ...extra });
  /** The row that the detached worker stores. */
  async function stored(): Promise<string> {
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        const db = await openMemoryDb({ localPath: dbPath(), repo: localKey(), ...FAIL_FAST });
        const row = await db.get<{ content: string }>("SELECT content FROM memory");
        await db.close();
        if (row) return row.content;
      } catch { /* the worker holds the lock */ }
    }
    return "";
  }

  it("when the next prompt comes before the worker starts", async () => {
    // WHY: the worker read the stash after the session went on, so the answer got the next question.
    const ports = { ollama: await ollama() };
    await run("prompt-recall", promptInput("QUESTION ONE: where is the mail sent?"), ports);
    await run("capture", stop(), ports);
    stashPrompt(join(home, "memory"), "s1", "QUESTION TWO: rename the login button");
    expect(await stored()).toMatch(/^Q: QUESTION ONE/);
  }, 20_000);

  it("for a subagent: its own question, and the main agent keeps its question", async () => {
    // WHY: the worker did not get the event name, so a subagent's answer took the main question.
    const ports = { ollama: await ollama() };
    const transcript = join(root, "agent.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "user", message: { content: "SUBAGENT QUESTION" } }));
    stashPrompt(join(home, "memory"), "s1", "MAIN QUESTION");
    await run("capture", stop({ hook_event_name: "SubagentStop", agent_type: "general-purpose", agent_transcript_path: transcript }), ports);
    expect(await stored()).toMatch(/^Q: SUBAGENT QUESTION/);
    expect(takeTask(join(home, "memory"), { session_id: "s1" })?.prompt).toBe("MAIN QUESTION");
  }, 20_000);

  it("a question is used one time, and a prompt with no recall is a question too", async () => {
    const task = () => takeTask(join(home, "memory"), { session_id: "s1" })?.prompt;
    await run("prompt-recall", promptInput(PROMPT));
    expect(task()).toBe(PROMPT);
    await run("prompt-recall", promptInput("yes"));
    expect(task()).toBeNull(); // not the question before
    await run("prompt-recall", promptInput(PROMPT)); // stopped by the user: no answer
    await run("prompt-recall", promptInput("fix lint"));
    expect(task()).toBe("fix lint");
  }, 20_000);
});

describe("headless session start", () => {
  it("gives the handoff brief and nothing else", async () => {
    // WHY: only an agent daemon writes a brief, for a headless agent that continues
    // an epic. Without it that agent does the failed work again. The digest stays out.
    await seed();
    const db = await openMemoryDb({ localPath: dbPath(), repo: localKey() });
    const brief = { active_epic: "EPIC-7", last_completed_step: "a", next_action: "b", working_set: [], blockers: [], do_not_redo: ["the cache"] };
    await db.run("INSERT INTO memory (id, repo, tier, type, content, sources, weight, created, last_reinforced) VALUES ('hb_1', ?, 'ltm', 'handoff_brief', ?, '[]', 1.0, '2026-01-01', '2026-01-01')", [localKey(), JSON.stringify(brief)]);
    await db.close();
    const ports = { ollama: await ollama() };
    const headless = await run("session-start-recall", "{}", ports, { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" });
    expect(headless.out).toMatch(/^## Handoff[^]*EPIC-7[^]*the cache$/);
    const interactive = await run("session-start-recall", "{}", ports, { CLAUDE_CODE_ENTRYPOINT: "cli" });
    expect(interactive.out).toMatch(/EPIC-7[^]*## Project memory/);
  }, 20_000);
});

describe("daemon answer", () => {
  it("is injected without a local store", async () => {
    const hit = { id: "stm_1", content: "warm fact: caf\u00e9 \u6f22", weight: 1, score: 1, sources: ["src/a.ts"], type: "observation", tier: "stm" };
    const r = await run("prompt-recall", promptInput(PROMPT), { daemon: await http({ repo: "o/r", hits: [hit] }) });
    expect(JSON.parse(r.out).hookSpecificOutput.additionalContext).toContain("warm fact: caf\u00e9 \u6f22");
    const d = await run("session-start-recall", "{}", { daemon: await http({ digest: "warm digest" }) });
    expect(d.out).toBe("warm digest");
  }, 20_000);
});

describe("what the user tells", () => {
  const TOLD = "Production deploys go out until Thursday 14:00 only, because nobody watches them on Friday.";
  const said = async () => {
    const c = createClient({ url: `file:${dbPath()}` });
    try { return (await c.execute("SELECT id, content, last_reinforced FROM memory WHERE type = 'user_said' ORDER BY created")).rows; } catch { return []; } finally { c.close(); }
  };
  const saved = async (n: number) => {
    for (let i = 0; i < 100 && (await said()).length < n; i++) await new Promise((r) => setTimeout(r, 100));
    return said();
  };

  // WHY: the model saved 13 of 20 facts that a user told it, and the next session knew only those.
  it("is known to the next session, without a call of the model, and is not repeated in this one", { timeout: 30_000, retry: 2 }, async () => {
    const ports = { ollama: await ollama() };
    expect((await run("prompt-recall", promptInput(TOLD, "a"), ports)).out).not.toContain("Thursday");
    const [row] = await saved(1);
    expect(row!.content).toBe(TOLD);
    const ask = "Can I deploy the fix to production on Friday morning?";
    // The worker notes the row for its session after the write.
    await expect.poll(() => { try { return readFileSync(join(home, "memory", ".prompt-recall", "a.json"), "utf8"); } catch { return ""; } }, { timeout: 5000 }).toContain(String(row!.id));
    expect((await run("prompt-recall", promptInput(ask, "a"), ports)).out).not.toContain("Thursday 14:00");
    const later = (await run("prompt-recall", promptInput(ask, "b"), ports)).out;
    expect(later).toContain("What the user said in earlier sessions");
    expect(later).toContain("Thursday 14:00");
  });

  it("an answer to a question of the agent is saved with its question", { timeout: 30_000, retry: 2 }, async () => {
    const answered = { hook_event_name: "PostToolUse", session_id: "a", cwd: root, tool_name: "AskUserQuestion", tool_response: { answers: { "Which database do we use for the new service?": "Postgres", "Which region?": "Frankfurt" } } };
    const r = await run("prompt-recall", JSON.stringify(answered), { ollama: await ollama() });
    expect(r).toMatchObject({ code: 0, out: "" });
    expect((await saved(2)).map((x) => x.content)).toEqual(["Question of the agent: Which database do we use for the new service? Answer: Postgres", "Question of the agent: Which region? Answer: Frankfurt"]);
  });

  it("is one row when the user says it again, and a secret in it is not stored", { timeout: 30_000, retry: 2 }, async () => {
    const ports = { ollama: await ollama() };
    const told = `${TOLD} The key is ghp_${"a1B2".repeat(9)}.`;
    await run("prompt-recall", promptInput(told, "a"), ports);
    const [first] = await saved(1);
    expect(first!.content).toContain("[redacted]");
    await run("prompt-recall", promptInput(told, "b"), ports);
    await expect.poll(async () => (await said())[0]!.last_reinforced, { timeout: 8000 }).not.toBe(first!.last_reinforced);
    expect(await said()).toHaveLength(1);
  });

  it("is not saved for a question, for the prompt of a program, and with BACKANT_MEMORY_SAID=off", { timeout: 30_000, retry: 2 }, async () => {
    const ports = { ollama: await ollama() };
    await run("prompt-recall", promptInput("Where do we keep the list of the production hosts?", "a"), ports);
    await run("prompt-recall", promptInput(TOLD, "a"), ports, { BACKANT_MEMORY_SAID: "off" });
    await run("prompt-recall", promptInput(TOLD, "a"), ports, { BACKANT_MEMORY_SAID: "FALSE" });
    await run("prompt-recall", promptInput(TOLD, "a"), ports, { CLAUDE_CODE_ENTRYPOINT: "sdk-ts" });
    await run("prompt-recall", promptInput(`Last one. ${TOLD}`, "a"), ports);
    expect((await saved(1)).map((r) => r.content)).toEqual([`Last one. ${TOLD}`]);
    // A program that gives the messages of people to the agent.
    await run("prompt-recall", promptInput(TOLD, "a"), ports, { CLAUDE_CODE_ENTRYPOINT: "sdk-ts", BACKANT_MEMORY_SAID: "all" });
    expect(await saved(2)).toHaveLength(2);
  });

  // WHY: all hooks run at the same time. A prompt that another hook blocked, or that the agent itself scheduled, is not what the user told.
  it("is saved only when the transcript shows that a person typed it and nothing blocked it", { timeout: 40_000, retry: 2 }, async () => {
    const ports = { ollama: await ollama() };
    const transcript = join(root, "s.jsonl");
    const line = (text: string, o: object) => JSON.stringify({ type: "user", message: { content: text }, ...o });
    const say = (text: string) => run("prompt-recall", JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "t", cwd: root, prompt: text, transcript_path: transcript }), ports);
    writeFileSync(transcript, `${"x".repeat(120_000)}\n`);
    await say(`Blocked. ${TOLD}`);
    await say(`Scheduled. ${TOLD}`);
    await say(`Typed. ${TOLD}`);
    await say(`Queued. ${TOLD}`);
    await new Promise((r) => setTimeout(r, 600));
    expect(await said()).toEqual([]);
    appendFileSync(transcript, `${line(`Scheduled. ${TOLD}`, { origin: { kind: "scheduled" } })}\n${line(`Typed. ${TOLD}`, { origin: { kind: "human" } })}\n`
      + `${JSON.stringify({ type: "attachment", attachment: { type: "queued_command", prompt: `Queued. ${TOLD}`, origin: { kind: "human" } } })}\n`);
    expect((await saved(2)).map((r) => String(r.content).split(".")[0]).sort()).toEqual(["Queued", "Typed"]);
    await new Promise((r) => setTimeout(r, 1000));
    expect(await said()).toHaveLength(2);
  });

  it("goes to the store of the project, also when the agent went to a folder of another repo", { timeout: 30_000, retry: 2 }, async () => {
    const lib = join(root, "vendor/lib");
    mkdirSync(lib, { recursive: true });
    execFileSync("git", ["-C", lib, "init", "-q"]);
    execFileSync("git", ["-C", lib, "remote", "add", "origin", "https://github.com/other/lib.git"]);
    await run("prompt-recall", JSON.stringify({ session_id: "a", cwd: lib, prompt: TOLD }), { ollama: await ollama() });
    expect(await saved(1)).toHaveLength(1);
    expect(existsSync(join(home, "memory", "ns-other.db"))).toBe(false);
    expect((await run("prompt-recall", JSON.stringify({ session_id: "b", cwd: lib, prompt: "Can I deploy the fix to production on Friday?" }), { ollama: await ollama() })).out).toContain("Thursday 14:00");
  });

  it("is saved when the model takes the request and does not answer", { timeout: 30_000, retry: 2 }, async () => {
    await run("prompt-recall", promptInput(TOLD, "a"), { ollama: await silent() });
    expect(await saved(1)).toHaveLength(1);
  });
});

describe("code for the prompt, through the built hooks", () => {
  const CODE = "export function sendColdEmail(lane: string) {\n  return postal.queue(lane);\n}\n";
  const context = (r: Result) => (r.out ? JSON.parse(r.out).hookSpecificOutput : {});
  beforeEach(() => {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "mail.ts"), CODE);
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=/dev/null", ...a], { cwd: root, stdio: "ignore" });
    git("init", "-q"); git("add", "src"); git("commit", "-q", "-m", "x");
  });

  it("comes with an empty store and no daemon: the first session in a repo has the benefit too", async () => {
    expect(context(await run("prompt-recall", promptInput(PROMPT))).additionalContext).toContain("### src/mail.ts:1-3 sendColdEmail");
  }, 20_000);

  it("comes also when recall hangs", async () => {
    const r = await run("prompt-recall", promptInput(PROMPT), { daemon: await silent(), ollama: await silent() });
    expect(context(r).additionalContext).toContain("sendColdEmail");
  }, 20_000);

  it("asks the embedding model if the prompt is about the code, and leaves a model alone that is too slow two times", { timeout: 30_000, retry: 2 }, async () => {
    // WHY: with no GPU each prompt would wait for a model that never answers in time.
    let asked = 0, all = 0;
    let slow = false;
    const port = await listen(createHttpServer((q, res) => {
      let body = "";
      q.on("data", (c) => (body += c)).on("end", () => {
        const isQuestion = (JSON.parse(body) as { input: string }).input.includes("find the source code");
        all++;
        if (isQuestion) asked++;
        // The prompt is near to nothing: the words alone would show the code.
        if (!isQuestion || !slow) res.end(JSON.stringify({ embeddings: [isQuestion ? VEC.map((x) => -x) : VEC] }));
      });
    }) as unknown as Server);
    const shown = async (session: string) => (await run("prompt-recall", promptInput(PROMPT, session), { ollama: port })).out.includes("sendColdEmail");
    expect(await shown("a")).toBe(false);
    slow = true;
    for (const s of ["b", "c"]) expect(await shown(s), s).toBe(true);
    const before = all;
    expect(await shown("d")).toBe(true);
    expect(asked).toBe(3);
    expect(all).toBe(before); // the search in the memory leaves it alone too
  });

  it("is not repeated in a session, and comes again after a compaction removed it", async () => {
    await run("prompt-recall", promptInput(PROMPT));
    expect((await run("prompt-recall", promptInput(PROMPT))).out).not.toContain("sendColdEmail");
    await run("session-start-recall", JSON.stringify({ source: "compact", session_id: "s1" }));
    expect((await run("prompt-recall", promptInput(PROMPT))).out).toContain("sendColdEmail");
  }, 30_000);

  it("tells the user, not the model, that a full tool list makes the session compact again and again", async () => {
    const call = (id: string, tokens: number) => JSON.stringify({ type: "assistant", message: { id, usage: { input_tokens: tokens }, content: [] } });
    const file = join(root, "loop.jsonl");
    writeFileSync(file, [
      JSON.stringify({ type: "attachment", attachment: { type: "prompt_snapshot", tools: Array.from({ length: 400 }, (_, i) => ({ name: `t${i}`, description: "d".repeat(850) })) } }),
      call("a", 110_000), JSON.stringify({ type: "system", subtype: "compact_boundary" }), call("b", 112_000), call("c", 115_000),
    ].join("\n"));
    const pre = { hook_event_name: "PreCompact", session_id: "s1", cwd: root, transcript_path: file };
    await run("session-summary", JSON.stringify({ ...pre, trigger: "auto" }));
    const r = JSON.parse((await run("session-start-recall", JSON.stringify({ source: "compact", session_id: "s1" }))).out);
    expect(r.systemMessage).toMatch(/compacts again after 2 calls, because 400 tools \(about 1\d\dK tokens\)/);
    expect(r.hookSpecificOutput.additionalContext).not.toContain("compacts again");
    // The user asked for this compaction: no loop.
    await run("session-summary", JSON.stringify({ ...pre, trigger: "manual" }));
    expect((await run("session-start-recall", JSON.stringify({ source: "compact", session_id: "s1" }))).out).not.toContain("compacts again");
  }, 30_000);

  it("goes to a subagent behind its own prompt, and no field of the call is lost", async () => {
    const call = { description: "find it", subagent_type: "general-purpose", model: "opus", prompt: PROMPT };
    const r = await run("prompt-recall", JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s1", cwd: root, tool_name: "Agent", tool_input: call }));
    const { updatedInput, permissionDecision } = context(r);
    expect(updatedInput).toMatchObject({ ...call, prompt: expect.stringMatching(/^How does the postal lane send cold email\?\n\n[^]*sendColdEmail/) });
    expect(permissionDecision).toBeUndefined();
  }, 20_000);
});
