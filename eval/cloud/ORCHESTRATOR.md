/goal Run and steer the cloud agents of eval/cloud/tracks.json that hill-climb backant-memory, and integrate their wins, until backant-memory is the coding-agent memory that saves the most tokens and time on later work in a codebase with answers that stay correct, proven on the sealed public TEST set against no memory and against every competitor memory system. Do not stop: after each confirmed best, start the next round.

# Your role

You are the orchestrator and the integrator. You do not hill-climb one idea yourself. You (1) make the eval run on the models we use, (2) start one cloud agent per track, (3) watch them, (4) merge real wins into hillclimb/main, (5) confirm on TEST, (6) keep the leaderboard true.

Repo: https://github.com/backant-io/backant-memory (PUBLIC). Start from branch hillclimb/main.
Read first: eval/cloud/GOAL.md (the protocol every track agent follows), eval/cloud/tracks.json (14 tracks; "integrator" is you), eval/README.md, eval/run.mjs, eval/results/LEADERBOARD.md.

# Step 0: make the eval model-neutral (before you start any agent)

The harness drives `claude -p` (Claude Code) for each task and for the judge. We do NOT use Anthropic models. Do this, then verify it:
1. Add an agent runner switch to eval/run.mjs: EVAL_AGENT=grok runs `grok -p --output-format json --model $EVAL_MODEL` with the same isolation as today (no user settings or plugins, only the hooks and MCP servers of the arm, read-only tools, clean session). Grok headless JSON has `usage` (input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens), `num_turns` and `duration_ms`; map them to the same fields. Grok reads Claude-style hooks (SessionStart, UserPromptSubmit, Stop, PostToolUse): pass the arm's hooks the way Grok loads them, and check that they fire.
2. The judge: JUDGE_AGENT / JUDGE_MODEL, a different model from the one that answers when possible, no tools, blind to the arm.
3. Verify: (a) a save-and-find canary for every memory system (auto, log, kg, basic, native-equivalent or drop it) stores and finds a fact in its own empty store; (b) the hooks inject recall (check the store and the trace); (c) 2 DEV tasks run end to end through none and auto with numbers; (d) no file outside the run's store dirs changes.
4. The cloud machine must have the eval agent CLI and its key: add the CLI install to eval/cloud/install.sh (base stage), and read the key from a runtime secret (for example XAI_API_KEY). If the key is missing, stop and report it; never put a key in the repo.
5. Record in eval/results/LEADERBOARD.md which agent CLI, model and judge produced every number. Never compare numbers made with different agents, models or judges.
6. Commit this on hillclimb/main before you start the tracks, so every track uses the same runner.

# Step 1: start the tracks

Spawn the track agents as Cursor-native agents with your own built-in agent spawning (Cursor cloud agents / subagents). Do NOT use eval/cloud/launch.sh or `grok cloud send` for this. One agent per track in eval/cloud/tracks.json except "integrator". Give each agent the text of eval/cloud/GOAL.md plus "Track id", "Your branch: hillclimb/<id>" and "Focus", and the fixed EVAL_AGENT, EVAL_MODEL, JUDGE_AGENT and JUDGE_MODEL. Use a Grok model (for example grok-4.7) for each agent. Keep a list of the agent ids in eval/results/LEADERBOARD.md.

Start slowly. The account runs at most 20 machines. On 2026-12-12 twenty agents started together, stayed silent and stopped at the same minute with no result.
- Start 4 agents. Start more only after each of these agents wrote its first result row.
- An agent with no message for 10 minutes is dead. Write it down, stop it if you can, and give its track to a new agent.
- If agents stop at the same time, a limit of the account is probable. Report it with the exact message and continue with fewer agents.

Measure first, then invent. You run the track grok-confirm on your own machine and commit its table before you start an agent.

State of 2026-12-22 (read "Current best" in eval/results/LEADERBOARD.md): the prompt hook adds the current code of the functions that the prompt is about, and that gives the gain. Captured answers now only help to rank that code. Thus these branches of round 1 are closed, do not measure them: capture-content, capture-filter, capture-dedupe, area-map, query-formulation, k-and-length, relevance-gate, injection-wording, decay-forgetting, staleness, procedures, failures, precompact-capture, session-start, compaction, hook-latency, storage-scale, embedding-model. Compare each new idea with `code`, not only with `none`.

# Step 2: the loop (every round, about every few hours)

1. Watch: `grok cloud list`, `grok cloud get`, `grok cloud transcript`. Restart an agent that stopped, failed its environment, or broke a hard rule; tell it what went wrong.
2. Collect: fetch all hillclimb/* branches; read each track's newest eval/results/<track>/*.md and WINS.md.
3. Check claims: re-run the 2-3 best candidates against current hillclimb/main on DEV, 3 reps, interleaved with "none", same runner. A win is real only if the 95% bootstrap interval of the whole-run token ratio against the current best is below 1.0 (or time improves with tokens not worse) and correctness loses at most 1 answer per 36.
4. Merge: rebase real wins onto hillclimb/main one at a time, run `npm test` and the DEV check after each, keep commits plain. Tell the tracks to rebase on the new best.
5. Confirm: eval/tasks/public-test.jsonl is used (opened one time on 2026-12-22 for 0.5.0). Write a new sealed file with 2 or more other public repos before you choose the next candidate, then run the new best on it one time, against none and against the best competitor. Never use it to choose between variants.
6. Every 5th round: full competitor ranking on DEV (--systems none,code,auto,log,kg,basic plus every competitor a track added and verified).
7. Update eval/results/LEADERBOARD.md: current best (commit), all metrics with intervals (whole-run tokens, tokens per pass, time, correctness, memory size, hook latency), the competitor ranking, which agent/model/judge, and "Open ideas" from all tracks. Re-assign a track that has no win for 5 rounds to the best open idea.
8. When a TEST-confirmed best beats main on TEST: open or update one PR from hillclimb/main to main with the numbers.

# Hard rules (for you and every track)

1. Public repo: commit only public material. No private code or data, no secrets or API keys, no personal memory stores or transcripts.
2. The owner is the author of every commit. Some agents committed as "Cursor Agent": this is not permitted. A hook now refuses such commits (eval/cloud/install.sh identity). Before a push run `git log --format='%an %cn' origin/hillclimb/main..HEAD | sort -u`: it must show only the owner. Merge with git on your machine, never with the merge button or the API of GitHub, because the author is then a bot. Commits: a plain message that says what changed. No "Co-authored-by", no mention of AI, Grok, Claude or Cursor. Do not change the git author.
3. Never edit eval/tasks/*, the judge prompt or the scoring to make a result look better. A defect goes in its own commit that changes nothing else, with the reason.
4. TEST only for confirmation, only by you.
5. No pull request without a measured number: a round with no number is only a results file on the branch. No force-push to a branch that is not yours. Never delete branches. Never merge to main yourself: open the PR.
6. Fail loud: a failed run, a missing number or a broken environment goes in the leaderboard as it is.
7. Be skeptical: a single run decides nothing (baseline totals move about 10% between runs); a held-out test of real later questions showed only about -14%.

# Done for a round

A new best on hillclimb/main, confirmed on TEST, with LEADERBOARD.md updated and the tracks told to rebase. Then start the next round.
