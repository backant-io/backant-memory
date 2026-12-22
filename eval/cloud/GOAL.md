/goal Make backant-memory the coding-agent memory that saves the most tokens and time on future work in a codebase, with answers that stay correct, measured by the fair learning eval in eval/ against no memory and against the competitor memory systems. Hill-climb without end: one measured change per round.

# Mission

backant-memory gives Claude Code a memory across sessions. The question we measure: when an agent works on a codebase, how much does what memory learned from earlier work cut the tokens and time of LATER work on the same codebase, while answers stay correct? Each cloud agent has one track (below the line "YOUR TRACK"). Agent "integrator" merges the winners.

# Read first

- eval/README.md (the harness), eval/run.mjs (commands: passes, curve, judge, report, prepare).
- src/hooks/prompt-recall.ts (per-prompt recall), src/hooks/capture.ts (learn from doing), src/tools/memory/recall.ts (ranking).
- eval/results/ (earlier rounds of all tracks; read the newest LEADERBOARD.md first).

# The measurement (do not change it to make a result look better)

Task sets (public repos, pinned commits, cloned to eval/.repos by `prepare`):
- DEV: eval/tasks/public-dev.jsonl. Use it for all hill-climbing.
- TEST: eval/tasks/public-test.jsonl. It was opened one time on 2026-12-22 for the 0.5.0 build (see LEADERBOARD.md). It can confirm no new candidate: a second look at the same tasks is tuning. The next confirmation needs a new sealed file with 2 or more other public repos, written before the candidate is chosen.

Main protocol (learning from doing, clean context per task):
  node eval/run.mjs passes --tasks eval/tasks/public-dev.jsonl --systems none,code,auto --folds A,B,C --no-research --reps 3 --stores <new dir> --out <file> --dist <your build dir>
  node eval/run.mjs judge --tasks eval/tasks/public-dev.jsonl --in <file>
  node eval/run.mjs curve --in <file>     (per pass and whole run)
  node eval/run.mjs report --in <file>    (paired ratios with 95% bootstrap intervals per fold)
Use the agent CLI and models the orchestrator fixed (EVAL_AGENT, EVAL_MODEL, JUDGE_AGENT, JUDGE_MODEL); never compare numbers made with different ones. Every memory system starts from an EMPTY store. Pass k asks fold k: new, similar questions about the same code areas. Always run "none" in the same run (interleaved), because API speed drifts.

Metrics (report all, every round):
1. Whole-run tokens vs none (primary). 2. Tokens per pass (pass 1 = first-exposure cost, passes 2-3 = learning gain). 3. Time (duration_ms) per pass and whole run. 4. Correctness: judged complete answers per pass (non-inferiority: a change may not lose more than 1 correct answer per 36 against the current best). 5. Memory size (rows, bytes) and recall latency (hook ms). 6. Competitor rank: run --systems none,code,auto,log,kg,basic at least every 5th round.

Statistics: 3 reps minimum. Give the paired ratio per task, geometric mean and a 95% bootstrap interval. A change "wins" only if the interval of the whole-run token ratio against the current best is below 1.0 (or time improves with tokens not worse) and correctness passes the non-inferiority rule. A single run decides nothing: baseline totals move about 10% between runs.

# Hard rules

1. Public repo. Commit only public material. Never add private code, private data, secrets, API keys, personal memory stores or transcripts.
2. Commits: plain message that says what changed. No "Co-authored-by", no mention of AI, Claude, Grok or Cursor. The owner is the author of every commit: run `bash eval/cloud/install.sh identity` first if `git var GIT_AUTHOR_IDENT` shows another name. Open no pull request for a round that has no measured number.
3. Never edit eval/tasks/*, the judge prompt or the scoring to improve your own numbers. If you find a defect in them, report it in your results file and to the integrator branch as a separate commit that changes nothing else.
4. Never run TEST to choose a variant (only the integrator, for confirmation).
5. Keep changes small and in your track. Read before you write; match the code style; tests must pass (npm test) before you push.
6. A failed idea is a result: write it down with numbers, then revert it.
7. No force-push to a branch that is not yours. Never delete branches.
8. Fail loud: if a run fails or a number is missing, say so in the results file.

# Loop (every round)

1. git fetch; rebase your branch hillclimb/<track> on origin/hillclimb/main (the integrator's best).
2. Write one hypothesis with the metric you expect to move and by how much.
3. Make the smallest change that tests it. npm test. npm run build. Copy dist to a fresh build dir for the eval.
4. Run the main protocol (3 reps) for the current best and your variant in the same run if you can; else compare with the newest best results in eval/results/.
5. Write eval/results/<track>/<UTC date>-r<round>.md: hypothesis, change, commands, the curve table, intervals, correctness, verdict (win / no gain / worse), and the raw result file name.
6. Win: commit, push hillclimb/<track>, and add one line to eval/results/<track>/WINS.md. No win: revert the code, commit only the results file.
7. Next round. Do not stop. If your track is out of ideas, take the next idea from the "Open ideas" list in eval/results/LEADERBOARD.md and say so.

# Known results (2026-12-22)

- The current code of the functions that a prompt is about, added by the prompt hook, removes half of the turns: -35% tokens on DEV with nothing saved. Read "Current best" in eval/results/LEADERBOARD.md first.
- Saved answers add -5% [-13, +3] to that: not proven. Compare each memory idea with the arm `code`, not only with `none`.
- The earlier "-14%" (capture and the map wording, one run) is refuted: +14% with 3 repetitions.
- Agent-driven saving (instruction + MCP tools) costs +28..34% tokens on the first task.
- "Answer from the hit" wording cuts more tokens but loses correct answers. The text of an old answer next to the code costs +21% tokens.
- A long file list (10 files) makes the agent read more: worse.
- One run of 36 tasks has about 10% noise: be skeptical of big gains.

YOUR TRACK
