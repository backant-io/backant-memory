import { describe, it, expect, afterEach } from "vitest";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { OpenAIEmbedClient, embedClient, MAX_EMBED_CHARS } from "../../src/ollama/openai.js";
import { OllamaClient } from "../../src/ollama/client.js";
import { Embedder } from "../../src/ollama/embeddings.js";

const KEY = "k-secret-made-up-for-the-test";
let server: Server | undefined;
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

type Seen = { url?: string; auth?: string; body: { model: string; input: string[] } };
async function standIn(answer: (seen: Seen) => { status: number; body: string }): Promise<{ base: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  server = createServer((req: IncomingMessage, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const s = { url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) };
      seen.push(s);
      const a = answer(s);
      res.writeHead(a.status, { "content-type": "application/json" }).end(a.body);
    });
  }).listen(0, "127.0.0.1");
  await new Promise((r) => server!.once("listening", r));
  return { base: `http://127.0.0.1:${(server!.address() as AddressInfo).port}/v1`, seen };
}
const vectors = (s: Seen) => ({ status: 200, body: JSON.stringify({ data: s.body.input.map((_, i) => ({ index: i, embedding: [i, 0.5] })) }) });

describe("OpenAIEmbedClient", () => {
  it("sends one POST to <url>/embeddings with the model, the texts and the key only in the header", async () => {
    const { base, seen } = await standIn(vectors);
    const client = new OpenAIEmbedClient({ baseUrl: base, key: KEY });
    const out = await client.embedMany("qwen3-embedding:0.6b", ["a", "b"]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("/v1/embeddings");
    expect(seen[0]!.auth).toBe(`Bearer ${KEY}`);
    expect(seen[0]!.body).toEqual({ model: "qwen3-embedding:0.6b", input: ["a", "b"] });
    expect(out.map((v) => Array.from(v))).toEqual([[0, 0.5], [1, 0.5]]);
    expect(Array.from(await client.embed({ model: "m", input: "c" }))).toEqual([0, 0.5]);
  });

  it("takes an address with slashes at its end, and needs no time for an address of many slashes (no regular expression that can run for long)", async () => {
    const { base, seen } = await standIn(vectors);
    await new OpenAIEmbedClient({ baseUrl: `${base}///` }).embed({ model: "m", input: "a" });
    expect(seen[0]!.url).toBe("/v1/embeddings");
    const start = performance.now();
    new OpenAIEmbedClient({ baseUrl: `http://x${"/".repeat(100_000)}y` });
    expect(performance.now() - start).toBeLessThan(100);
  });

  it("cuts long text, because the server refuses more than 4,095 tokens", async () => {
    const { base, seen } = await standIn(vectors);
    await new OpenAIEmbedClient({ baseUrl: base }).embed({ model: "m", input: "x".repeat(50_000) });
    expect(seen[0]!.body.input[0]!.length).toBe(MAX_EMBED_CHARS);
    expect(MAX_EMBED_CHARS).toBe(10_000);
  });

  it("sends at most 20 texts in one request", async () => {
    const { base, seen } = await standIn(vectors);
    const embedder = new Embedder({ client: new OpenAIEmbedClient({ baseUrl: base }), model: "m" });
    const out = await embedder.embedBatch(Array.from({ length: 45 }, (_, i) => `t${i}`));
    expect(seen.map((s) => s.body.input.length)).toEqual([20, 20, 5]);
    expect(out).toHaveLength(45);
  });

  it("error hides the key", async () => {
    const { base } = await standIn(() => ({ status: 401, body: `{"error":"bad key ${KEY}"}` }));
    const err = await new OpenAIEmbedClient({ baseUrl: base, key: KEY }).embed({ model: "m", input: "a" }).catch((e: Error) => e);
    expect((err as Error).message).toBe("embedding server answered 401");
    expect(String((err as Error).stack)).not.toContain(KEY);
  });
});

describe("embedClient", () => {
  it("picks the client from the settings: the embed server, else Ollama, else none that fails at once", async () => {
    expect(embedClient({ embedUrl: "https://models.example.com/v1", embedKey: KEY, ollamaUrl: "http://127.0.0.1:11434" })).toBeInstanceOf(OpenAIEmbedClient);
    expect(embedClient({ ollamaUrl: "http://127.0.0.1:11434" })).toBeInstanceOf(OllamaClient);
    const none = embedClient({ ollamaUrl: "" });
    const t0 = Date.now();
    await expect(none.embed({ model: "m", input: "a" })).rejects.toThrow("no embedding server");
    expect(Date.now() - t0).toBeLessThan(50);
  });
});
