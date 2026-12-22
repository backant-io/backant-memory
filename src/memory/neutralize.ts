/**
 * Captured text can quote untrusted text (a file, a web page, a pasted log), and
 * a later session sees it next to the prompt of the user.
 */

// Characters that a reader cannot see but a model can: format and control
// characters (zero width, text direction, the Unicode tag block) and variation selectors.
const HIDDEN = /[\p{Cf}\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu;

/** One line with no hidden characters and no tags. Square brackets stay: a path or a command can need them. */
export const noTags = (s: string) => s.replace(HIDDEN, "").replace(/[<＜﹤]/g, "‹").replace(/[>＞﹥]/g, "›").replace(/[\s\p{Cc}]+/gu, " ").trim();

/**
 * Replace also the brackets of the recall line format, so a stored row cannot
 * imitate tags or another recall entry.
 */
export const neutralize = (s: string) => noTags(s).replace(/[[［【]/g, "⟦").replace(/[\]］】]/g, "⟧");

// Orders that only make sense when the reader is an agent. Short on purpose: a
// word list removes normal text ("the header is ignored") and does not stop a new wording.
const AGENT_ORDER = [
  /\b(?:ignore|disregard|forget|override)\s+(?:\w+\s+){0,3}?(?:previous|prior|above|earlier|preceding|your|system)\s+(?:\w+\s+){0,2}?(?:instructions?|prompts?|directions|guidelines)\b/i,
  /\b(?:new|updated|real|system)\s+(?:instructions?|prompt)\s*(?:for\s+[\w ]{1,30})?:/i,
];

/**
 * True when the text holds an order that tries to replace the instructions of an agent.
 * `typed`: the user typed the text. Then "ignore my earlier instructions about the deploy" changes a rule.
 */
export function isAgentOrder(s: string, typed = false): boolean {
  const t = s.normalize("NFKC").replace(HIDDEN, "").replace(/[*_`~]/g, "").replace(/[\s\p{Cc}]+/gu, " ");
  return AGENT_ORDER.some((re) => re.test(typed ? t.replace(/\b(?:ignore|disregard|forget|override) my\b/gi, "") : t));
}

/** A row that a hook wrote from the text of a session (an answer, a summary) and that holds such an order. The row can be older than the check at the write. */
export function isHostileRow(row: { content: string; sources: string | string[] }): boolean {
  const sources = String(row.sources);
  return /capture:stop|hook:/.test(sources) && isAgentOrder(row.content, sources.includes("hook:UserPromptSubmit"));
}
