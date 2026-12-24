# backant-memory for any agent harness: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An agent harness other than Claude Code (first: the AI employees of agent-employee) gets the same automatic memory as Claude Code: the same hook logic through one CLI entry, the memory tools in process, and an embedding server with a key.

**Architecture:** (Call against the design text "the host starts backant-memory serve": the tools run in process through the exported server, so no MCP client and no resident process are needed; the BIZ laptop is short of RAM.) The body of each Claude Code hook moves into an exported function with a plain input; the Claude Code entry and the new `backant-memory hook <event>` entry both call it, so the two cannot drift. An embedding client for the OpenAI format sits next to the Ollama client, and one factory picks it from the environment. `buildMemoryServer` is exported with its tool schemas so a host can give the tools to its model without MCP.

**Tech Stack:** TypeScript, Node, vitest, tsup, libsql, commander.

**Spec:** /Volumes/WorkMac/dev/worktrees/github/backant/agent-employee/employee-memory/docs/specs/2026-12-24-employee-memory-design.md (sections "The hooks", "Calls after the builder check", Design 1). This plan is part 1 of 3; parts 2 (agent-employee) and 3 (agent-office settings page) follow and need the npm version of this part.

## Global Constraints

- Same behaviour as Claude Code: the harness entry calls the same functions as the Claude Code hook of that moment.
- Events of the harness entry: `session-start`, `prompt`, `agent`, `session-end`, `compact` (call 1: no tool capture, no SubagentStop).
- `session-start` for a harness leaves out "Last session - resume here" (call 3); it keeps the brief and the durable rows.
- Session summary of a harness = the summary text that the harness gives (call 3), not one made from a transcript.
- Words are saved as `user_said` only when the input says `from_owner: true` (design anti-goal).
- Embedding server: `BACKANT_MEMORY_EMBED_URL` (OpenAI format, such as `https://models.backant.io/v1`) and `BACKANT_MEMORY_EMBED_KEY` (sent as `Authorization: Bearer`). No URL: Ollama as today. Empty `BACKANT_MEMORY_OLLAMA_URL` and no embed URL: no request, words only at once.
- Cut each text to at most 10,000 characters before an embed request (the server refuses more than 4,095 tokens); at most 20 texts in one request.
- The key is never in the store, a log, an error text or the output of a hook.
- A hook never blocks its caller: bad input, a busy store, a down server: no output, exit 0.
- Release: version 0.6.0 on npm after all tests pass (owner's yes, 2026-12-24). Commits under the owner's name, plain messages, no co-author lines.

## Review Focus

- A hook input that is not JSON, or has no `session_id`: no output and exit 0 (Task 3 test `bad input gives nothing`).
- A prompt of 50,000 characters (a long mail): the cue is capped and the embed request holds at most 10,000 characters per text (Task 1 test `cuts long text`, Task 3 test `long prompt`).
- The embedding server answers 401, 500 or nothing: the hook still answers within its time with word hits, and no output or error holds the key (Task 1 test `error hides the key`, Task 3 test `server down`).
- "Always answer in German" from a sender that is not the owner (`from_owner: false`): not saved (Task 3 test `only the owner's words`).
- `prompt` and `session-end` on one store at the same moment: both end, no lock error in the output (Task 3 test `two hooks at once`).

---

### Task 1: Embedding server in the OpenAI format

**Files:**
- Create: `src/ollama/openai.ts`
- Modify: `src/paths.ts` (two fields), `src/ollama/embeddings.ts` (`embedBatch` uses a batch call when the client has one), the 8 places that build `new OllamaClient({ baseUrl: paths.ollamaUrl ... })` for embeddings: `src/backfill.ts:70`, `src/memory-verbs.ts:63`, `src/server.ts:134`, `src/hooks/session-start-recall.ts:228`, `src/hooks/capture.ts:141`, `src/hooks/session-summary.ts:326`, `src/hooks/prompt-recall.ts:268` and `:330`. `doctor.ts` and `health.ts` stay on Ollama.
- Test: `tests/ollama/openai.test.ts`

**Interfaces:**
- Produces: `paths.embedUrl: string | undefined` (from `BACKANT_MEMORY_EMBED_URL`), `paths.embedKey: string | undefined` (from `BACKANT_MEMORY_EMBED_KEY`).
- Produces: `class OpenAIEmbedClient { constructor(o: { baseUrl: string; key?: string; timeoutMs?: number }); embed(req: EmbedRequest): Promise<Float32Array>; embedMany(model: string, inputs: string[]): Promise<Float32Array[]> }` (POST `<baseUrl>/embeddings`, body `{ model, input: string[] }`, answer `data[i].embedding`).
- Produces: `embedClient(paths: { embedUrl?: string; embedKey?: string; ollamaUrl: string }, timeoutMs?: number): { embed(req: EmbedRequest): Promise<Float32Array>; embedMany?: ... }` in `src/ollama/openai.ts`: embed URL set gives `OpenAIEmbedClient`, else `ollamaUrl` non-empty gives `OllamaClient`, else a client whose `embed` rejects at once with "no embedding server".

- [ ] **Step 1: Write the failing tests** (a local `http.createServer` stands in for the server):
  - `sends one POST to <url>/embeddings with the model, the texts and the key only in the header`: `request.url === "/v1/embeddings"`, `authorization === "Bearer k-secret"`, body `{ model: "qwen3-embedding:0.6b", input: ["a", "b"] }`, result two `Float32Array` equal to the answer.
  - `cuts long text`: a 50,000-character input arrives with length 10,000.
  - `sends at most 20 texts in one request`: `embedBatch` of 45 texts makes 3 requests of 20, 20, 5.
  - `error hides the key`: the server answers 401 with a body that contains the key; the rejection message is `embedding server answered 401` and does not contain `k-secret`.
  - `picks the client from the environment`: `embedClient({ embedUrl, embedKey, ollamaUrl })` is `OpenAIEmbedClient`; with no embed URL it is `OllamaClient`; with neither, `embed` rejects in under 50 ms.
- [ ] **Step 2: Run** `npx vitest run tests/ollama/openai.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `src/ollama/openai.ts`, the two path fields, the batch path in `Embedder.embedBatch` (chunks of 20 through `embedMany` when the client has it), and replace the 8 constructions with `embedClient(paths, <the timeout each one had>)`.
- [ ] **Step 4: Run** `npx vitest run` (all). Expected: PASS, the old Ollama tests unchanged.
- [ ] **Step 5: Commit** `git add src/ollama/openai.ts src/paths.ts src/ollama/embeddings.ts src/backfill.ts src/memory-verbs.ts src/server.ts src/hooks tests/ollama/openai.test.ts && git commit -m "Embeddings from a server in the OpenAI format with a key (BACKANT_MEMORY_EMBED_URL, BACKANT_MEMORY_EMBED_KEY), texts cut to 10,000 characters, 20 for each request"`

### Task 2: The memory tools in process

**Files:**
- Modify: `src/server.ts` (`MemoryServer.listTools`), `src/index.ts` (named exports)
- Test: `tests/server.test.ts`, `tests/exports.test.ts`

**Interfaces:**
- Produces: `MemoryServer.listTools(): { name: string; description: string; inputSchema: object }[]` (the tools of the server's profile, in order).
- Produces: `import { buildMemoryServer, type MemoryServer, type ToolProfile } from "backant-memory"`.

- [ ] **Step 1: Write the failing tests:** `listTools of the core profile gives the 9 core tools with their schemas` (names equal `listToolNames()`, each `inputSchema.type === "object"`, `memory_write` requires `tier`, `type`, `content`, `sources`); in `exports.test.ts`, `buildMemoryServer` is a function of the package index.
- [ ] **Step 2: Run** `npx vitest run tests/server.test.ts tests/exports.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `listTools` from the existing tool array, and add the named exports to `src/index.ts`.
- [ ] **Step 4: Run** the two files. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "The memory server and its tool schemas are exports of the package, for a host that gives the tools to its model in process"`

### Task 3: One hook entry for any harness

**Files:**
- Create: `src/hooks/harness.ts`
- Modify: `src/hooks/prompt-recall.ts` (body of the entry moves into exported functions), `src/hooks/session-start-recall.ts` (`buildDigestForCwd` gets `{ lastSession?: boolean }`), `src/cli.ts` (command `hook`)
- Test: `tests/hooks/harness.test.ts`; the existing `tests/hooks/*.test.ts` stay green.

**Interfaces:**
- Consumes: `embedClient` (Task 1).
- Produces, in `src/hooks/prompt-recall.ts`:
  - `promptContext(o: { project: string; cwd: string; sessionId: string; prompt: string; saves: boolean; agent: boolean; origin?: string }): Promise<{ context: string; said: Said | null }>`: the recall and code part of today's entry, unchanged in behaviour; `agent: true` is today's PreToolUse path.
  - `saveSaidDetached(said: Said): void`: today's `--worker` spawn.
  The Claude Code entry calls these two; its output format stays the same.
- Produces, in `src/hooks/harness.ts`: `type HarnessEvent = "session-start" | "prompt" | "agent" | "session-end" | "compact"`; `interface HarnessInput { session_id: string; cwd?: string; origin?: string; prompt?: string; from_owner?: boolean; summary?: string; started_at?: string }`; `runHarnessHook(event: HarnessEvent, input: HarnessInput): Promise<string>` (the text that Claude Code would put into the context; `""` for none).
  - `origin` names the store when the folder is not a git repository: passed as `originUrl` to `buildMemoryContext` (the employee uses `https://employee.local/<slug>`).
  - `session-start`: `buildDigestForCwd(cwd, ctx, false, { lastSession: false })`.
  - `prompt`: `promptContext({ ..., saves: from_owner === true && !isOff(BACKANT_MEMORY_SAID), agent: false })`, then `saveSaidDetached`.
  - `agent`: `promptContext({ ..., saves: false, agent: true })`.
  - `session-end` and `compact`: `upsertSessionSummary({ db, embedder, sessionId, event, content: summary, startedAt: started_at })`; `compact` also calls `forgetInjected(paths.dbDir, sessionId)`. No summary text: nothing.
- Produces, in `src/cli.ts`: `backant-memory hook <event>`: reads one JSON object on standard input, prints `runHarnessHook`'s text, exit 0 always; an unknown event exits 2 with a usage line.

- [ ] **Step 1: Write the failing tests** (`BACKANT_MEMORY_HOME` in a temp dir, no Ollama, no embed URL, so words only; `origin: "https://employee.local/test"`):
  - `only the owner's words`: `prompt` with `from_owner: true` and "From now on always write the reports in German." saves one `user_said` row (wait for the detached worker); the same text with `from_owner: false` saves none.
  - `a later prompt recalls the owner's words`: after the first test, `prompt` "write the report" gives text that contains "always write the reports in German".
  - `session-end saves the summary of the harness`: `session-end` with `summary: "Block 12: sent the price list to Kai."` stores a `session_summary` row with that content.
  - `session-start has no last session section`: after a summary, `session-start` text does not contain "Last session".
  - `agent gives recall for a sub agent brief and saves nothing`.
  - `compact lets recalled rows show again`: a row shown by `prompt` shows again after `compact` with the same `session_id`.
  - `bad input gives nothing`: `hook prompt` with input `not json` and with `{}` prints "" and exits 0.
  - `long prompt`: a 50,000-character prompt answers in under 5 s and prints at most the existing context limit.
  - `server down`: `BACKANT_MEMORY_EMBED_URL` to a port that refuses: `prompt` still gives the word hit, and no output contains the key.
  - `two hooks at once`: `prompt` and `session-end` started together both exit 0 with no "SQLITE_BUSY" in their output.
- [ ] **Step 2: Run** `npx vitest run tests/hooks/harness.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** the refactor of `prompt-recall.ts` first and run `npx vitest run tests/hooks` (Expected: the old hook tests PASS), then `harness.ts`, the `lastSession` option and the CLI command.
- [ ] **Step 4: Run** `npx vitest run`. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "backant-memory hook <event>: the Claude Code hooks for any agent harness, with a plain JSON input and the same functions inside"`

### Task 4: Documentation and release 0.6.0

**Files:**
- Modify: `README.md` (section "Other agents": the hook entry, its events and input, the embed settings), `CHANGELOG.md`, `package.json` (version `0.6.0`)

- [ ] **Step 1:** Write the README section and the changelog entry for 0.6.0 (the pavel-voice skill applies to the README).
- [ ] **Step 2: Run** `npm run build && npx vitest run && node dist/cli.js hook session-start <<< '{"session_id":"s","origin":"https://employee.local/smoke"}'`. Expected: build OK, all tests PASS, exit 0.
- [ ] **Step 3: Commit, push, pull request** `git commit -m "Release 0.6.0: hooks for any agent harness and embeddings from a server with a key"`, push the branch, open the PR. Merge only with the owner's yes and after its checks pass.
- [ ] **Step 4: Publish** from the merged `main`: `npm publish` (owner's yes of 2026-12-24 holds for this version only), then `npm view backant-memory version` shows `0.6.0`.
