# Memory value eval

Does backant-memory make Claude Code use fewer tokens and less time, and does it keep answers correct?

## Method

- Each task runs headless (`claude -p`) once per arm, in isolation: `--setting-sources ""` (no user settings, plugins or CLAUDE.md), `--strict-mcp-config`, and only the hooks and MCP servers the arm names. Tools are read-only.
- Claude Code reports the numbers itself: `usage` (input, cache read, cache write, output), `num_turns` and `duration_ms`.
- A blind judge (a separate `claude -p`, no tools) checks each answer against the task's required facts. It never sees the arm.
- The report gives the equal-weight geometric mean of the per-task ratio (arm / base), with a 95% bootstrap interval (deterministic seed). That mean is not the win rule: a few cheap tasks can look like a saving while the sum of tokens goes up.
- `curve` is the win rule on a passes file. It pairs each system with the baseline on the same task and rep. The ratio is the sum of tokens. A failed arm row is filled with the baseline tokens, so a crash is not a saving. It prints a 95% task bootstrap interval and a t interval across reps, the rep-to-rep spread, how many reps that spread needs to separate a 10% saving, and the observed cost per rep. A win needs at least 3 reps, a judged answer on every paired row, one agent and one model, a correctness loss of at most 1 per 36, and both intervals entirely below 1 (or the same for time, with the token intervals not above 1). `report` ends with the same verdict. `passes`, `run`, and `chain` rotate which arm starts each task, so a monotone drift is not spent on one arm. Each row records `started_at`. When those times are present, a schedule gap above 0.25 (one arm's median start sits more than a quarter of the rep away from the other's) blocks a win. A file with no start times is not blocked.
- The memory arms read a frozen copy of a store (`sqlite3 .backup`) through their own daemon, so a run never writes to the live store and every arm sees the same rows.

## Arms

| arm | hooks | MCP |
|---|---|---|
| `none` | none | none |
| `mem` | SessionStart digest + per-prompt recall | backant-memory |
| `prompt` | per-prompt recall only | backant-memory |
| `digest` | SessionStart digest only | backant-memory |
| `tools` | none (the agent must decide to recall) | backant-memory |

`mem:v1` takes the build and daemon port of variant `v1` from `--variants`. `+w<N>` sets `autoCompactWindow` to N, so Claude Code compacts the session early.

## Commands

```sh
export BACKANT_MEMORY_HOME=/path/to/eval-home   # holds memory/ns-<owner>.db (a copy) and memory/.backant-memory-token
export BACKANT_MEMORY_PORT=41515                # an eval daemon serves that home on this port
node eval/run.mjs run    --tasks tasks.jsonl --arms none,mem --reps 2 --out r.jsonl
node eval/run.mjs chain  --tasks tasks.jsonl --arms none,mem,mem+w60000 --out c.jsonl   # one session per repo, tasks as consecutive prompts
node eval/run.mjs judge  --tasks tasks.jsonl --in r.jsonl
node eval/run.mjs report --in r.jsonl --base none
node eval/retrieval.mjs tasks.jsonl 41515 10    # gold memory row in the top 4? (no LLM)
```

Task line: `{"id","kind":"K|D|C","repo_dir","prompt","gold","facts":[...],"evidence":[...]}`. K: the answer is in the code and in memory. D: the answer is only in memory. C: control, no memory row about it.

## Real use

`python3 eval/sessions.py <start> <mid> <end> [--replay 250000]` compares context size per turn, input tokens per turn and compactions between two date ranges of your own Claude Code transcripts, for example the week before and the week after `backant-memory install --compact-window 250000`. With `--replay W` it replays the first range as if it had compacted at W tokens.

## Public tasks and cloud hill-climbing

`eval/tasks/public-dev.jsonl` (flask, express, ripgrep, cobra) is for hill-climbing; `eval/tasks/public-test.jsonl` (requests, axum) is sealed for confirmation. Each task pins a public repo commit; `node eval/run.mjs prepare --tasks <file>` clones them into `eval/.repos/`.

`eval/cloud/` runs the hill-climb on Grok cloud agents: `deploy-env.sh` saves the personal cloud environment (git identity from this checkout's git config, never committed), `GOAL.md` is the shared goal and protocol, `tracks.json` lists the 30 tracks, `launch.sh` starts one cloud agent per track (skips `integrator` by default).

Eval runner (fixed by the orchestrator; never mix numbers across agents/models/judges):
- `EVAL_AGENT=grok` (default) runs `grok -p --output-format json --model $EVAL_MODEL`
- `JUDGE_AGENT` / `JUDGE_MODEL` for the blind judge (prefer a different model from the answerer)
- Cloud VMs need the `grok` CLI (`install.sh base`) and `XAI_API_KEY` as a dashboard runtime secret (`install.sh deps` fails loud if it is missing). Never commit a key.
