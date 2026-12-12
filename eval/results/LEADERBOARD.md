# Leaderboard (kept by the integrator track)

Protocol: eval/cloud/GOAL.md. DEV = eval/tasks/public-dev.jsonl, TEST (sealed) = eval/tasks/public-test.jsonl.

## Current best

Start point (branch memory-value-eval, 2026-12-11, private repos, 1 run): capture hook with files read + map wording. Whole run -14% tokens, -9% time vs no memory; first task -8%, later passes -19% / -18%; correctness 21/36 vs 18/36. Not yet measured on the public DEV set.

## Competitor ranking

Not yet measured on the public DEV set.

## Open ideas

- Short area map (2-4 files with roles), not a long file list.
- Dedupe captures of the same area.
- Line-level staleness instead of file-level.
