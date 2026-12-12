/**
 * Keyword form of a recall cue. The embedding and the stored question stay the
 * sentence (word order is the signal those use). FTS ORs every whitespace
 * token, so "how" / "the" / "when" compete with the area terms and a later
 * question about the same code loses to a different area that shares the
 * function words. This keeps identifiers, path hints and their pieces, and
 * drops function words.
 *
 * A short cue with no identifier (the fixed session-start phrases) is returned
 * unchanged: there is nothing to expand, and stripping one "and" would change
 * a path this track does not measure.
 */

const MAX_CUE_CHARS = 600;
const SHORT_CUE_TOKENS = 8;

const STOP = new Set(
  `a an the and or but if in on at to for of with by from as is was are be been being
   it this that these those i you we they he she my your our
   how what when where why which who whom whose
   does do did doing can could would should will just than then so not no nor
   into onto over under about too very also only own same other such there here
   while during before after because until unless per via using use used its
   off out up down again further once each few more most some any both all
   within without across among against between through upon`.split(/\s+/).filter(Boolean)
);

const IDENT_SRC = [
  "`([^`]+)`",
  "(?<![\\w.])(?:[\\w.-]+\\/)+[\\w.-]+\\.[A-Za-z0-9]+",
  "(?<![\\w])--[\\w-]+",
  "(?<![\\w])[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+(?![\\w])",
  "(?<![\\w])[A-Z][a-z]+(?:[A-Z][a-z0-9]+){1,}(?![\\w])",
  "(?<![\\w])[A-Za-z_][\\w]*(?:\\.[\\w]+)+(?![\\w])",
  "(?<![\\w./])[\\w.-]+\\.(?:py|ts|tsx|js|mjs|go|rs|md|json|toml|yml|yaml|rb|java)\\b",
].join("|");

function extractIdents(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(new RegExp(IDENT_SRC, "g"))) {
    const raw = (m[1] ?? m[0]).trim();
    if (raw && !out.includes(raw)) out.push(raw);
  }
  return out;
}

/** SECRET_KEY → secret, key; src/flask/sessions.py → src, flask, sessions, py. */
function splitIdent(tok: string): string[] {
  const parts: string[] = [];
  for (const p of tok.split(/[_\s./:=,'"`]+/)) {
    if (!p) continue;
    const bits = p.match(/[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|\d+/g);
    parts.push(...(bits ?? [p]));
  }
  return parts.map((p) => p.toLowerCase()).filter(Boolean);
}

function edgeStrip(w: string): string {
  return w.replace(/^[`"'. ,;:!?()[\]{}<>]+|[`"'. ,;:!?()[\]{}<>]+$/g, "");
}

export function lexicalCue(cue: string): string {
  const flat = cue.replace(/\s+/g, " ").trim().slice(0, MAX_CUE_CHARS);
  if (!flat) return flat;
  const tokens = flat.split(" ");
  const ids = extractIdents(flat);
  if (tokens.length <= SHORT_CUE_TOKENS && ids.length === 0) return flat;

  const expanded: string[] = [];
  for (const id of ids) {
    for (const part of splitIdent(id)) {
      if (part.length > 1 && !STOP.has(part) && !expanded.includes(part)) expanded.push(part);
    }
  }
  const expandedSet = new Set(expanded);
  const rest: string[] = [];
  const seenWord = new Set<string>();
  for (const raw of tokens) {
    const w = edgeStrip(raw);
    if (!w) continue;
    const low = w.toLowerCase().replace(/[^a-z0-9_]+/g, "");
    if (!low || STOP.has(low)) continue;
    if (low.length <= 2 && !w.includes("_") && w === w.toLowerCase()) continue;
    if (seenWord.has(low) || expandedSet.has(low)) continue;
    seenWord.add(low);
    rest.push(w);
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const piece of [...ids, ...expanded, ...rest].flatMap((w) => w.split(/\s+/))) {
    const key = piece.toLowerCase();
    if (!piece || seen.has(key)) continue;
    seen.add(key);
    out.push(piece);
  }
  return out.join(" ") || flat;
}
