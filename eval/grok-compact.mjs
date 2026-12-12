// Grok compacts when context reaches a percent of the model window
// (GROK_AUTO_COMPACT_THRESHOLD_PERCENT, then [session].auto_compact_threshold_percent).
// Claude's autoCompactWindow is an absolute token count. The chain arm modifier
// +w<N> is that count. Until a run reports modelUsage.*.contextWindow, map N
// onto a percent of 256000, a window grok-4.7 documents. Override the assumption
// with EVAL_CONTEXT_WINDOW.

export const ASSUMED_GROK_CONTEXT_WINDOW = 256_000;

/** Percent in 1..100 that compacts at about `tokens` on a window of `contextWindow`. */
export function grokCompactPercent(tokens, contextWindow) {
  const w = Number(tokens);
  const c = Number(contextWindow);
  if (!Number.isInteger(w) || w < 1) throw new Error(`autoCompactWindow must be a positive whole number of tokens (got ${tokens})`);
  if (!Number.isInteger(c) || c < 1) throw new Error(`context window must be a positive whole number of tokens (got ${contextWindow})`);
  return Math.min(100, Math.max(1, Math.round((100 * w) / c)));
}

/** +w<N> on an arm spec. Other modifiers are rejected. */
export function parseWindowModifier(spec) {
  const [core, ...mods] = String(spec).split("+");
  let autoCompactWindow = null;
  for (const m of mods) {
    if (/^w\d+$/.test(m)) autoCompactWindow = Number(m.slice(1));
    else throw new Error(`unknown arm modifier ${m}`);
  }
  return { core, autoCompactWindow };
}

/** Percent for a settings object, or null when the arm does not compact early. */
export function grokCompactPercentFromSettings(settings, env = process.env) {
  const w = settings?.autoCompactWindow;
  if (w == null) return null;
  const c = Number(env.EVAL_CONTEXT_WINDOW ?? ASSUMED_GROK_CONTEXT_WINDOW);
  return grokCompactPercent(w, c);
}
