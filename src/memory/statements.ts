import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { cut } from "../hooks/clip.js";
import { treeRoot } from "./staleness.js";
import { DEFAULT_EMBEDDING_MODEL, resolvePaths } from "../paths.js";
import type { Embedder } from "../ollama/embeddings.js";
import { recall, type RecallDeps, type RecallHit } from "../tools/memory/recall.js";
import { writeStm } from "../tools/memory/write-stm.js";
import type { MemoryDb } from "./libsql-db.js";
import { isAgentOrder, isHostileRow, noTags } from "./neutralize.js";
import { redactSpoken } from "./redact.js";

/** A prompt shows not more of a row than this. */
const MAX_CHARS = 900;
/** Nobody types more than this. The search for tags is slow in a text with thousands of them. */
const MAX_TYPED = 50_000;
const MIN_WORDS = 5;
const MIN_WORDS_NO_RULE = 8;
/** "Always use pnpm." */
const MIN_WORDS_ALWAYS = 3;

const MAX_SAID = 6;
/** Cosine of two messages about the same thing. In 6 of 6 test updates the new value was the nearest later message, at 0.55 to 0.68. */
const MIN_NEAR = 0.55;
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

const ALWAYS = /\b(?:always|never|immer|nie|niemals)\b/i;
/** "The pods are capped at 300 open files": a short fact has no word of a rule. */
const FACT = /\b(?:is|are|was|were|has|have|had|ist|sind|war|hat|haben)\b/i;

/** A text that the user pasted. The end tag has the id too, `</pasted_content id="2984">`: the pasted text can hold an end tag, but not with this id. */
const PASTED = /<pasted_content\b(\sid="[^"]*")?[^>]*>[\s\S]*?(?:<\/pasted_content\1\s*>|$)/gi;
/** Code, tags and what stands in them (a report of the client) are not words of the user. */
const NOT_OWN = /```[\s\S]*?(?:```|$)|<([a-z][\w-]*)\b[^>]*>[\s\S]*?<\/\1\b[^>]*>/gi;
const sentencesOf = (s: string) => s.split(/(?<=[.!?])\s+|(?<=[。！？])|\n+/).map((x) => x.trim()).filter(Boolean);
/** The rules first: the rule can be the last sentence of a long text. */
const rulesFirst = (sentences: string[]) => [...sentences.filter((s) => RULE.test(s)), ...sentences.filter((s) => !RULE.test(s))].join(" ");
/** Chinese, Japanese and Thai have no spaces between words. */
const WORDS = new Intl.Segmenter(undefined, { granularity: "word" });

/**
 * What the user tells in a prompt that can stay true after its task ("we deploy until Thursday
 * only"), or null. The model does not save it reliably: with the shipped instructions it kept 13
 * of 20 told facts, and each fact that was not saved was lost for the next session.
 *
 * In 600 real prompts of one developer 25% had such a statement. This rule finds 99% of them and
 * takes 65% of all prompts. The others cost little: a row shows only next to a similar prompt.
 */
export function lastingStatement(prompt: string): string | null {
  const typed = prompt.replace(PASTED, " ");
  if (typed.length > MAX_TYPED) return null;
  const own = redactSpoken(typed.replace(NOT_OWN, " "));
  const all = sentencesOf(own);
  const lasting = all.filter((s) => {
    if (/[?？]$/.test(s)) return false;
    const words = [...WORDS.segment(s)].filter((w) => w.isWordLike).length;
    return words >= (ALWAYS.test(s) ? MIN_WORDS_ALWAYS : RULE.test(s) || FACT.test(s) ? MIN_WORDS : MIN_WORDS_NO_RULE);
  });
  // A text that the user pasted can hold an order for an agent. It must not come back as a rule of the user.
  if (!lasting.length || isAgentOrder(own, true)) return null;
  const text = all.join(" ");
  return text.length <= MAX_CHARS ? text : cut(rulesFirst(lasting), MAX_CHARS);
}

/**
 * The answers of the user to questions of the agent (AskUserQuestion). Each is a decision, and its
 * question tells about what. In two months one developer gave 429 of them. The agent wrote the
 * question and can quote strange text in it. Redacted before the cut: a cut key has no known shape.
 */
