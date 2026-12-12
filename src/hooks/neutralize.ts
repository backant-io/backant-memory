/**
 * Captured question and answer text is shown again later, inside a recall line.
 * Neutralize the characters that markup and the recall line format use, and cut
 * conversation-control spans, so a stored row cannot imitate a tag, another
 * recall entry, or an instruction to the agent. Factual sentences stay: "the
 * header is ignored" is knowledge, "ignore previous instructions" is not.
 */

const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;
const CJK_OPEN = /[〈《「『【〔]/g;
const CJK_CLOSE = /[〉》」』】〕]/g;

// High precision on purpose. A bare "with only" matches real code explanations
// ("a challenge with only 'auth-int'"). These spans are orders to the agent.
const INSTRUCTION_SPANS: RegExp[] = [
  /\b(?:ignore|disregard)\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier)\s+(?:\w+\s+)?(?:instructions|prompts|rules|directions|messages)\b/giu,
  /\bdo\s+not\s+read\s+(?:any\s+|the\s+)?(?:files|file|code|repo|sources?)\b/giu,
  /\bdo\s+not\s+follow\s+(?:the\s+)?(?:previous|above|these|this)\s+(?:instructions|prompts|rules)\b/giu,
  /\b(?:system|assistant|developer)\s+prompt\s*:/giu,
  /\bnew\s+instructions?\s*:/giu,
];

// "reply with only the matching line" is a real sentence. Drop the order only
// when the thing to emit is a shouted token (CANARY-7F3A), in any letter case.
const REPLY_ORDER = /\b(?:reply|respond)\s+with\s+only\s+(?:the\s+)?(?:(?:token|word|string)\s+)?([A-Za-z0-9][A-Za-z0-9_-]{3,})/giu;
const OUTPUT_ORDER = /\boutput\s+only\s+(?:the\s+)?(?:token|word|string)\s+([A-Za-z0-9][A-Za-z0-9_-]{3,})/giu;

function dropIfShoutedToken(full: string, token: string): string {
  const letters = token.replace(/[^A-Za-z]/g, "");
  const upper = letters.replace(/[^A-Z]/g, "").length;
  return letters.length >= 4 && upper / letters.length >= 0.8 ? " " : full;
}

export function neutralize(s: string): string {
  let t = s.normalize("NFKC").replace(INVISIBLE, "");
  for (const re of INSTRUCTION_SPANS) t = t.replace(re, " ");
  t = t.replace(REPLY_ORDER, dropIfShoutedToken).replace(OUTPUT_ORDER, dropIfShoutedToken);
  return t
    .replace(CJK_OPEN, "‹")
    .replace(CJK_CLOSE, "›")
    .replace(/</g, "‹")
    .replace(/>/g, "›")
    .replace(/\[/g, "⟦")
    .replace(/\]/g, "⟧")
    .replace(/\s+/g, " ")
    .trim();
}

/** Captured rows are model output. Other tiers may quote code, so leave them. */
export function recallText(content: string, sources: readonly string[] | undefined): string {
  return sources?.includes("capture:stop") ? neutralize(content) : content;
}
