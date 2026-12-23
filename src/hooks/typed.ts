import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";

/** The fields of a transcript line that tell what the user typed. */
export interface TranscriptLine {
  type?: string; uuid?: string; cwd?: string; timestamp?: string; entrypoint?: string;
  isMeta?: boolean; isSidechain?: boolean; isCompactSummary?: boolean;
  origin?: { kind?: string };
  message?: { content?: unknown };
  toolUseResult?: unknown;
  attachment?: { type?: string; prompt?: unknown; origin?: { kind?: string } };
}

const textOf = (c: unknown): string => typeof c === "string" ? c
  : Array.isArray(c) ? c.filter((x) => x?.type === "text").map((x) => String(x.text ?? "")).join("\n") : "";

/** The prompt that a line holds, or "". A message that the user typed during a turn is an attachment. */
export function promptOf(l: TranscriptLine): string {
  if (l.isMeta || l.isSidechain || l.isCompactSummary) return "";
  return l.type === "user" ? textOf(l.message?.content) : l.attachment?.type === "queued_command" ? textOf(l.attachment.prompt) : "";
}

/**
 * A person wrote it. The other kinds are a scheduled prompt, a plan that continues by itself, another
 * agent or the end of a task. A version before 2.1.2xx does not write the kind.
 */
export const isTyped = (l: TranscriptLine): boolean => ((l.origin ?? l.attachment?.origin)?.kind ?? "human") === "human";

/** Where to look for the line of a prompt: it can be there already when its hook starts. */
export function nearEnd(transcript: string): number {
  try { return Math.max(0, statSync(transcript).size - 100_000); } catch { return 0; }
}

function readFrom(path: string, from: number): string {
  try {
    const fd = openSync(path, "r");
    try {
      const text = Buffer.alloc(Math.max(0, fstatSync(fd).size - from));
      readSync(fd, text, 0, text.length, from);
      return text.toString("utf8");
    } finally { closeSync(fd); }
  } catch { return ""; }
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
/** This part of a prompt finds its line. */
export const startOf = (prompt: string): string => oneLine(prompt).slice(0, 300);

/**
 * Wait until the transcript has the line of this prompt, and tell if a person typed it. All hooks run at
 * the same time: when another one blocks the prompt, no line comes, and the text must not be saved. The
 * line comes after the slowest hook of the user, so the wait is long.
 */
export async function typedByUser(t: { transcript: string; from: number; start: string }, waitMs = 60_000): Promise<boolean> {
  for (const end = Date.now() + waitMs; ; await new Promise((r) => setTimeout(r, 300))) {
    for (const raw of readFrom(t.transcript, t.from).split("\n")) {
      if (!raw.includes('"user"') && !raw.includes('"queued_command"')) continue;
      let l: TranscriptLine;
      try { l = JSON.parse(raw) as TranscriptLine; } catch { continue; } // cut at the start, or not complete at the end
      if (oneLine(promptOf(l)).includes(t.start)) return isTyped(l);
    }
    if (Date.now() >= end) return false;
  }
}
