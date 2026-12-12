# hook-latency wins

- 2026-12-12 r1: Read capture hook no longer loads the database driver. PostToolUse p50 81.8→30.3 ms, p95 89.3→36.2 ms (n=30, mock embed). Stop hook return p50 102.1→51.7 ms, p95 117.8→75.6 ms. Recall hooks unchanged (seeded new-cue stdout still 977 bytes). DEV passes not run (`XAI_API_KEY` unset, exit 4) — not a token-protocol win until that run exists.
- 2026-12-12 r2: Prompt recall loads the database driver only after the daemon misses. Warm p50 107.2→62.2 ms, p95 111.8→66.6 ms (n=30, second sample). Cold seeded new-cue p50 138.4→130.5 ms, stdout still 977 bytes. DEV passes still exit 4 (key unset).
