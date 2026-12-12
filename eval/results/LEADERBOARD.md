# Leaderboard (kept by the integrator track)

Protocol: eval/cloud/GOAL.md. DEV = eval/tasks/public-dev.jsonl, TEST (sealed) = eval/tasks/public-test.jsonl.

## Runner (do not mix numbers across rows with different agents/models/judges)

| Field | Value |
|---|---|
| EVAL_AGENT | grok |
| EVAL_MODEL | grok-4.7-medium-fast |
| JUDGE_AGENT | grok |
| JUDGE_MODEL | grok-4.7-high |
| Notes | Grok discards `UserPromptSubmit` `additionalContext`; the harness runs the arm's recall hooks and prepends their context to the prompt so injection is still measured. `native` is skipped under EVAL_AGENT=grok (Claude Code auto-memory). Stop/PostToolUse hooks are loaded from the arm's `GROK_HOME` (`grok inspect`, CLI 1.0.106) and run inside `grok -p` only after sign-in. A `{"type":"error"}` result is a failed run. Read-only arms use `dontAsk` and disallow write, search_replace, and image tools (`Edit` and `GenerateVideo` name no tool). |

## Tracks

Not started (2026-12-12). `XAI_API_KEY` is unset. The eval CLI is installed on the orchestrator (1.0.106) and exits before any hook runs when the key is missing. The environment `memory-hillclimb` has no finished build, so a new machine boots the default image and `install.sh deps` exits without the key. No agent ids yet. Save-and-find canaries and the two DEV tasks are not run.

## Current best

Start point (branch memory-value-eval, 2026-12-11, private repos, 1 run, Claude Code / Anthropic — **not comparable** to the grok runner above): capture hook with files read + map wording. Whole run -14% tokens, -9% time vs no memory; first task -8%, later passes -19% / -18%; correctness 21/36 vs 18/36. Not yet measured on the public DEV set with EVAL_AGENT=grok.

## Competitor ranking

Not yet measured on the public DEV set with the grok runner.

## Open ideas

- Short area map (2-4 files with roles), not a long file list.
- Dedupe captures of the same area.
- Line-level staleness instead of file-level.
- Confirm Grok hook injection path (harness prepend vs native additionalContext if Grok gains it).
