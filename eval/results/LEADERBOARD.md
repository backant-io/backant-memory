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

`XAI_API_KEY` is unset, so `grok -p` exits before hooks run and the two DEV tasks are not run. This orchestrator has no agent ids. `token-overhead` published round 1 (`2e84af4`, merged as #25) with no task numbers: the passes run never started. The environment `memory-hillclimb` has no finished build.

## Save-and-find canaries (empty stores, no model)

| system | result |
|---|---|
| auto | A Stop capture that cited `src/widget.ts` was returned by prompt recall in 234ms, fact in `additionalContext`. A `read_file` event with `path` was not recorded until capture accepted that shape. |
| log | Stop appends the answer to the store file. Session start now prints `{"systemMessage":...}`. Plain `cat` output is dropped. |
| kg | `create_entities` then `search_nodes` found the fact (newline JSON, protocol 2025-03-26) in its own file. |
| basic | `bm_write` then `bm_search` with `project` `main` found the fact. `write_note` / `search_notes` / `read_note` are not tools on `basic-memory@1.1.0`. |
| native | Dropped. No equivalent under this runner. |
| repo | `git status` was unchanged by the canary. |

## Current best

Start point (branch memory-value-eval, 2026-12-11, private repos, 1 run, Claude Code / Anthropic — **not comparable** to the grok runner above): capture hook with files read + map wording. Whole run -14% tokens, -9% time vs no memory; first task -8%, later passes -19% / -18%; correctness 21/36 vs 18/36. Not yet measured on the public DEV set with EVAL_AGENT=grok.

## Competitor ranking

Not yet measured on the public DEV set with the grok runner.

## Open ideas

- Short area map (2-4 files with roles), not a long file list.
- Dedupe captures of the same area.
- Line-level staleness instead of file-level.
- Confirm Grok hook injection path (harness prepend vs native additionalContext if Grok gains it).
- token-overhead: on `auto`, empty-store recall injects 0 tokens; the recall footer (~37 tokens) names tools the arm does not have. Measure a baseline before cutting it.
