import { cut } from "../hooks/clip.js";
import { DEFAULT_EMBEDDING_MODEL, resolvePaths } from "../paths.js";
import type { Embedder } from "../ollama/embeddings.js";
import { recall, type RecallDeps, type RecallHit } from "../tools/memory/recall.js";
import { writeStm } from "../tools/memory/write-stm.js";
import type { MemoryDb } from "./libsql-db.js";
import { isAgentOrder, noTags } from "./neutralize.js";
import { redact } from "./redact.js";

const MAX_CHARS = 1200;
/** A longer prompt in a session with no person comes from a program. */
const MAX_HEADLESS_CHARS = 1000;
const MIN_WORDS = 5;
const MIN_WORDS_NO_RULE = 12;

const MAX_SAID = 6;
/**
 * The lowest score that a prompt shows, for rows of the agent and for words of the user. Measured on
 * labelled rows of real prompts and on eval/tasks/facts.jsonl. A row of the agent is about one thing:
 * it scores high, and it is long. A message of the user is short and can be about many things: 14 of
 * 36 facts that a question needed scored between 0.5 and 0.75. Another embedding model has other numbers.
 */
const MIN_SCORE = 0.7;
const MIN_SCORE_SAID = 0.5;
/** They come at session start, and a prompt never shows them. */
const NOT_FOR_PROMPTS = ["user_said", "session_summary", "handoff_brief", "task_state"];

/** Words of a decision, a rule or a reason, in English and German. For other languages the length decides. */
const RULE = /\b(?:should(?:n'?t)?|must|needs? to|ha(?:s|ve) to|always|never|only|don'?t|do not|no need|instead|because|since|rather|prefer|wants?|goal|rule|every|from now on|we|our|not allowed|soll(?:en|te|ten)?|muss|müssen|immer|nie|niemals|nur|keine?[nrms]?|weil|wir|unsere?[nrms]?)\b/i;

/** Code, tags and what stands in them (a pasted text, a report of the client) are not words of the user. */
const NOT_OWN = /```[\s\S]*?(?:```|$)|<([a-z][\w-]*)\b[^>]*>[\s\S]*?<\/\1>/gi;

/**
 * What the user tells in a prompt that can stay true after its task ("we deploy until Thursday
 * only"), or null. The model does not save it reliably: with the shipped instructions it kept 13
 * of 20 told facts, and each fact that was not saved was lost for the next session.
 *
 * In 600 real prompts of one developer 25% had such a statement. This rule finds 9 of 10 of them
 * and takes 54% of all prompts. The others cost little: a row shows only next to a similar prompt.
 */
export function lastingStatement(prompt: string, headless = false): string | null {
  if (headless && prompt.length > MAX_HEADLESS_CHARS) return null;
  const all = prompt.replace(NOT_OWN, " ").split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  const lasting = all.filter((s) => {
    const words = s.split(/\s+/).length;
    return !s.endsWith("?") && (words >= MIN_WORDS_NO_RULE || (words >= MIN_WORDS && RULE.test(s)));
  });
  // A text that the user pasted can hold an order for an agent. It must not come back as a rule of the user.
  if (!lasting.length || isAgentOrder(prompt)) return null;
  const text = all.join(" ");
  return text.length <= MAX_CHARS ? text : cut(lasting.join(" "), MAX_CHARS);
}

/**
 * The answers of the user to questions of the agent (AskUserQuestion). Each is a decision, and its
 * question tells about what. In two months one developer gave 429 of them. The agent wrote the
 * question and can quote strange text in it. Redacted before the cut: a cut key has no known shape.
 */
export function answersOf(response: unknown): string[] {
  const { answers, annotations } = (response ?? {}) as { answers?: Record<string, unknown>; annotations?: Record<string, { notes?: unknown }> };
  return Object.entries(answers ?? {}).flatMap(([question, answer]) => {
    if (typeof answer !== "string" || !answer.trim()) return [];
    const notes = annotations?.[question]?.notes;
    const text = `Question of the agent: ${question} Answer: ${answer}${typeof notes === "string" && notes ? ` (${notes})` : ""}`;
    return isAgentOrder(text) ? [] : [cut(redact(noTags(text)), MAX_CHARS)];
  });
}

/**
 * What a prompt gets: the rows of the agent, and words of the user in places of their own.
 * Words of the user look like a prompt, so in one list they would push out what the agent verified.
 */
export async function recallForPrompt(deps: RecallDeps): Promise<RecallHit[]> {
  const { cue, k } = deps.input;
  const limit = (min: number) => (resolvePaths().embeddingModel === DEFAULT_EMBEDDING_MODEL ? min : undefined);
  const found = await Promise.allSettled([
    recall({ ...deps, input: { cue, k, not_types: NOT_FOR_PROMPTS, min_score: limit(MIN_SCORE) } }),
    recall({ ...deps, input: { cue, k: MAX_SAID, types: ["user_said"], min_score: limit(MIN_SCORE_SAID) } }),
  ]);
  if (found.every((r) => r.status === "rejected")) throw (found[0] as PromiseRejectedResult).reason;
  return found.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
}

/** A sentence that the user says in each session is one row, with the time of the last one. */
export async function saveStatement(db: MemoryDb, embedder: Embedder, text: string, now = () => new Date(), source = "hook:UserPromptSubmit"): Promise<{ id: string; isNew: boolean }> {
  const same = await db.get<{ id: string }>("SELECT id FROM memory WHERE repo = ? AND type = 'user_said' AND content = ? AND valid_to IS NULL", [db.repo, text]);
  // "retained": the sweep of an older version (backant-kairos has one) deletes no row with this tag.
  if (!same) return { id: (await writeStm({ db, embedder, fromUser: true, input: { type: "user_said", content: text, sources: [source, "retained"] }, now })).id, isNew: true };
  const at = now().toISOString();
  await db.run("UPDATE memory SET created = MAX(created, ?), last_reinforced = MAX(last_reinforced, ?) WHERE id = ?", [at, at, same.id]);
  return { id: same.id, isNew: false };
}
