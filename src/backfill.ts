import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { isOff } from "./hooks/is-entry.js";
import { isAutomatic } from "./hooks/prompt-recall.js";
import { isTyped, promptOf, type TranscriptLine } from "./hooks/typed.js";
import { buildMemoryContext, type MemoryContext } from "./memory/context.js";
import { answersOf, lastingStatement, saveStatement } from "./memory/statements.js";
import { OllamaClient } from "./ollama/client.js";
import { Embedder } from "./ollama/embeddings.js";
import { claudePaths, resolvePaths } from "./paths.js";

interface Told { cwd: string; at: string; text: string; event: string }

/** The messages and the answers of the user in one transcript. `seen`: a resumed session copies the lines of the old one. */
async function toldIn(file: string, from: string, seen: Set<string>): Promise<Told[]> {
  const told: Told[] = [];
  let cwd: string | undefined; // of the first line: later lines follow each `cd` of the agent
  for await (const raw of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
    if (!cwd && raw.includes('"cwd"')) try { cwd = (JSON.parse(raw) as TranscriptLine).cwd; } catch { /* the next line has it too */ }
    if (!raw.includes('"type":"user"') && !raw.includes('"queued_command"')) continue;
    let l: TranscriptLine;
    try { l = JSON.parse(raw) as TranscriptLine; } catch { continue; }
    // In a session with no person (claude -p, the Agent SDK) a program wrote the prompts.
    if (!cwd || l.entrypoint?.startsWith("sdk") || l.isSidechain || !isTyped(l) || !l.timestamp || l.timestamp < from) continue;
    if (!l.uuid || seen.has(l.uuid)) continue;
    seen.add(l.uuid);
    const add = (text: string, event: string) => told.push({ cwd: cwd!, at: l.timestamp!, text, event });
    for (const a of answersOf(l.toolUseResult)) add(a, "AskUserQuestion");
    const prompt = promptOf(l);
    if (!prompt || prompt.startsWith("/") || prompt.startsWith("!") || isAutomatic(prompt)) continue;
    const text = lastingStatement(prompt);
    if (text) add(text, "UserPromptSubmit");
  }
  return told;
}

export interface BackfillResult { sessions: number; repos: Record<string, { found: number; saved: number }>; gone: number; errors: string[] }

/**
 * `backant-memory backfill`: save what the user told in the Claude Code sessions that are on this
 * disk, as the prompt hook does it now, with the time of the message. So a new store is not empty.
 * The transcripts are only read, and each message goes to the store of its own repo.
 */
export async function backfill(opts: { days: number; write: boolean; projects?: string; now?: number }): Promise<BackfillResult> {
  if (opts.write && isOff(process.env.BACKANT_MEMORY_SAID)) throw new Error("BACKANT_MEMORY_SAID is off, so your messages are not saved. Remove it from the environment to use backfill --write");
  const root = opts.projects ?? join(claudePaths().dir, "projects");
  const from = new Date((opts.now ?? Date.now()) - opts.days * 86_400_000);
  const result: BackfillResult = { sessions: 0, repos: {}, gone: 0, errors: [] };
  const leftOut = (what: string, err: unknown) => result.errors.push(`${what}: ${(err as Error).message}`);
  const seen = new Set<string>();
  const told: Told[] = [];
  // One file after the other: all of them together can be some gigabytes.
  for (const d of existsSync(root) ? readdirSync(root) : []) {
    let names: string[];
    try { names = readdirSync(join(root, d)); } catch { continue; } // not a folder
    for (const f of names.filter((x) => x.endsWith(".jsonl"))) {
      const file = join(root, d, f);
      try {
        const s = statSync(file);
        if (!s.isFile() || s.mtimeMs < from.getTime()) continue;
        told.push(...(await toldIn(file, from.toISOString(), seen)));
        result.sessions++;
      } catch (err) { leftOut(file, err); }
    }
  }
  told.sort((a, b) => a.at.localeCompare(b.at));

  const paths = resolvePaths();
  const embedder = new Embedder({ client: new OllamaClient({ baseUrl: paths.ollamaUrl }), model: paths.embeddingModel });
  // Without a model each row would have no vector.
  if (opts.write && told.length) await embedder.embed("test").catch((e: Error) => {
    throw new Error(`nothing was saved: the embedding model does not answer at ${paths.ollamaUrl} (${e.message}). Start Ollama, or run 'backant-memory install', then try again`);
  });
  const stores = new Map<string, MemoryContext | null>();
  for (const t of told) {
    if (!stores.has(t.cwd)) {
      stores.set(t.cwd, null);
      try {
        if (existsSync(t.cwd)) stores.set(t.cwd, await buildMemoryContext({ workspaceCwd: t.cwd, embeddingModel: paths.embeddingModel, forceLocal: true, kairosHome: paths.home }));
      } catch (err) { leftOut(t.cwd, err); }
    }
    const store = stores.get(t.cwd);
    if (!store) { result.gone++; continue; }
    const n = (result.repos[store.db.repo] ??= { found: 0, saved: 0 });
    n.found++;
    if (opts.write && (await saveStatement(store.db, embedder, t.text, () => new Date(t.at), `hook:${t.event}`, true)).isNew) n.saved++;
  }
  for (const s of stores.values()) await s?.db.close();
  return result;
}
