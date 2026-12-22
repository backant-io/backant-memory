import type { MemoryDb } from "./libsql-db.js";
import type { Embedder } from "../ollama/embeddings.js";
import { embeddingToJson } from "./embedding-util.js";
import { embeddingTextFor } from "./procedure-content.js";

/** The text of a stored row that its vector is made from: the same as the save function uses. */
function vectorText(type: string, content: string): string {
  if (type === "episode") { const e = JSON.parse(content); return `${e.situation} ${e.action_taken}`; }
  if (type === "procedure") return embeddingTextFor(JSON.parse(content));
  if (type === "task_state") return JSON.parse(content).title;
  return content;
}

async function fillVectors(db: MemoryDb, embedder: Embedder): Promise<void> {
  // ponytail: 20 rows for each save, so one save stays short; the next saves do the rest.
  const rows = await db.all<{ id: string; type: string; content: string }>(
    "SELECT id, type, content FROM memory WHERE embedding IS NULL AND valid_to IS NULL ORDER BY created DESC LIMIT 20");
  for (const r of rows) {
    const json = embeddingToJson(await embedder.embed(vectorText(r.type, r.content)));
    // The content can change while the model works. Then the row waits for the next save.
    await db.run("UPDATE memory SET embedding = vector32(?) WHERE id = ? AND content = ? AND embedding IS NULL", [json, r.id, r.content]);
  }
}

/**
 * The vector of a row that is saved now, as SQL and its arguments. A save must not get lost
 * because the model is down: the row then has no vector, recall finds it by its words, and the
 * next save that reaches the model gives it one.
 */
export async function vectorForSave(db: MemoryDb, embedder: Embedder, text: string): Promise<{ sql: string; args: string[]; note?: string }> {
  let json: string;
  try {
    json = embeddingToJson(await embedder.embed(text));
  } catch (err) {
    process.stderr.write(`[memory] saved with no vector: ${(err as Error).message}\n`);
    // `vector32(NULL)` is an error.
    return { sql: "NULL", args: [], note: "saved; the embedding model does not answer, so only the words of the entry find it for now" };
  }
  await fillVectors(db, embedder).catch((err: Error) => process.stderr.write(`[memory] older rows still have no vector: ${err.message}\n`));
  return { sql: "vector32(?)", args: [json] };
}
