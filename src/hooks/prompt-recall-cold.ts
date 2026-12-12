import { buildMemoryContext } from "../memory/context.js";
import { recall, type RecallHit } from "../tools/memory/recall.js";
import { Embedder } from "../ollama/embeddings.js";
import { OllamaClient } from "../ollama/client.js";

/**
 * Cold UserPromptSubmit recall: open the local store in this process.
 * Loaded only after the daemon miss, so a warm hook never imports the driver.
 * Same call as the hook used to make inline (caller "prompt", top-k cue).
 */
export async function coldRecall(opts: {
  cwd: string;
  cue: string;
  k: number;
  home: string;
  embeddingModel: string;
  ollamaUrl: string;
}): Promise<{ hits: RecallHit[]; repo: string }> {
  const ctx = await buildMemoryContext({
    workspaceCwd: opts.cwd,
    embeddingModel: opts.embeddingModel,
    forceLocal: true,
    kairosHome: opts.home,
  });
  const embedder = new Embedder({ client: new OllamaClient({ baseUrl: opts.ollamaUrl }), model: opts.embeddingModel });
  const hits = await recall({ db: ctx.db, embedder, caller: "prompt", input: { cue: opts.cue, k: opts.k } });
  return { hits, repo: ctx.db.repo || opts.cwd };
}
