import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

export interface ResolvedPaths {
  home: string;          // BACKANT_MEMORY_HOME, default ~/.claude/kairos (shared with kairos, spec D4)
  dbDir: string;         // <home>/memory
  port: number;          // BACKANT_MEMORY_PORT, default 41414
  tokenPath: string;     // <home>/memory/.backant-memory-token
  ollamaUrl: string;     // BACKANT_MEMORY_OLLAMA_URL ?? KAIROS_OLLAMA_URL ?? http://127.0.0.1:11434
  embeddingModel: string;// BACKANT_MEMORY_EMBEDDING_MODEL ?? KAIROS_EMBEDDING_MODEL ?? qwen3-embedding:0.6b
  embedUrl?: string;     // BACKANT_MEMORY_EMBED_URL: a server in the OpenAI format, in place of Ollama
  embedKey?: string;     // BACKANT_MEMORY_EMBED_KEY: its key, sent only as Authorization: Bearer
}

/**
 * The node that the hooks and the service start with. process.execPath is the real file, and
 * with Homebrew that is `Cellar/node/<version>/bin/node`: the next upgrade deletes it, and then
 * no hook and no service starts. So take the link in PATH that leads to the same file.
 */
export function nodePath(path = process.env.PATH ?? "", exec = process.execPath): string {
  for (const dir of path.split(delimiter)) {
    try {
      if (isAbsolute(dir) && realpathSync(join(dir, "node")) === realpathSync(exec)) return join(dir, "node");
    } catch { /* no node here */ }
  }
  return exec;
}

export const DEFAULT_EMBEDDING_MODEL = "qwen3-embedding:0.6b";

/** Where Claude Code keeps its files. CLAUDE_CONFIG_DIR moves all of them, .claude.json too. */
export function claudePaths(dir = process.env.CLAUDE_CONFIG_DIR): { dir: string; json: string } {
  return dir ? { dir, json: join(dir, ".claude.json") } : { dir: join(homedir(), ".claude"), json: join(homedir(), ".claude.json") };
}

export const defaultHome = () => join(homedir(), ".claude/kairos");

export function resolvePaths(env: NodeJS.ProcessEnv = process.env): ResolvedPaths {
  const home = env.BACKANT_MEMORY_HOME || defaultHome();
  const dbDir = join(home, "memory");
  return {
    home,
    dbDir,
    port: Number(env.BACKANT_MEMORY_PORT ?? 41414),
    tokenPath: join(dbDir, ".backant-memory-token"),
    ollamaUrl: env.BACKANT_MEMORY_OLLAMA_URL ?? env.KAIROS_OLLAMA_URL ?? "http://127.0.0.1:11434",
    embeddingModel: env.BACKANT_MEMORY_EMBEDDING_MODEL ?? env.KAIROS_EMBEDDING_MODEL ?? DEFAULT_EMBEDDING_MODEL,
    embedUrl: env.BACKANT_MEMORY_EMBED_URL || undefined,
    embedKey: env.BACKANT_MEMORY_EMBED_KEY || undefined,
  };
}
