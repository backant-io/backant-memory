# Memory value eval

Does backant-memory make Claude Code use fewer tokens and less time, and does it keep answers correct?

## Method

- Each task runs headless (`claude -p`) once per arm, in isolation: `--setting-sources ""` (no user settings, plugins or CLAUDE.md), `--strict-mcp-config`, and only the hooks and MCP servers the arm names. Tools are read-only.
- Claude Code reports the numbers itself: `usage` (input, cache read, cache write, output), `num_turns` and `duration_ms`.
- A blind judge (a separate `claude -p`, no tools) checks each answer against the task's required facts. It never sees the arm.
- The report gives the geometric mean of the per-task ratio (arm / base), with a 95% bootstrap interval (deterministic seed).
- `curve` pairs each system with the base on the same task and repetition. It gives the change of the sum of tokens and time, and the difference of the correct answers, with a 95% interval that draws tasks and repetitions again. It shows failed runs, answers without a grade, hook errors and API retries for each arm. A failed run counts as a wrong answer, and its pair is not in the tokens and time. A file with more than one agent, model or judge is refused.
- `passes` rotates the arm that starts first. The tasks of one store and repo run one after the other, so `--concurrency` does not change what a system can learn in a pass. Numbers from before this change used a different order: do not compare them with new numbers.
- Before the first run, each hook starts one time on an empty store, and the eval stops when a hook fails. After each pass, the eval stops when a memory system has an empty store.
- Time is only valid when both arms run at the same time on a computer without other load. `curve` says when it cannot prove that.
- The memory arms read a frozen copy of a store (`sqlite3 .backup`) through their own daemon, so a run never writes to the live store and every arm sees the same rows.

## Arms

| arm | hooks | MCP |
|---|---|---|
| `none` | none | none |
| `mem` | SessionStart digest + per-prompt recall | backant-memory |
| `prompt` | per-prompt recall only | backant-memory |
| `digest` | SessionStart digest only | backant-memory |
| `tools` | none (the agent must decide to recall) | backant-memory |

`mem:v1` takes the build and daemon port of variant `v1` from `--variants`. `+w<N>` sets `autoCompactWindow` to N, so Claude Code compacts the session early. The smallest value that has an effect is 100000 (compaction at about 55K to 67K tokens).

## Commands

```sh
export BACKANT_MEMORY_HOME=/path/to/eval-home   # holds memory/ns-<owner>.db (a copy) and memory/.backant-memory-token
export BACKANT_MEMORY_PORT=41515                # an eval daemon serves that home on this port
node eval/run.mjs run    --tasks tasks.jsonl --arms none,mem --reps 2 --out r.jsonl
node eval/run.mjs chain  --tasks tasks.jsonl --arms none,mem,mem+w100000 --out c.jsonl   # one session per repo, tasks as consecutive prompts
node eval/run.mjs judge  --tasks tasks.jsonl --in r.jsonl
node eval/run.mjs report --in r.jsonl --base none
node eval/run.mjs curve  --in r.jsonl[,more.jsonl]    # passes: change per pass with 95% intervals, failed runs, noise
node eval/retrieval.mjs tasks.jsonl 41515 10    # gold memory row in the top 4? (no LLM)
```

Task line: `{"id","kind":"K|D|C","repo_dir","prompt","gold","facts":[...],"evidence":[...]}`. K: the answer is in the code and in memory. D: the answer is only in memory. C: control, no memory row about it.

## Real use

`python3 eval/sessions.py <start> <mid> <end> [--replay 250000]` compares context size per turn, input tokens per turn and compactions between two date ranges of your own Claude Code transcripts, for example the week before and the week after `backant-memory install --compact-window 250000`. With `--replay W` it replays the first range as if it had compacted at W tokens.

## Public tasks and cloud hill-climbing

`eval/tasks/public-dev.jsonl` (flask, express, ripgrep, cobra) is for hill-climbing; `eval/tasks/public-test.jsonl` (requests, axum) is sealed for confirmation. Each task pins a public repo commit; `node eval/run.mjs prepare --tasks <file>` clones them into `eval/.repos/`.

Our arms for `passes --systems`: `auto` (the prompt hook and captured answers), `code` (the prompt hook only, nothing is saved) and `nudge` (only the last sentence of the hook text, no code). `auto` against `code` is what the memory adds. `code` against `nudge` is what the code adds.

Competitors for `passes --systems`: `kg`, `basic`, `native`, `lean` (`memory-lean@1.7.0`), `bank` (`@allpepper/memory-bank-mcp@0.2.2`), `sqlite` (`@pepk/mcp-memory-sqlite@1.1.1`) and `claude-mem` (`claude-mem@17.3.7`, needs bun). Each one has a pinned version, an empty store, its own HOME in the store, no telemetry and the same instruction; only the sentence that names the tools changes. Before a ranking, do the save-and-find check: `node eval/run.mjs canary --tasks eval/tasks/public-dev.jsonl --systems kg,basic,native,lean,bank,sqlite,claude-mem --stores <empty dir>`. The first check of `claude-mem` downloads about 900 MB for its vector search and can fail; do it again, and use the same `--stores` for `passes`.

`claude-mem` runs without its observer, hooks and session-start context. The observer starts more model sessions through the Claude CLI and writes to the live Claude Code directory. The numbers are for its save and search tools, not for the full plugin.

A row has `memory_calls`: the number of calls to the memory of that system. If a memory hook or server had a timeout, the row has `memory_fault` and `ok: false`: `curve`, `judge` and `report` do not count it, and the same `passes` command does that task again.

`eval/cloud/` runs the hill-climb on Grok cloud agents: `deploy-env.sh` saves the personal cloud environment (git identity from this checkout's git config, never committed), `GOAL.md` is the shared goal and protocol, `tracks.json` lists the tracks, `launch.sh` starts one cloud agent per track (skips `integrator` by default).

Eval runner (fixed by the orchestrator; never mix numbers across agents/models/judges):
- `EVAL_AGENT=grok` (default) runs `grok -p --output-format json --model $EVAL_MODEL`
- `JUDGE_AGENT` / `JUDGE_MODEL` for the blind judge (prefer a different model from the answerer)
- Cloud VMs need the `grok` CLI (`install.sh base`) and `XAI_API_KEY` as a dashboard runtime secret (`install.sh deps` fails loud if it is missing). Never commit a key.
