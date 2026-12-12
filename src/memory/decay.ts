import type { MemoryTier } from "./types.js";

export function decayFactorForTier(tier: MemoryTier): number {
  return tier === "stm" ? 0.7 : 0.98;
}

export function shouldArchive(tier: MemoryTier, weight: number): boolean {
  if (tier === "ltm") return false;
  return weight < STM_ARCHIVE_CUTOFF;
}

export function decayEdgeFactor(opts: { totalEdges: number }): number {
  return opts.totalEdges > 10_000 ? 0.85 : 0.95;
}

export const STM_ARCHIVE_CUTOFF = 0.1;
export const EDGE_ARCHIVE_CUTOFF_NORMAL = 0.1;
export const EDGE_ARCHIVE_CUTOFF_LARGE = 0.15;
export const DEMOTE_WEIGHT_CAP = 0.5;

/** Newest auto-captures kept for one repo. Older capture rows are archived. */
export const CAPTURE_ROW_CAP = 4;

/**
 * Capture ids to drop so at most `cap` remain. `keepId` (the row just written)
 * is kept even when timestamps tie. Newest `created` wins after that.
 */
export function captureIdsToArchive(
  rows: { id: string; created: string }[],
  cap = CAPTURE_ROW_CAP,
  keepId?: string,
): string[] {
  if (cap < 1 || rows.length <= cap) return [];
  const ranked = [...rows].sort((a, b) => {
    if (keepId) {
      if (a.id === keepId && b.id !== keepId) return -1;
      if (b.id === keepId && a.id !== keepId) return 1;
    }
    if (a.created !== b.created) return a.created < b.created ? 1 : -1;
    return a.id < b.id ? 1 : -1;
  });
  return ranked.slice(cap).map((r) => r.id);
}
