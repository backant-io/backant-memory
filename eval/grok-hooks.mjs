// Headless runs of the eval agent do not deliver SessionStart stdout to the model.
// A chain is one session: the digest belongs on the first step only, and later
// steps see it because they resume that session. One-shot runs stay without it
// (per-prompt recall is the headless path).

/** True only for the first step of a chain (a new session, not a resume). */
export function shouldInjectSessionStart(chain) {
  return !!chain && !chain.resume;
}

/**
 * Text a SessionStart hook contributes.
 * Plain stdout is the digest Claude Code injects.
 * A JSON reply contributes only systemMessage or additionalContext.
 * Other JSON is dropped so a hook envelope is not pasted into the prompt.
 */
export function sessionStartText(stdout) {
  const raw = String(stdout ?? "").trim();
  if (!raw) return "";
  if (raw.startsWith("{")) {
    try {
      const j = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
      const ctx = j?.systemMessage ?? j?.hookSpecificOutput?.additionalContext ?? j?.additionalContext;
      return ctx ? String(ctx).trim() : "";
    } catch {
      return "";
    }
  }
  return raw;
}
