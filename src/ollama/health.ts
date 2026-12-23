import { homedir } from "node:os";
import { join } from "node:path";
import { OllamaClient } from "./client.js";
import { isDockerAvailable } from "../docker/availability.js";
import { ensureOllamaContainer, HOST_PORT, type EnsureResult } from "../docker/ollama-container.js";
import { ensureModelInstalled } from "./model-install.js";

export type HealthStatus =
  | "already_running"
  | "started"
  | "docker_missing"
  | "failed";

export interface HealthOptions {
  client?: OllamaClient;
  ensureDockerAvailable?: () => Promise<boolean>;
  ensureContainer?: (opts: { modelsVolumePath: string }) => Promise<EnsureResult>;
  modelsVolumePath?: string;
  waitIntervalMs?: number;
  maxWaitMs?: number;
}

/** Pure reachability check (no side effects): is the Ollama embedding backend up? */
export async function isMemoryBackendReachable(
  client: OllamaClient = new OllamaClient()
): Promise<boolean> {
  return client.ping();
}

export async function ensureOllamaRunning(
  opts: HealthOptions = {}
): Promise<{ status: HealthStatus; reason?: string }> {
  const client = opts.client ?? new OllamaClient();
  const ensureDocker = opts.ensureDockerAvailable ?? isDockerAvailable;
  const ensureContainer = opts.ensureContainer ?? ((args) => ensureOllamaContainer(args));
  const modelsPath = opts.modelsVolumePath ?? join(homedir(), ".claude/kairos/models");
  const interval = opts.waitIntervalMs ?? 500;
  const maxWait = opts.maxWaitMs ?? 30_000;

  if (await client.ping()) {
    return { status: "already_running" };
  }

  if (!(await ensureDocker())) {
    return {
      status: "docker_missing",
      reason: "Ollama does not answer and Docker is not there to start it. Start Ollama (https://ollama.com), or install Docker, then run `backant-memory install` again.",
    };
  }

  const result = await ensureContainer({ modelsVolumePath: modelsPath });
  if (result.action === "failed") {
    return { status: "failed", reason: result.reason };
  }

  const deadline = Date.now() + maxWait;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, interval));
    if (await client.ping()) return { status: "started" };
  }
  return { status: "failed", reason: "container created/started but Ollama API did not respond in time" };
}

/**
 * Everything that a save needs: Ollama answers and has the embedding model. `install` and
 * the service call this. Without it a new user has Ollama with no model, and each save fails.
 */
export async function ensureEmbeddings(o: {
  url: string;
  model: string;
  log?: (msg: string) => void;
} & Omit<HealthOptions, "client">): Promise<{ status: HealthStatus; reason?: string }> {
  const log = o.log ?? (() => {});
  const client = new OllamaClient({ baseUrl: o.url });
  if (!(await client.ping())) {
    // Docker can only serve the default address. Another address is a server of the user.
    if (!new RegExp(`^http://(?:127\\.0\\.0\\.1|localhost):${HOST_PORT}/?$`).test(o.url)) return { status: "failed", reason: `Ollama does not answer at ${o.url}` };
    log("Ollama does not answer. Trying to start it in Docker (the first time this downloads the image)...");
  }
  const run = await ensureOllamaRunning({ ...o, client });
  if (run.status !== "already_running" && run.status !== "started") return run;
  let shown = -1;
  const model = await ensureModelInstalled({
    client,
    model: o.model,
    onProgress: ({ completed, total }) => {
      const tenth = total ? Math.floor((10 * (completed ?? 0)) / total) : -1;
      if (tenth > shown) log(`downloading ${o.model} (${Math.round(total! / 1e6)} MB): ${(shown = tenth) * 10}%`);
    },
  });
  return model.status === "failed" ? { status: "failed", reason: `the download of ${o.model} failed: ${model.reason}` } : run;
}