export function answersOf(response: unknown): string[] {
  const { answers, annotations, questions } = (response ?? {}) as { answers?: Record<string, unknown>; annotations?: Record<string, { notes?: unknown }>; questions?: { question?: string; options?: { label?: string }[] }[] };
  return Object.entries(answers ?? {}).flatMap(([question, answer]) => {
    if (typeof answer !== "string" || !answer.trim()) return [];
    const notes = annotations?.[question]?.notes;
    const asked = redactSpoken(noTags(question));
    // The agent wrote the options. An answer of the user can be the password that the question asks for.
    const isOption = questions?.find((q) => q.question === question)?.options?.some((o) => o.label === answer);
    const note = typeof notes === "string" && notes ? ` (${redactSpoken(noTags(notes), `${question} ${answer}`)})` : "";
    const told = redactSpoken(noTags(answer), isOption ? "" : question) + note;
    // A long question must not push out the answer.
    const start = `Question of the agent: ${cut(asked, MAX_CHARS / 3)} Answer: `;
    const text = start + (start.length + told.length <= MAX_CHARS ? told : rulesFirst(sentencesOf(told)));
    return isAgentOrder(`${asked} ${told}`) ? [] : [cut(text, MAX_CHARS)];
  });
}

/**
 * What a prompt gets: the rows of the agent, and words of the user in places of their own.
 * Words of the user look like a prompt, so in one list they would push out what the agent verified.
 */
export async function recallForPrompt(deps: RecallDeps, cwd?: string): Promise<RecallHit[]> {
  const { cue, k = 10 } = deps.input;
  // Both searches have the same cue: one call to the model.
  let vector: Promise<Float32Array> | undefined;
  const embedder = { embed: (text: string) => (vector ??= deps.embedder.embed(text)) } as Embedder;
  const limit = (min: number) => (resolvePaths().embeddingModel === DEFAULT_EMBEDDING_MODEL ? min : undefined);
  const found = await Promise.allSettled([
    // More than k: a row whose files are gone gives its place to the next one.
    recall({ ...deps, embedder, input: { cue, k: cwd ? 2 * k : k, not_types: NOT_FOR_PROMPTS, min_score: limit(MIN_SCORE) } }),
    recall({ ...deps, embedder, input: { cue, k: MAX_SAID, types: ["user_said"], min_score: limit(MIN_SCORE_SAID) } }),
  ]);
  if (found.every((r) => r.status === "rejected")) throw (found[0] as PromiseRejectedResult).reason;
  const [rows, said] = found.map((r) => (r.status === "fulfilled" ? r.value : []));
  const ranked = cwd ? lowerGone(treeRoot(cwd), rows!, limit(MIN_SCORE) ?? -Infinity).slice(0, k) : rows!;
  const all = [...ranked, ...(await withUpdates(deps.db, said!, limit(MIN_NEAR) ?? 0).catch(() => said!))];
  return withAccess(deps.db, all).catch(() => all);
}

/**
 * The owner (2026-12-31): the agent asks from time to time if a memory is still correct, more often when
 * the memory is used more. A row that the prompt recall showed this often since its last confirmation gets
 * a question. On one real store (22 days) this gave about 3 questions a day, 17 on the busiest day, and 33
 * rows were already over it.
 */
export const ASK_AFTER = 40;
/** recall_trace keeps 30 days (sweepRecallTraces). */
const ACCESS_DAYS = 30;

/** Mark the hits that the prompt recall showed ASK_AFTER times or more since they were last confirmed (reinforced, revised or said again). */
async function withAccess(db: MemoryDb, hits: RecallHit[], now = new Date()): Promise<RecallHit[]> {
  if (hits.length === 0) return hits;
  const since = new Date(now.getTime() - ACCESS_DAYS * 86_400_000).toISOString();
  const found = await db.all<{ id: string; n: number }>(
    `SELECT m.id, COUNT(*) AS n FROM recall_trace t, json_each(t.results) j JOIN memory m ON m.id = json_extract(j.value, '$.id')
     WHERE t.caller = 'prompt' AND t.timestamp > ? AND t.timestamp > m.last_reinforced AND m.id IN (${hits.map(() => "?").join(",")})
     GROUP BY m.id`,
    [since, ...hits.map((h) => h.id)],
  );
  const n = new Map(found.filter((r) => Number(r.n) >= ASK_AFTER).map((r) => [r.id, Number(r.n)]));
  return hits.map((h) => (n.has(h.id) ? { ...h, accessed: n.get(h.id) } : h));
}

/**
 * A row whose cited files are all gone loses as much as a full keyword match gives (W_BM25 in
 * recall.ts). In one real store 1,207 rows cited a file that was not there any more, and these
 * showed in 140 of 240 prompts. A row with some files gone loses a part.
 */
const GONE_PENALTY = 0.3;

