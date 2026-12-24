import { OllamaClient, type EmbedRequest } from "./client.js";

/** llama.cpp refuses a text over 4,095 tokens with 400; Ollama cut it with no word. Dense text is about 2.5 characters a token. */
export const MAX_EMBED_CHARS = 10_000;
/** The texts of one request. */
export const BATCH = 20;

export interface EmbedClient {
  embed(req: EmbedRequest): Promise<Float32Array>;
  embedMany?(model: string, inputs: string[]): Promise<Float32Array[]>;
}

/** An embedding server in the OpenAI format: POST <baseUrl>/embeddings, the key only in the header. */
export class OpenAIEmbedClient implements EmbedClient {
  private readonly baseUrl: string;
  private readonly key: string | undefined;
  private readonly timeoutMs: number;

  constructor(o: { baseUrl: string; key?: string; timeoutMs?: number }) {
    let url = o.baseUrl;
    while (url.endsWith("/")) url = url.slice(0, -1);
    this.baseUrl = url;
    this.key = o.key;
    this.timeoutMs = o.timeoutMs ?? 30_000;
  }

  async embed(req: EmbedRequest): Promise<Float32Array> {
    const [v] = await this.embedMany(req.model, [req.input]);
    return v!;
  }

  async embedMany(model: string, inputs: string[]): Promise<Float32Array[]> {
    const res = await fetch(`${this.baseUrl}/embeddings`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(this.key && { authorization: `Bearer ${this.key}` }) },
      body: JSON.stringify({ model, input: inputs.map((t) => t.slice(0, MAX_EMBED_CHARS)) }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    // The body of an error can echo the key: only the status leaves.
    if (!res.ok) throw new Error(`embedding server answered ${res.status}`);
    const json = (await res.json()) as { data?: { index?: number; embedding?: number[] }[] };
    const data = [...(json.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    if (data.length !== inputs.length || data.some((d) => !Array.isArray(d.embedding))) throw new Error("embedding server gave no embedding for each text");
    return data.map((d) => new Float32Array(d.embedding!));
  }
}

const NONE: EmbedClient = { embed: () => Promise.reject(new Error("no embedding server")) };

/** The embed server when one is set, else Ollama, else none: a store then finds by words at once. */
export function embedClient(paths: { embedUrl?: string; embedKey?: string; ollamaUrl: string }, timeoutMs?: number): EmbedClient {
  if (paths.embedUrl) return new OpenAIEmbedClient({ baseUrl: paths.embedUrl, key: paths.embedKey, timeoutMs });
  if (paths.ollamaUrl) return new OllamaClient({ baseUrl: paths.ollamaUrl, timeoutMs });
  return NONE;
}
