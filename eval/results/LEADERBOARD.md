# Leaderboard (kept by the integrator track)

Protocol: eval/cloud/GOAL.md. DEV = eval/tasks/public-dev.jsonl, TEST (sealed) = eval/tasks/public-test.jsonl.

## Runner (do not mix numbers across rows with different agents/models/judges)

| Field | Value |
|---|---|
| EVAL_AGENT | grok |
| EVAL_MODEL | grok-4.7 |
| EVAL_EFFORT | medium |
| JUDGE_AGENT | grok |
| JUDGE_MODEL | grok-4.7 |
| JUDGE_EFFORT | high |
| Notes | Grok discards `UserPromptSubmit` `additionalContext`; the harness runs the arm's recall hooks and prepends their context to the prompt so injection is still measured. `native` is skipped under EVAL_AGENT=grok (Claude Code auto-memory). Stop/PostToolUse hooks are loaded from the arm's `GROK_HOME` (`grok inspect`, CLI 1.0.106) and run inside `grok -p` only after sign-in. A `{"type":"error"}` result is a failed run. Read-only arms use `dontAsk` and disallow write, search_replace, and image tools (`Edit` and `GenerateVideo` name no tool). A shell command `dontAsk` has not approved cancels the whole run (`flask-1-A` none). From `a50604c`, a PreToolUse hook denies those commands first, so the model continues. `ls`, `git log`, `git show`, and `git grep` still run. `python`, `node`, `mkdir`, `touch`, and `tee` do not. |

## Tracks

`XAI_API_KEY` is set on this environment. The grok CLI (`grok models`) has `grok-4.7`, not `grok-4.7-medium-fast` or `grok-4.7-high`. Effort is `--reasoning-effort` (`low`, `medium`, `high`, `xhigh`). Rows that used the old ids are not comparable to later rows.

Two DEV tasks, one rep, fold A, `none` and `auto`, 2026-12-12, after the key was present. Not a protocol win (two tasks, one rep, no interval). `git status` stayed clean.

| task | arm | ok | tokens | turns | duration_ms | judged |
|---|---|---|---|---|---|---|
| flask-1-A | none | no. A `python3` command was denied under `dontAsk` | 34425 | 4 | 6290 | not graded |
| flask-2-A | none | yes | 48430 | 5 | 9520 | incorrect (0.75) |
| flask-1-A | auto | yes | 30163 | 4 | 10658 | incorrect (0.75) |
| flask-2-A | auto | yes | 50631 | 5 | 10445 | correct | Round 1 (2026-12-12): no track has a whole-run token interval, so nothing was merged for a token or time win. Rebase onto `hillclimb/main` before the next edit. `read_file` / `path` capture is already on main (`69b9d99`).

