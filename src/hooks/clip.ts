/** First n UTF-16 units of s, without half of a surrogate pair (an emoji) at the end:
 *  encodeURIComponent throws on half a pair, and the injected JSON must be valid Unicode. */
export function cut(s: string, n: number): string {
  return s.slice(0, n).replace(/[\uD800-\uDBFF]$/, "");
}

/** cut() with an ellipsis when text was removed. */
export function clip(s: string, n: number): string {
  return s.length > n ? cut(s, n - 1).trimEnd() + "…" : s;
}