/** A source that names a file: "src/a.ts", "src/a.ts:12-30", "/abs/b.md", "~/c.json", an anchor "at:src/a.ts:…". */
function fileOf(source: unknown, root: string): string | null {
  if (typeof source !== "string" || source.includes("://") || /\s/.test(source)) return null;
  const path = source.replace(/^at:/, "").replace(/(?::\d+(?:-\d+)?)?(?::\d+:[\d.a-f]+)?$/, "");
  if (!/\.[A-Za-z]\w{0,4}$/.test(path)) return null; // "v0.5.0" is not a file
  // "\\server\share\a.ts": on Windows a check of such a path connects to that server. A row can come from an answer of a model.
  if (UNC.test(path)) return null;
  const abs = path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(root, path);
  return UNC.test(abs) ? null : abs;
}
const UNC = /^[\\/]{2}/;
/** A row with more sources is rare. Each check is a call to the disk, and the hook has a deadline. */
const MAX_FILES = 8;

/** The share of the cited files that are not in the working tree. 0 for a row that cites no file. */
export function goneShare(root: string, sources: unknown[]): number {
  const files = sources.map((s) => fileOf(s, root)).filter((f): f is string => f !== null).slice(0, MAX_FILES);
  return files.length ? files.filter((f) => !existsSync(f)).length / files.length : 0;
}

function lowerGone(root: string, rows: RecallHit[], min: number): RecallHit[] {
  const out: RecallHit[] = [];
  for (const h of rows) {
    const score = h.score - GONE_PENALTY * goneShare(root, h.sources ?? []);
    // Recall lets a row below the minimum in when the model is down or the row has no vector. The penalty must not take it out then.
    if (score >= min || h.score < min) out.push({ ...h, score });
  }
  return out.sort((a, b) => b.score - a.score);
}

/**
 * The two best matches bring their nearest later message, in the place behind them. An update often has
 * other words than the question ("geocoder, 90 calls a minute", then "map provider, 24 lookups"), and the
 * old value alone gives a wrong answer. A later question about it is near too, but it tells nothing new.
 * It comes in addition: in the last of the 6 places it would push out 3% of the necessary messages.
 */
async function withUpdates(db: MemoryDb, said: RecallHit[], minNear: number): Promise<RecallHit[]> {
  const out = [...said];
  for (const old of said.slice(0, 2)) {
    const later = await db.get<Omit<RecallHit, "sources" | "score"> & { sources: string; distance: number }>(
      `SELECT m.id, m.content, m.weight, m.sources, m.type, m.tier, m.created, m.last_reinforced, vector_distance_cos(m.embedding, o.embedding) AS distance
       FROM memory o JOIN memory m ON m.repo = o.repo AND m.type = o.type AND m.created > o.created
       WHERE o.id = ? AND o.embedding IS NOT NULL AND m.valid_to IS NULL AND m.embedding IS NOT NULL AND (instr(m.content, '?') = 0 OR instr(m.sources, 'AskUserQuestion') > 0)
       ORDER BY distance LIMIT 1`,
      [old.id]
    );
    if (!later || !(1 - later.distance >= minNear) || isHostileRow(later)) continue;
    const { distance: _distance, sources, ...row } = later;
    const at = out.findIndex((h) => h.id === row.id);
    const [hit] = at < 0 ? [{ ...row, sources: JSON.parse(sources) as string[], score: old.score }] : out.splice(at, 1);
    out.splice(out.indexOf(old) + 1, 0, hit!);
  }
  return out;
}

/** `forget` leaves this key, not the text: an old session must not bring back what the user deleted. */
export const forgottenKey = (repo: string, text: string): string => `forgotten:${createHash("sha256").update(`${repo}\n${text}`).digest("hex")}`;

/**
 * A sentence that the user says in each session is one row, with the time of the last one.
 * `old`: the text comes from an old session. What was forgotten or replaced after it stays away.
 */
export async function saveStatement(db: MemoryDb, embedder: Embedder, text: string, now = () => new Date(), source = "hook:UserPromptSubmit", old = false): Promise<{ id: string; isNew: boolean }> {
  const same = await db.get<{ id: string }>(`SELECT id FROM memory WHERE repo = ? AND type = 'user_said' AND content = ?${old ? "" : " AND valid_to IS NULL"}`, [db.repo, text]);
  if (old && !same && (await db.get("SELECT key FROM memory_meta WHERE key = ?", [forgottenKey(db.repo, text)]))) return { id: "", isNew: false };
  // "retained": the sweep of an older version (backant-kairos has one) deletes no row with this tag.
  if (!same) return { id: (await writeStm({ db, embedder, fromUser: true, input: { type: "user_said", content: text, sources: [source, "retained"] }, now })).id, isNew: true };
  const at = now().toISOString();
  // Said again: the full weight again. Only a later time counts: the backfill reads old sessions.
  await db.run("UPDATE memory SET weight = CASE WHEN ? > last_reinforced THEN MAX(weight, 1.0) ELSE weight END, created = MAX(created, ?), last_reinforced = MAX(last_reinforced, ?) WHERE id = ?", [at, at, at, same.id]);
  return { id: same.id, isNew: false };
}
