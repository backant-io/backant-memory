import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ensureEmbeddings } from "../../src/ollama/health.js";

// WHY: up to 0.4.1 no code downloaded the model. A new user had Ollama with no model,
// each save failed with a 404, and doctor showed only green lines.
const MODEL = "test-embed:1";
let server: Server;
afterEach(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));

async function ollama(pull: string[]): Promise<{ url: string; pulls: () => number }> {
  let models: string[] = [], pulls = 0;
  server = createServer((req, res) => {
    if (req.url === "/api/tags") return void res.end(JSON.stringify({ models: models.map((name) => ({ name })) }));
    pulls++;
    if (pull.some((l) => l.includes("success"))) models = [MODEL];
    res.end(pull.join("\n") + "\n");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, pulls: () => pulls };
}

describe("ensureEmbeddings", () => {
  it("downloads the model of a new user one time and shows the progress", async () => {
    const o = await ollama(['{"status":"pulling"}', '{"status":"pulling","completed":250000000,"total":500000000}', '{"status":"pulling","completed":260000000,"total":500000000}', '{"status":"success"}']);
    const log = vi.fn();
    expect(await ensureEmbeddings({ url: o.url, model: MODEL, log })).toEqual({ status: "already_running" });
    expect(log.mock.calls.flat()).toEqual([`downloading ${MODEL} (500 MB): 50%`]);
    await ensureEmbeddings({ url: o.url, model: MODEL, log });
    expect(o.pulls()).toBe(1);
  });

  it("says why a download failed", async () => {
    const o = await ollama(['{"error":"no space left on device"}']);
    const r = await ensureEmbeddings({ url: o.url, model: MODEL });
    expect(r.status).toBe("failed");
    expect(r.reason).toContain(MODEL);
    expect(r.reason).toMatch(/no space left|not found after pull/);
  });

  it("starts no container for an address that the user gives", async () => {
    // WHY: a container on the default port cannot serve another address.
    const o = await ollama([]);
    await new Promise<void>((r) => server.close(() => r()));
    const ensureDockerAvailable = vi.fn(async () => true);
    const r = await ensureEmbeddings({ url: o.url, model: MODEL, ensureDockerAvailable });
    expect(r).toEqual({ status: "failed", reason: `Ollama does not answer at ${o.url}` });
    expect(ensureDockerAvailable).not.toHaveBeenCalled();
  });
});