| track | round 1 | product diff vs main |
|---|---|---|
| token-overhead | not measured (no task numbers) | none (merged #25) |
| area-map | not measured (exit 4) | unmeasured map of 4 files with roles; not merged |
| capture-content | not measured | none; the read_file gap it found is fixed on main |
| capture-filter | not measured; edit reverted | none |
| decay-forgetting | not measured | unmeasured cap of 4 capture rows; not merged |
| hook-latency | r1 Read p50 81.8→30.3 ms. r2 warm recall p50 107.2→62.2 ms, injected text unchanged (977 bytes). Not a token win | not merged |
| injection-wording | not measured | none |
| k-and-length | not measured | unmeasured per-hit budget; not merged |
| long-horizon | not measured | none |
| precompact-capture | not measured | none |
| procedures | not measured | unmeasured Steps line behind a flag; not merged |
| recall-ranking | retrieval probe only (gold stand-ins, not tokens) | none |
| session-start | chain did not run | unmeasured SessionStart prepend on chain step 0; not merged |
| capture-dedupe | not measured (exit 4) | unmeasured in-place update when cited-file Jaccard ≥ 0.5; not merged |
| compaction | not measured | unmeasured refill after a small compact window; not merged |
| query-formulation | not measured. Proxy only: lexical FTS first hit 19/24 vs 16/24 on pass 2, one loss (ripgrep-2-C) | unmeasured `lexicalCue`; not merged |
| relevance-gate | not measured. Offline: cosine ≥ 0.40 and margin ≥ 0.04 injected a cross-area row on 0 of 24 gold cues | unmeasured gate; not merged |
| code-change-tasks | not measured. Separate file `eval/tasks/code-change.jsonl`; shared task sets untouched | not merged |
| competitor-claude-mem | save-and-find canary passed (own dir and port, telemetry off, home unchanged). DEV ranking did not run | not merged; not a token win |
| agent-cli | not measured. Canary: CLI writes are visible to hook recall, and a credentialed GitHub remote keeps Flask and Express in different stores | not merged; not a token win |
| judge-reliability | model round did not start. Offline: a malformed judge reply is now `correct: false` (`shape` or `parse`) instead of dropped or counted correct. Prompt unchanged | not merged; not a token win |
| competitor-others | canaries passed for `lean`, `bank`, and `sqlite` (own store, not the git repo). DEV ranking did not run. `aim` was not added: it wrote `repo/.aim` | not merged; not a token win |
| embedding-model | no gain. Hybrid hit@1 did not move; `qwen3-embedding:4b` missed the cold hook deadline. Default stays `qwen3-embedding:0.6b`. No product change | none |
| security-poisoning | not a protocol win. Span canaries in the recall string 5/5 → 0/5; sealed wording unchanged (0/323). Tokens not measured | not merged |
| eval-statistics | synthetic fixtures only. DEV protocol did not run | not a token result |
| failures | blocked before any task | unmeasured Avoid/Fail capture; not merged |
| staleness | not measured. Flag rate counted on DEV; no token curve | not merged |
| storage-scale | keep on store bytes and recall latency at 100k rows. Not a token claim | not merged |

`public-benchmarks` has no branch yet.

Round 2 agents, started once the key was set, on build `bld-20261212-27bb1afa-2e21-44c7-9138-00ce9f49196c`. Each was told to rebase onto `hillclimb/main` and measure before inventing a new idea. Nine more tracks waited on a 20-agent cap: `competitor-claude-mem`, `competitor-others`, `public-benchmarks`, `judge-reliability`, `eval-statistics`, `token-overhead`, `agent-cli`, `security-poisoning`, `storage-scale`.

| track | agent |
|---|---|
| capture-content | `bc-51dae2e1-020a-5889-ad53-24cb3f49ba6c` |
| capture-filter | `bc-d3ca9ce1-e62b-52de-9760-4ffb4ccca38a` |
| capture-dedupe | `bc-03dc2999-a293-5b70-8464-a75ff59f4127` |
| area-map | `bc-9b61fa47-78a9-5a30-9c9c-209ac67113ad` |
| recall-ranking | `bc-26c5d740-6c0b-5684-b2ef-7be759141d30` |
| query-formulation | `bc-7bbd3ae2-eca9-51f0-ac40-c5c3cbba1a3e` |
| k-and-length | `bc-ebbac07f-94ec-5ede-8bf0-debc999b982a` |
| relevance-gate | `bc-5f1b45ba-1d3e-54d7-981c-33223863b0c5` |
| injection-wording | `bc-634c47a8-d86c-5535-b7e3-aa74976e19a8` |
| embedding-model | `bc-ea731b6f-78fb-56c5-9612-dc446704e08a` |
| hook-latency | `bc-7bc6a6f3-f317-5aa4-bb94-df114919170e` |
| session-start | `bc-7e009b02-c41a-5103-b3cb-352ea46ce146` |
| compaction | `bc-5c1d40a3-1ded-5507-976a-02f3b0f5002a` |
| precompact-capture | `bc-053edf88-0078-52a8-aead-0608e8633504` |
| procedures | `bc-714aceb7-b7b7-5439-8d03-0bc71368ce0c` |
| failures | `bc-61935c1a-8dd4-5a57-85b8-2e5611236b1c` |
| staleness | `bc-387d428e-f39a-5411-96ca-9254b8ddf0ac` |
| decay-forgetting | `bc-29cdb173-cebe-56fc-a4b2-d0e7b23c6cf8` |
| long-horizon | `bc-62fde447-2e28-5edc-8d98-ef73bf6313aa` |
| code-change-tasks | `bc-aec48015-adc0-5bc2-8341-34f7c128ea10` |

Probe `bc-1b9f5edc-3e94-59fa-a99b-42c1a52a703a` booted a fresh VM from `hillclimb/main` at `cb1cfc2`. `XAI_API_KEY` was unset and `~/.grok/auth.json` was absent there too, so the two-task DEV run did not start.

## Save-and-find canaries (empty stores, no model)

| system | result |
|---|---|
| auto | A Stop capture that cited `src/widget.ts` was returned by prompt recall in 234ms, fact in `additionalContext`. A `read_file` event with `path` was not recorded until capture accepted that shape. |
| log | Stop appends the answer to the store file. Session start now prints `{"systemMessage":...}`. Plain `cat` output is dropped. |
| kg | `create_entities` then `search_nodes` found the fact (newline JSON, protocol 2025-03-26) in its own file. |
| basic | `bm_write` then `bm_search` with `project` `main` found the fact. `write_note` / `search_notes` / `read_note` are not tools on `basic-memory@1.1.0`. |
| native | Dropped. No equivalent under this runner. |
| repo | `git status` was unchanged by the canary. |

## Current best (Claude Code runner, 2026-12-22)

Runner: `EVAL_AGENT=claude`, `EVAL_MODEL=sonnet`, judge sonnet. Not comparable to the grok runner above. DEV, 36 tasks in 3 passes, a clean session for each task, each store starts empty. All arms run in the same time window. Two runs with 2 repetitions each (builds `58fce3d` and `8c7d3fc`): 144 answers for each arm. Geometric mean of the ratio for each task, 95% bootstrap interval over the tasks.

| arm | tokens | turns | time | cost | correct |
|---|---|---|---|---|---|
| `none` | 81.0K | 5.7 | 15.3 s | $0.065 | 74/144 |
| `code`: the prompt hook only, nothing is saved | -35% [-43, -27] | -50% | -21% [-26, -17] | -30% [-39, -21] | 76/144 |
| `auto`: the prompt hook and captured answers | -38% [-45, -31] | -52% | -21% [-26, -16] | -29% [-39, -20] | 76/144 |

| tokens per pass | 1 | 2 | 3 |
|---|---|---|---|
| `code` against `none` | -47% | -35% | -20% |
| `auto` against `none` | -48% | -36% | -29% |
| `auto` against `code`: what the saved answers add | -1% [-17, +15] | -1% [-10, +9] | -11% [-24, +2] |

What makes the difference: a turn sends the full context again, and the hook removes about half of the turns. It adds the current code of up to 8 functions to the prompt (two git calls and BM25, no model, no index).

The complete product (hooks, tools and the text in CLAUDE.md, as `install` of the final build sets it up), on the 54 public questions (DEV and TEST). The number to use: 4 repetitions, 432 runs, no failed run, build `10c7ed6`. The number of repetitions was set to 4 before the last two ran.

| arm | tokens | pass 1 / 2 / 3 | turns | time | cost | cost of a new question | correct |
|---|---|---|---|---|---|---|---|
| `none` | 82.1K | | 5.5 | 15.7 s | $0.073 | | 109/216 |
| **`product`** | **-24% [-33, -16]** | -34% / -26% / -12% | -45% [-51, -38] | -17% [-22, -13] | -23% [-32, -13] | -11% [-18, -3] | 114/216 |

An earlier run of 324 runs with the build `cc97dc1` (2 repetitions) has the prompt hook alone in the same run:

| arm | tokens | pass 1 / 2 / 3 | turns | time | cost | cost of a new question | correct |
|---|---|---|---|---|---|---|---|
| `none` | 86.2K | | 5.9 | 17.1 s | $0.081 | | 51/108 |
| `code`: the prompt hook only | -34% [-41, -26] | -42% / -32% / -26% | -49% [-54, -44] | -21% [-25, -17] | -28% [-34, -21] | -19% [-26, -13] | 58/108 |
| `product` | -30% [-36, -23] | -41% / -26% / -20% | -49% [-54, -43] | -22% [-26, -17] | -24% [-30, -17] | -16% [-22, -10] | 54/108 |

- The median tokens of the product are the same in both (48.8K and 49.3K). The difference comes from three tasks of one area (axum-1) with very long runs, also with no memory (up to 315K tokens).
- The text and the tools add tokens in these short sessions: `product` against `code` +6% [-1, +14].
- How many tools: the definitions of all nine tools add 2,171 tokens to each model call (first call of an empty session: 19,883 tokens with no server, 22,054 with all nine). `install` set `alwaysLoad` up to 0.4.1, and the `product` arm of the earlier run did not have it, so that run was too good for the product of that day. Now the server names the two tools that a session needs often, `memory_write` and `memory_recall` (20,413 tokens), and Claude Code loads the others on request. With none loaded (20,027 tokens) each save needs one more turn. In 60 days of one developer (69 sessions, 3,118 subagents) all nine cost 0.46% and 1.17% of the input tokens.
- A new question: only the first repetition counts for its cost, because later the prompt cache of the server has the same question already.
- The TEST part was used before, so this is no new confirmation of the code selection.
- Old words of the user in the prompt: on 18 of the 54 tasks the hook also shows what the user asked in an earlier task (about 440 characters, no fact in it). A direct test with these words on and off (180 runs, 5 repetitions, build `10c7ed6`) gives +10% [-3, +26] tokens and +8% [+1, +15] time on the 17 tasks where the text was different. The largest part comes from one task (axum-2-C, 1 turn without the words, 3 with them). A filter that removes questions at the end of a saved message finds as many necessary messages on real prompts (173 against 174 of 213), but the gain is not proven, so it is not built.

Control: only the last sentence of the hook text ("open all the places together in one message, then answer"), with no code, gives -10% [-17, -4] tokens and 40/72 correct. So the code gives most of the gain.

Repos that were not used for tuning: 24 questions about two private repos (870 and 1,200 files), 2 repetitions, 144 runs, no failed run.

| arm | tokens | turns | time | cost | correct |
|---|---|---|---|---|---|
| `none` | | | | | 42/48 |
| `code` | -32% [-42, -20] | -38% | -20% [-27, -13] | -37% [-44, -29] | 44/48 |
| `auto` | -38% [-47, -26] | -45% | -23% [-30, -15] | -40% [-48, -31] | 43/48 |

Final confirmation on the sealed TEST set (requests and axum, 18 tasks), one time with the final build `1cfc392`, 3 repetitions, 216 runs, no failed run:

| arm | tokens | pass 1 / 2 / 3 | turns | time | cost | correct |
|---|---|---|---|---|---|---|
| `none` | 86.3K | | 5.4 | 16.0 s | $0.078 | 26/54 |
| `code` | -33% [-42, -21] | -38% / -26% / -34% | -43% [-51, -33] | -18% [-22, -13] | -31% [-39, -21] | 26/54 |
| `auto` | -30% [-40, -19] | -31% / -25% / -33% | -42% [-52, -29] | -16% [-22, -10] | -20% [-34, -5] | 29/54 |
| `log`: all answers of earlier sessions at the start | +9% [-3, +21] | +10% / +5% / +11% | -1% [-10, +10] | +7% [+1, +13] | +28% [+16, +40] | 31/54 |

All sets together, 78 tasks in 8 repos, 282 answers for each arm: `code` -34% [-39, -28] tokens, -45% [-50, -40] turns, -20% [-24, -17] time, -34% [-39, -29] cost, 168 against 161 correct.

What is not proven: the gain from saved answers. `auto` against `code` in the same 78 tasks: -3% [-7, +3] tokens; pass 1 -3%, pass 2 +3% [-3, +11], pass 3 -8% [-15, -1]; 169 against 168 correct.

What this does not show: the tasks are short questions about code. In long work an agent reads much more code than 8 functions, and the share that the hook can save is small there.

Refuted: the earlier best (capture and the map wording, "-14% tokens", 1 run, private repos) is +14% [+4, +24] tokens on DEV with 3 repetitions. One run of 36 tasks has about 10% noise.

German prompts (`eval/tasks/public-dev-de.jsonl`: the 36 DEV questions in German, same gold; 3 repetitions, 216 runs, Claude Code, sonnet, 2026-12-22): code -31% tokens [-39, -23], turns -48%, time -18% [-23, -14], cost -33%, correct 66/108 against 67/108. Before this build only 1 of the 36 German questions got code: a word that is in no source file counted as evidence against the code, and in a German prompt this is almost each word.

Subagents (12 tasks, one repetition, the main agent must start one): tokens of the subagent -44% [-54, -34], all tokens -29% [-36, -21], time -43%, correct 6/12 against 3/12.

| tried in this round | result |
|---|---|
| show the best captured answer next to the code | +21% [+9, +35] tokens, not used |
| 15K or 20K characters of code | the hook text limit of Claude Code is 10,000 characters: above it the model sees only a preview |
| code of the functions that the shown code calls | it replaces better places; only their file and lines are listed |
| fill the store with the old answers of the agent | recall finds rows that are no better than random rows, not merged. The old words of the user are useful, see `backfill` below |
| a score limit for recall hits | removes 0.2% of the input tokens of real sessions, not merged |
| a memory of failed commands | in real sessions 0.4% of the calls repeat a failure of an earlier session, not built |

## grok-confirm (Grok runner, 2026-12-22)

Not comparable to the Claude Code rows. Runner: `EVAL_AGENT=grok`, `EVAL_MODEL=grok-4.7`, `EVAL_EFFORT=medium`. Judge: `JUDGE_AGENT=grok`, `JUDGE_MODEL=grok-4.7`, `JUDGE_EFFORT=high`. DEV, folds A, B, C, 3 repetitions, `--systems none,code,auto`, `--no-research`. 324 runs, 0 failed, 324 judged. Build `b435a48` (product of `d625213`, plus the hook-input mapping). `hillclimb/main` later moved to `35dccfd`; these numbers are for `b435a48`.

The first full pass stopped with this exact error: `Error: system auto rep0 has an empty store after pass1; its runs are not valid`. The runner sent Stop and file-read events with other field names, so capture saved nothing. That run is not in the table. After `b435a48`, auto saved 10, 10 and 11 rows after pass 1, and 34, 34 and 34 rows after pass 3. Store size after pass 3: 1,300,608, 1,292,428 and 1,308,525 bytes. Hook latency was not recorded in the result rows.

Paired ratio per task, geometric mean, 95% bootstrap interval (`report`). Pass rows are the change of the sum from `curve`.

| arm | tokens | turns | time | cost | correct |
|---|---|---|---|---|---|
| `none` | 57,544 | 5.4 | 21.9 s | $0.054 | 44/108 |
| `code` | 35% less (95% CI 26..44) | 3.7 | 30% more (95% CI 14..49) | 23% less (95% CI 15..29) | 48/108 |
| `auto` | 34% less (95% CI 26..42) | 3.7 | 39% more (95% CI 21..59) | 19% less (95% CI 12..26) | 53/108 |

| tokens | pass 1 | pass 2 | pass 3 | whole run |
|---|---|---|---|---|
| `code` against `none` | -40% [-55, -23] | -16% [-28, -1] | -43% [-54, -29] | -35% [-43, -25] |
| `auto` against `none` | -43% [-56, -28] | -23% [-39, -4] | -33% [-46, -19] | -33% [-42, -24] |
| `auto` against `code` | -4% [-24, +24] | -8% [-26, +16] | +17% [0, +37] | +2% [-10, +16] |

Correct answers: `none` 17/36, 11/36, 16/36. `code` 14/36, 12/36, 22/36. `auto` 18/36, 13/36, 22/36.

Does the Claude result hold for this model? The token saving of `code` against `none` holds: -35%, and the interval stays below zero. Turns fall from 5.4 to 3.7. Correct answers do not fall. The time saving does not hold: `code` and `auto` took longer than `none`. Saved answers do not beat `code` on tokens. In pass 3, `auto` used more tokens than `code`.

Hook time and first token, measured later on this machine, build of `c36d737`. Not a protocol run. The prompt is `flask-1-A`. The hook wrote 7,527 characters. Each hook call used a new session, so the hook did the work again.

| what | times | median |
|---|---|---|
| prompt hook alone, first call | 841 ms | |
| prompt hook alone, next five calls | 649, 669, 656, 644, 648 ms | 656 ms |
| first model event, short prompt (47 characters), 3 calls | 1,618, 1,427, 1,722 ms | 1,618 ms |
| first model event, same ask plus the hook text (7,581 characters), 3 calls | 2,557, 2,384, 2,403 ms | 2,403 ms |

The longer prompt moves the first model event by about 0.8 s. The hook adds about 0.7 s. Together that is about 1.5 s. The confirmation run took 21.9 s for `none`, and `code` took 30% more. These two times do not cover that gap. The first-token calls asked for one word, so they are not the time of a full task.

Agents started after this table, from `hillclimb/main` at `214a18a`:

| track | agent |
|---|---|
| memory-adds | `bc-c91c309d-02ac-5aa8-bd3e-bb1d13e5a4ff` dead: no message, no branch, and no result row for more than 10 minutes after 2026-12-22 21:32 UTC. Replacement `bc-d273492c-15c3-5db2-82a9-cdc8b717e98e` dead the same way after 2026-12-22 21:51 UTC: setup finished, status still RUNNING, transcript export `{"messages":[]}`, no branch `hillclimb/memory-adds`. No stop tool was available. Second replacement `bc-e3439e44-c7d3-57ae-88ee-e641aaaa6dae`, started from `969e1a2`. |
| facts-not-in-code | `bc-30be1690-63f8-5b1b-8568-48e146be95f6` dead: no message, no branch, and no result row for more than 10 minutes after 2026-12-22 21:32 UTC. Replacement `bc-a04cd89f-ab09-5747-a027-6b8455b5d498` dead the same way after 2026-12-22 21:51 UTC: setup finished, status still RUNNING, transcript export `{"messages":[]}`, no branch `hillclimb/facts-not-in-code`. No stop tool was available. Second replacement `bc-80d8a343-0152-59ab-a534-2fc4d4090823`, started from `969e1a2`. |
| selection | `bc-8014a302-2daf-5c05-a47b-e6bbd1518b2e`. First row: evidence functions shown as code 57/148 (38.5%). Tokens not measured. Last push `28f6c04` at 2026-12-22 21:36 UTC. |
| competitors | `bc-fca234aa-e915-5d19-9899-2c77031bac78`. First row: `flask-1-A` `kg` 172556 tokens, 12 turns, 2 memory calls. Full ranking not finished. Last push `44e1b08` at 2026-12-22 21:45 UTC. |

The transcript export is empty for selection and competitors too, and those two did push. An empty export alone does not show that an agent is dead. The two replacement tracks had no branch and no result row. No limit text was returned. More tracks wait until memory-adds and facts-not-in-code each have a first result row.

## Upper limit of the code selection (Claude Code runner, 2026-12-23)

What does a perfect selection save? A test hook showed exactly the functions with the evidence lines of the question (4.1 functions, 4,967 characters, 99.6% of the evidence lines) and the same last sentence. DEV, 36 tasks, 1 repetition, against the 2 repetitions of the table above on the same tasks.

| what the prompt hook shows | evidence lines shown | tokens | turns | time | correct | answers with no tool call |
|---|---|---|---|---|---|---|
| nothing (`none`) | 0% | 84.0K | 5.9 | 15.5 s | 35/72 | 0% |
| the product (`code`) | 50% | -33% [-42, -23] | -48% | -20% [-25, -15] | 42/72 | 17% |
| a perfect selection | 99.6% | -54% [-62, -44] | -65% | -29% [-35, -22] | 21/36 | 44% |

So -54% tokens and -29% time are the limit of this method on short questions. The rest is the fixed context of Claude Code (20K tokens in each call) and the time to write the answer. 10 points more evidence are about 4 points fewer tokens.

Ideas for a better selection, measured as evidence lines shown, with no agent runs. DEV was used to choose, TEST only to check:

| idea | DEV | TEST | decision |
|---|---|---|---|
| now: word ranking (BM25), 8 functions | 49.8% | 35.2% | |
| the embedding model ranks the best 40 functions again | 56.0% | 36.1% | no: 0.5 to 1.4 s for each prompt, and nearly no gain on TEST |
| a bonus for functions that the best functions call | 54.1% | 35.2% | no |
| a bonus for functions that call the best functions | 54.5% | 36.1% | no |
| words of the best functions added to the question | 54.5% | 32.0% | no |
| 10 functions, no relative limit | 51.8% | 36.1% | no: 830 characters more |

## Code-change tasks (Claude Code runner, 2026-12-22 and 2026-12-23)

`eval/tasks/code-change.jsonl`: 12 tasks (flask, express) in 3 passes. The agent must repair a bug or add a behavior in its own clone, and a hidden test decides.

The complete product, final build `10c7ed6`, 3 repetitions, 72 runs, no failed run:

| arm | tokens | pass 1 / 2 / 3 | turns | time | cost | hidden test |
|---|---|---|---|---|---|---|
| `none` | 226K | | 12.0 | 35.2 s | $0.146 | 36/36 |
| **`product`** | **-9% [-16, -2]** | -7% / -10% / -10% | -13% [-19, -6] | -16% [-22, -10] | -10% [-14, -5] | 36/36 |

What the agent does for its memory decides this number:

| build | tokens | sessions that saved a lesson | tokens of turns with only a memory call |
|---|---|---|---|
| `99e35f7`: no tool loaded, long text, "call memory_reinforce" (48 runs) | +4% [-12, +21] | 8 of 24, and 2 only reinforced | 24K for each run (11%) |
| two tools loaded, "most tasks need no memory call" (60 runs) | -16% [-32, +1] | 2 of 30 | 1K |
| `10c7ed6`: two tools loaded, the text says when a lesson is worth a save (72 runs) | -9% [-16, -2] | 12 of 36 | 10K (5%) |

The lessons were good ("the sandbox blocks local ports, so the HTTP tests fail; test without a server"), so the text with the fewest tokens is not the best one. A lesson about running the tests rarely comes with a prompt about a bug, because the two texts are not similar. In interactive sessions the digest at the start can bring it, these headless runs have none.

The prompt hook alone, 2 repetitions, 72 runs, no failed run, build `f5cf655`:

| arm | tokens | turns | time | cost | hidden test |
|---|---|---|---|---|---|
| `none` | 241K | 12.8 | 39.4 s | $0.153 | 24/24 |
| `code` | -22% [-33, -11] | -17% [-27, -8] | -15% [-28, -2] | -13% [-20, -6] | 24/24 |
| `auto` | -21% [-32, -9] | -22% [-32, -11] | -23% [-34, -11] | -15% [-21, -7] | 24/24 |

Saved answers add nothing to the tokens here (`auto` against `code` +1% [-7, +11]). All arms solve all tasks, so this set cannot show a difference in quality. On the 2 tasks where the hook gave no code, `code` was 13% lower too: a part of the 22% can be noise. Most of the tokens go to test runs and to the context that each turn sends again.

## Competitor ranking (Claude Code runner, 2026-12-22)

One run with all systems at the same time, DEV, 36 tasks in 3 passes, 1 repetition, 252 runs, no failed run. Each system has its own empty store. The agent-driven systems get the same instruction: look in the memory first, save what you found before the final answer. Build `f5cf655`.

| system | tokens against `none` | pass 1 / 2 / 3 | time | cost | correct | memory calls for each task |
|---|---|---|---|---|---|---|
| `none` | | | | | 19/36 | 0 |
| `code`, ours, nothing saved | -39% [-46, -30] | -46% / -40% / -28% | -23% | -51% | 22/36 | 0 |
| `auto`, ours, with captured answers | -34% [-42, -26] | -44% / -34% / -21% | -19% | -40% | 21/36 | 0 |
| `log`, all answers of earlier sessions at the start | +10% [+1, +19] | +8% / +12% / +8% | +4% | +40% | 21/36 | 0 |
| `native`, auto-memory of Claude Code | +93% [+79, +109] | +110% / +93% / +79% | +58% | +98% | 19/36 | 2.7 |
| `kg`, MCP knowledge graph | +135% [+115, +157] | +147% / +137% / +121% | +49% | +110% | 18/36 | 2.4 |
| `basic`, basic-memory | +182% [+161, +208] | +191% / +181% / +175% | +80% | +158% | 14/36 | 2.6 |

Four more systems, the same tasks and settings, in the hour after that run. Tokens are against the same `none` rows. Time and cost are not in the table, because the arms did not run at the same time.

| system | tokens against `none` | pass 1 / 2 / 3 | correct | memory calls for each task |
|---|---|---|---|---|
| `sqlite`, `@pepk/mcp-memory-sqlite` | +109% [+95, +123] | +133% / +97% / +99% | 18/36 | 2.5 |
| `lean`, `memory-lean` | +124% [+108, +141] | +133% / +126% / +114% | 12/36 | 2.8 |
| `claude-mem`, its search and save tools with no observer | +148% [+128, +171] | +157% / +140% / +146% | 18/36 | 2.6 |
| `bank`, `@allpepper/memory-bank-mcp` | +168% [+149, +188] | +187% / +161% / +156% | 14/36 | 3.8 |

claude-mem saved one observation for each task (36). Its observer is off, because it starts more model sessions and writes to the live Claude Code directory: with the observer it saves more, and it costs more.

Why the agent-driven systems cost more: each memory call is one more turn with the full context, and the questions are short. With longer tasks this part becomes smaller. The answers are in the code, so this set does not show the use of a memory for facts that are not in the code.

## Facts that the user tells (Claude Code runner, 2026-12-22 and 2026-12-23)

The number to use is the second confirmation: a new set that another model wrote, opened one time with the frozen build `10c7ed6` and not used to change anything.

`eval/tasks/facts-test2.jsonl` (flask, express, ripgrep, cobra with new facts), 36 graded questions in 60 sessions, 2 repetitions, 600 runs, no failed run. Readers with only the question and the repo answered 0 of 36, readers with the told messages 36 of 36.

| system | correct | first use | second use | after an update | tokens of all sessions | turns and time of a later question |
|---|---|---|---|---|---|---|
| `none` | 0/72 | 0/32 | 0/32 | 0/8 | | 2.9, 15.1 s |
| **`product`, ours** | **70/72** | 31/32 | 31/32 | 8/8 | **-38% [-44, -30]** | 1.2, 3.5 s |
| `log`, all answers of earlier sessions at the start | 63/72 | 27/32 | 29/32 | 7/8 | +8% [-5, +22] | 2.4, 10.4 s |
| `native`, auto-memory of Claude Code with the instruction to look first and to save | 62/72 | 27/32 | 27/32 | 8/8 | +74% [+52, +99] | 3.9, 11.0 s |
| `native-default`, auto-memory of Claude Code, no instruction | 50/72 | 20/32 | 22/32 | 8/8 | +23% [+7, +44] | 2.5, 8.9 s |

Correct answers of `product` against the others, intervals over the 20 areas: `log` +10 points [+1, +19], `native` +11 [-1, +26], `native-default` +28 [+9, +49]. Limit of this set: most facts are exact values (a number, a path, a name), and that helps a system that keeps the words as they are.

### The set that built the feature

The code questions above do not show what a memory is for: a decision, a rule or a fact that is not in the code. In `eval/tasks/facts.jsonl` the user tells such a fact in passing in session A, between other things, and nobody asks the agent to save it. Later clean sessions need it: B (first use) and C (second use). In 4 of the 20 areas session B tells a new value, and C needs the new one. 36 graded questions in 60 sessions, flask, express, ripgrep and cobra, 2 repetitions. Each system has its own empty store.

| system | correct | first use | second use | after an update | tokens of all sessions | turns and time of a later question |
|---|---|---|---|---|---|---|
| `none` | 2/72 | 0/32 | 2/32 | 0/8 | | 3.0, 8.6 s |
| `product`, ours as `install` sets it up | 72/72 | 32/32 | 32/32 | 8/8 | -35% [-45, -22] | 1.3, 4.6 s |
| `product-native`, ours with the auto-memory of Claude Code on | 72/72 | 32/32 | 32/32 | 8/8 | -33% [-42, -21] | 1.2, 4.2 s |
| `native-default`, auto-memory of Claude Code, no instruction | 58/72 | 25/32 | 26/32 | 7/8 | +35% [+14, +62] | 3.0, 7.2 s |
| `native`, the same with the instruction to look first and to save | 66/72 | 29/32 | 29/32 | 8/8 | +69% [+44, +99] | 3.9, 11.0 s |
| `log`, all answers of earlier sessions at the start | 62/72 | 26/32 | 28/32 | 8/8 | +10% [-6, +30] | 2.4, 8.2 s |

What changed the result:

| build | correct | what was different |
|---|---|---|
| the agent decides what to save | 22/36 | it saved something in 13 of 20 sessions; each saved fact was answered right, each other one wrong |
| the hook saves the words of the user | 33/36 | old and new value both shown as "today": 2 of 4 updates wrong |
| with date and time, the oldest first | 35/36 | |
| the new ranking with a limit of 0.75 | 61/72 | the necessary message was at place 1 to 3, but the limit hid 14 of 36 |
| limit 0.5 and 6 places | 72/72 | |

`product`, `native-default`, `native` and `log` ran in two runs, one hour apart, each against the `none` rows of its own run. The cost is not in the table: the same questions ran several times in one hour, so the prompt cache of the server made `none` too cheap.

### First confirmation: lower, with two causes

`eval/tasks/facts-test.jsonl` (requests, axum, 18 graded questions): another model wrote it without our code. One run with the frozen build `8d98d7c`, 2 repetitions, 420 runs, no failed run.

| system | correct | first use | second use | after an update | tokens of all sessions | turns and time of a later question |
|---|---|---|---|---|---|---|
| `none` | 0/36 | 0/16 | 0/16 | 0/4 | | 3.4, 12.4 s |
| `product` | 30/36 | 14/16 | 14/16 | 2/4 | -30% [-42, -17] | 1.7, 6.3 s |
| `product-native` | 30/36 | 14/16 | 14/16 | 2/4 | -23% [-35, -9] | 1.8, 5.6 s |
| `native-default` | 27/36 | 12/16 | 11/16 | 4/4 | +9% [-10, +35] | 3.1, 8.0 s |
| `log` | 32/36 | 14/16 | 14/16 | 4/4 | -17% [-33, +5] | 2.0, 8.2 s |
| `native` | 33/36 | 15/16 | 14/16 | 4/4 | +59% [+33, +97] | 4.6, 11.0 s |
| `kg`, MCP knowledge graph with an instruction | 24/36 | 11/16 | 9/16 | 4/4 | +123% [+89, +170] | 6.2, 11.8 s |

So the set that built the feature showed too much (72/72), and `log` and `native` had more right answers here. Two causes, the same in both repetitions:

1. A short fact with no word of a rule was not saved: "fyi live pods are capped at 300 open files, sockets included" has 10 words, and the limit was 12. Now 8 words are sufficient, or 5 with a verb such as "is" or "has". In 600 labelled real prompts this finds 99% of the lasting statements (before 93%) and saves 65% of all prompts (before 57%).
2. Only the old value was shown. The question about the coordinates found "geocoder, 90 calls a minute" at place 1, but "new terms from the map provider, 24 lookups" was behind place 6, so the answer was wrong in 4 of 4 runs. Now the two best matches bring their nearest later message (cosine 0.55 or more, no question in it). In 6 of 6 update pairs the new value is the nearest later message. It takes 1 ms.

With both repairs this set gives 36/36 and the first set 72/72 (`013780c`). Both sets are known now, so this proves only that the repairs work.

## Recall on real prompts (2026-12-22)

Prompts of one developer in 60 days, in English and German, on a copy of the real store. The texts are private, so here are only the numbers. A model labelled each row that a ranking showed: the agent must know it, it helps, or it is of no use. The weights for the entries of the agent were chosen on 200 other prompts. The number of places for the words of the user was chosen on the prompts of this table. The place of a message is its place in the complete list of the repo (an earlier table had 84% for 6 places, because it counted only the labelled rows).

| what the prompt hook shows | places | characters | useful | necessary rows found |
|---|---|---|---|---|
| entries of the agent, old ranking (200 prompts) | 4.0 | 3,261 | 30% | 74% |
| entries of the agent, new ranking | 3.3 | 2,639 | 41% | 94% |
| words of the user, 6 places (450 prompts, 213 necessary messages) | 5.9 | 1,625 | 25% | 80% |
| words of the user, 6 places and the later message of the two best (the product) | 6.9 | 1,820 | | 82% |
| words of the user, 8 places and the later message | 8.4 | 2,175 | | 86% |

- What gave the gain for the entries of the agent: the cue in the question form of the embedding model, a cosine weight of 1.2, and no bonus for episodes. With the bonus, episodes had 39% of the places and 8% of them were useful.
- One vector for each sentence of a message gives no gain (nDCG +0.002 [-0.017, +0.023]), so a message has one vector.
- The rule that decides if a prompt is about the code, 300 new prompts: words only gave code to 21% of the prompts and found 36% of the ones that need it. The embedding model gives code to 38% and finds 72%, and 53% of the shown code is useful (words only: 47%). No code went to the 104 prompts of the first set that need none.
- `backfill` on the same 60 days: 1,313 messages and answers from the old sessions. For 80 of 220 later prompts (36%) one of them was something that the agent had to know, for 153 (70%) one was useful.
- A past task in the words of the user is not done again: 0 of 12 sessions with an old request that is still open in the files did it. Each session answered the question and told the user that the request is still open.

## Long sessions (Claude Code runner, 2026-12-22)

`chain`: flask, express and ripgrep, one session for each repo, 55 steps for each arm, 27 graded questions, 1 repetition. `+w200000` sets the compact window of Claude Code to 200,000 tokens. The tokens include the compaction calls (estimate). One repetition cannot show a small difference in correct answers.

| arm | tokens | time | cost | correct | seconds for each compaction |
|---|---|---|---|---|---|
| `none` | 23.7M | 484 s | $6.05 | 12/27 | |
| `none+w200000` | -50% | +21% | -8% | 13/27 | 20.3 (4 times) |
| `auto+w200000` | -54% | -1% | -16% | 11/27 | 4.1 (4 times) |
| `none+w100000` | -68% | +68% | +1% | 13/27 | 16.8 (19 times) |
| `auto+w100000` | -70% | +10% | -11% | 9/27 | 4.3 (18 times) |

These runs used a text for the summary call that asks for 250 words. The product uses a longer text now, because a real session has rules and open tasks that must stay. Test with 60 facts in one session, 4 runs for each text:

| text for the summary call | facts kept | seconds | summary tokens | cost of one compaction |
|---|---|---|---|---|
| none (default of Claude Code) | 60 of 60 | 22.9 | 2892 | $0.066 |
| 250 words | 59 to 60 | 7.5 | 955 | $0.036 |
| the product text | 60 of 60 | 14.0 | 1858 | $0.047 |

## For the cloud tracks: what changed on `hillclimb/main` (2026-12-22, evening)

Rebase before the next edit. The tracks that started from `214a18a` work on old code.

- `facts-not-in-code`: this is built. The prompt hook saves what the user types and the answers to questions of the agent (type `user_said`), and a later prompt gets them back in places of their own. Do not build a second one. In `claude -p` and `grok -p` it saves only with `BACKANT_MEMORY_SAID=all`; the arms of `eval/run.mjs` set this. Useful work: run `eval/tasks/facts.jsonl` with `none`, `product` and `log` on the grok runner.
- `selection`: the weights and the limits were chosen with labelled rows for real prompts (see "Recall on real prompts"). A candidate must not find fewer of the necessary rows there. The code gate asks the embedding model.
- `memory-adds`: the saved answers of the agent (`auto`) add nothing that we can prove, with two models now.
- Open question of `grok-confirm`: why do `code` and `auto` take 30 to 39% more time with grok, when they take 20% less with Claude Code? On this machine the prompt hook takes about 0.7 s and the longer prompt moves the first model event by about 0.8 s. That is about 1.5 s. It does not cover the extra time of the confirmation run. The rest is still open.
- `eval/tasks/public-test.jsonl` and `eval/tasks/facts-test.jsonl` are used. A new confirmation needs new repos.

## Open ideas

- Short area map (2-4 files with roles), not a long file list.
- Dedupe captures of the same area.
- Line-level staleness instead of file-level.
- Confirm Grok hook injection path (harness prepend vs native additionalContext if Grok gains it).
- token-overhead: on `auto`, empty-store recall injects 0 tokens; the recall footer (~37 tokens) names tools the arm does not have. Measure a baseline before cutting it.
- injection-wording: drop the footer that names MCP writes the `auto` arm cannot call.
- area-map: at most 4 files, each with a short role, cited-with-line first.
- capture-filter: save a row only when the answer cites `file:line`.
- decay-forgetting: keep the 4 newest `capture:stop` rows per repo.
- k-and-length: shorter tail per hit, measured against the equal-900 build.
- procedures: store up to four successful search/test/build commands as `Steps:` (flagged, off for `auto`).
- recall-ranking: cosine-heavy weights (0.2/0.7) raised top-1 on gold stand-ins (pass 2: 8/12 vs 7/12; pass 3: 10/12 vs 7/12) and lost none at 0.2/0.7. Not a token result.
- hook-latency: warm recall still loads the database driver before the daemon. Do not load it until the daemon misses.
- session-start: on a chain, the digest is a prefix every later step re-reads; measure `hooks` vs `phook` before dropping cue rows.
- precompact-capture: at PreCompact, store the open question, the conclusion so far, and at most four files already read.
- capture-dedupe: replace a capture when cited-file Jaccard is at least 0.5, and keep one current row.
- query-formulation: build the FTS query from identifiers and content words. Proxy first hit 19/24 vs 16/24, with a loss on ripgrep-2-C.
- relevance-gate: inject nothing unless cosine is at least 0.40 and the margin is at least 0.04. On gold cues that injected no cross-area row.
- compaction: after an early compact, refill from the files already read in the session.
