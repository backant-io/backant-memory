import { resolvePaths } from "../paths.js";
import { buildMemoryContext } from "../memory/context.js";
import { FAIL_FAST } from "../memory/libsql-db.js";
import { deriveIdentity } from "../memory/repo-identity.js";
import { Embedder } from "../ollama/embeddings.js";
import { embedClient } from "../ollama/openai.js";
import { isOff } from "./is-entry.js";
import { forgetInjected, promptContext, saveSaid, shouldRecallPrompt } from "./prompt-recall.js";
import { buildDigestForCwd } from "./session-start-recall.js";
import { upsertSessionSummary } from "./session-summary.js";

/**
 * The Claude Code hooks for any other agent harness (first: the AI employees of agent-employee), with a plain
 * JSON input. Each event calls the same functions as the Claude Code hook of that moment:
 *   session-start  SessionStart: the brief and the durable rows. No "Last session": the harness shows its own summaries.
 *   prompt         UserPromptSubmit: the recall; the words are saved only when the input is from the owner.
 *   agent          PreToolUse on the sub agent tool: the recall for its brief; nothing is saved.
 *   session-end    SessionEnd: the summary that the harness gives.
 *   compact        PreCompact: the same, and the rows recalled before may show again.
 */
export const HARNESS_EVENTS = ["session-start", "prompt", "agent", "session-end", "compact"] as const;
export type HarnessEvent = (typeof HARNESS_EVENTS)[number];

export interface HarnessInput {
  session_id?: string;
  cwd?: string;
  /** Names the store when cwd is not a git repository, such as https://employee.local/<name>. */
  origin?: string;
  prompt?: string;
  from_owner?: boolean;
  summary?: string;
  started_at?: string;
}

async function openStore(input: HarnessInput, cwd: string, busy?: typeof FAIL_FAST) {
  const paths = resolvePaths();
  const ctx = await buildMemoryContext({ workspaceCwd: cwd, ...(input.origin && { originUrl: input.origin }), embeddingModel: paths.embeddingModel, forceLocal: true, kairosHome: paths.home, ...(busy && { busy }) });
  return { ctx, embedder: new Embedder({ client: embedClient(paths, 1_000), model: paths.embeddingModel }) };
}

/** The text that Claude Code's hook would put into the context, or "" for none. */
export async function runHarnessHook(event: HarnessEvent, input: HarnessInput): Promise<string> {
  if (!input.session_id) return "";
  const cwd = input.cwd ?? process.cwd();
  // The session belongs to one store: two stores with the same session id keep their own summary and their own shown rows.
  const sessionId = `${deriveIdentity(input.origin ?? null, cwd).repoKey}:${input.session_id}`;
  if (event === "prompt" || event === "agent") {
    const prompt = input.prompt ?? "";
    if (!shouldRecallPrompt(prompt)) return "";
    const agent = event === "agent";
    const saves = !agent && input.from_owner === true && !isOff(process.env.BACKANT_MEMORY_SAID);
    let context = "";
    const said = await promptContext({ project: cwd, cwd, sessionId, prompt, saves, agent, ...(input.origin && { origin: input.origin }) }, { emit: async (c) => { context = c; } });
    // After the recall, as in Claude Code: the search must not find the words of this prompt.
    if (said) await saveSaid(said);
    return context;
  }
  if (event === "session-start") {
    const { ctx, embedder } = await openStore(input, cwd, FAIL_FAST);
    try {
      return await buildDigestForCwd(cwd, { db: ctx.db, embedder }, false, { lastSession: false });
    } finally {
      await ctx.db.close();
    }
  }
  if (event === "compact") forgetInjected(resolvePaths().dbDir, sessionId);
  const summary = input.summary?.trim();
  if (!summary) return "";
  const { ctx, embedder } = await openStore(input, cwd);
  try {
    await upsertSessionSummary({ db: ctx.db, embedder, sessionId, event: event === "compact" ? "PreCompact" : "SessionEnd", content: summary, ...(input.started_at && { startedAt: input.started_at }) });
  } finally {
    await ctx.db.close();
  }
  return "";
}
