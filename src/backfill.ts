import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { isAutomatic } from "./hooks/prompt-recall.js";
import { buildMemoryContext, type MemoryContext } from "./memory/context.js";
import { redact } from "./memory/redact.js";
import { answersOf, lastingStatement, saveStatement } from "./memory/statements.js";
import { OllamaClient } from "./ollama/client.js";
import { Embedder } from "./ollama/embeddings.js";
import { claudePaths, resolvePaths } from "./paths.js";

interface Told { cwd: string; at: string; text: string; event: string }

interface Line {
  type?: string; uuid?: string; cwd?: string; timestamp?: string; entrypoint?: string;
  isMeta?: boolean; isSidechain?: boolean; isCompactSummary?: boolean;
  message?: { content?: unknown };
  toolUseResult?: unknown;
  attachment?: { type?: string; prompt?: unknown };
}

const textOf = (c: unknown): string => typeof c === "string" ? c
  : Array.isArray(c) ? c.filter((x) => x?.type === "text").map((x) => String(x.text ?? "")).join("\n") : "";

/** The messages and the answers of the user in one transcript. `seen`: a resumed session copies the lines of the old one. */
async function toldIn(file: string, from: string, seen: Set<string>): Promise<Told[]> {
  const told: Told[] = [];
  for await (const raw of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
    if (!raw.includes('"type":"user"') && !raw.includes('"queued_command"')) continue;
    let l: Line;
    try { l = JSON.parse(raw) as Line; } catch { continue; }
    // In a session with no person (claude -p, the Agent SDK) a program wrote the prompts.
    if (l.entrypoint?.startsWith("sdk") || l.isMeta || l.isSidechain || l.isCompactSummary || !l.cwd || !l.timestamp || l.timestamp < from) continue;
    if (!l.uuid || seen.has(l.uuid)) continue;
    seen.add(l.uuid);
    const add = (text: string, event: string) => told.push({ cwd: l.cwd!, at: l.timestamp!, text, event });
    for (const a of answersOf(l.toolUseResult)) add(a, "AskUserQuestion");
    // A message that the user typed during a turn is an attachment.
    const prompt = l.type === "user" ? textOf(l.message?.content) : l.attachment?.type === "queued_command" ? textOf(l.attachment.prompt) : "";
    if (!prompt || prompt.startsWith("/") || prompt.startsWith("!") || isAutomatic(prompt)) continue;
    const text = lastingStatement(redact(prompt));
    if (text) add(text, "UserPromptSubmit");
  }
  return told;
}

export interface BackfillResult { sessions: number; repos: Record<string, { found: number; saved: number }>; gone: number }

/**
 * `backant-memory backfill`: save what the user told in the Claude Code sessions that are on this
 * disk, as the prompt hook does it now, with the time of the message. So a new store is not empty.
 * The transcripts are only read, and each message goes to the store of its own repo.
 */
export async function backfill(opts: { days: number; write: boolean; projects?: string; now?: number }): Promise<BackfillResult> {
  const root = opts.projects ?? join(claudePaths().dir, "projects");
  const from = new Date((opts.now ?? Date.now()) - opts.days * 86_400_000);
  const files = existsSync(root) ? readdirSync(root).flatMap((d) => {
    try { return readdirSync(join(root, d)).filter((f) => f.endsWith(".jsonl")).map((f) => join(root, d, f)); } catch { return []; }
  }).filter((f) => statSync(f).mtimeMs >= from.getTime()) : [];
  const seen = new Set<string>();
  const told = (await Promise.all(files.map((f) => toldIn(f, from.toISOString(), seen)))).flat().sort((a, b) => a.at.localeCompare(b.at));

  const paths = resolvePaths();
  const embedder = new Embedder({ client: new OllamaClient({ baseUrl: paths.ollamaUrl }), model: paths.embeddingModel });
  if (opts.write && told.length) await embedder.embed("test"); // without a model each row would have no vector
  const stores = new Map<string, MemoryContext | null>();
  const result: BackfillResult = { sessions: files.length, repos: {}, gone: 0 };
  for (const t of told) {
    if (!stores.has(t.cwd)) stores.set(t.cwd, existsSync(t.cwd) ? await buildMemoryContext({ workspaceCwd: t.cwd, embeddingModel: paths.embeddingModel, forceLocal: true, kairosHome: paths.home }) : null);
    const store = stores.get(t.cwd);
    if (!store) { result.gone++; continue; }
    const n = (result.repos[store.db.repo] ??= { found: 0, saved: 0 });
    n.found++;
    if (opts.write && (await saveStatement(store.db, embedder, t.text, () => new Date(t.at), `hook:${t.event}`)).isNew) n.saved++;
  }
  for (const s of stores.values()) await s?.db.close();
  return result;
}
