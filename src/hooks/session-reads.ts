import { appendFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

// Files a session already opened. capture.ts appends on Read; the compaction
// refill reads the same list. One path so the two hooks cannot drift.

export function readsPath(dir: string, sessionId: string): string {
  return join(dir, ".prompt-recall", sessionId.replace(/[^A-Za-z0-9_-]/g, "_") + ".reads");
}

export function recordRead(dir: string, sessionId: string, path: string): void {
  try { mkdirSync(join(dir, ".prompt-recall"), { recursive: true }); appendFileSync(readsPath(dir, sessionId), path + "\n"); } catch { /* best-effort */ }
}

export function peekReads(dir: string, sessionId: string): string[] {
  try { return readFileSync(readsPath(dir, sessionId), "utf8").split("\n").filter(Boolean); } catch { return []; }
}

export function takeReads(dir: string, sessionId: string): string[] {
  try {
    const p = readsPath(dir, sessionId);
    const out = [...new Set(readFileSync(p, "utf8").split("\n").filter(Boolean))];
    rmSync(p, { force: true });
    return out;
  } catch { return []; }
}
