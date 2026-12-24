import { BATCH, type EmbedClient } from "./openai.js";
import { redact } from "../memory/redact.js";
import { resolvePaths } from "../paths.js";

/**
 * The form of a question that qwen3-embedding was trained with. A stored text has no such form.
 * For other models the text stays as it is.
 */
export function asQuestion(text: string, task = "Given a web search query, retrieve relevant passages that answer the query"): string {
  return resolvePaths().embeddingModel.startsWith("qwen3-embedding") ? `Instruct: ${task}\nQuery: ${text}` : text;
}

export interface EmbedderOptions {
  client: EmbedClient;
  model: string;
}

export class Embedder {
  constructor(private readonly opts: EmbedderOptions) {}

  async embed(text: string): Promise<Float32Array> {
    return this.opts.client.embed({ model: this.opts.model, input: redact(text) });
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    const many = this.opts.client.embedMany?.bind(this.opts.client);
    if (many) for (let i = 0; i < texts.length; i += BATCH) out.push(...(await many(this.opts.model, texts.slice(i, i + BATCH).map(redact))));
    else for (const t of texts) out.push(await this.embed(t));
    return out;
  }
}
