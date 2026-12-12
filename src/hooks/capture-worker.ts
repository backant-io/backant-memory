import { isHookEntry } from "./is-entry.js";
import { resolvePaths } from "../paths.js";
import { buildMemoryContext } from "../memory/context.js";
import { writeStm } from "../tools/memory/write-stm.js";
import { Embedder } from "../ollama/embeddings.js";
import { OllamaClient } from "../ollama/client.js";
import { readStashedPrompt } from "./prompt-recall.js";
import { buildCapture, takeReads, type StopInput } from "./capture.js";

/**
 * Detached Stop worker. Lives in its own bundle so the Read hook (capture.js)
 * does not load the database driver on every file the agent opens. Same row
 * as before: question + answer + cited files + files read.
 *
 * Do not import this module into the capture.js process. The bundle inlines
 * capture.ts, including that hook's entry, so loading it under argv capture.js
 * would start the hook a second time.
 */

const WORKER_DEADLINE_MS = 30_000;

async function work(input: StopInput): Promise<void> {
  if (input.stop_hook_active || !input.last_assistant_message) return;
  const paths = resolvePaths();
  const sid = input.session_id ?? "unknown";
  const row = buildCapture(readStashedPrompt(paths.dbDir, sid), input.last_assistant_message, takeReads(paths.dbDir, sid));
  if (!row) return;
  const cwd = input.cwd ?? process.cwd();
  const ctx = await buildMemoryContext({ workspaceCwd: cwd, embeddingModel: paths.embeddingModel, forceLocal: true, kairosHome: paths.home });
  const embedder = new Embedder({ client: new OllamaClient({ baseUrl: paths.ollamaUrl }), model: paths.embeddingModel });
  await writeStm({ db: ctx.db, embedder, input: { type: "observation", content: row.content, sources: row.sources } });
  await ctx.db.close();
}

if (isHookEntry("capture-worker")) {
  const deadline = setTimeout(() => process.exit(0), WORKER_DEADLINE_MS);
  deadline.unref();
  void (async () => {
    try { await work(JSON.parse(process.env.BACKANT_CAPTURE_INPUT ?? "{}") as StopInput); } catch { /* best-effort */ }
    process.exit(0);
  })();
}
