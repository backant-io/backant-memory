# backant-memory

[![npm](https://img.shields.io/npm/v/backant-memory)](https://www.npmjs.com/package/backant-memory)
[![license](https://img.shields.io/badge/license-Elastic--2.0-blue)](./LICENSE)

Local memory for your coding agent. Every repository gets its own store, recall runs on every prompt, and everything stays on your machine.

Until now your coding agent probably started every session from zero. You explained the gotcha about the flaky integration test again, it re-derived the retry logic you had already settled last week, and the lesson from yesterday's failed migration was just gone with the context window.

You don't have to do that anymore. We have built a memory that sits next to your agent as an MCP server and a few hooks. Your agent recalls what it learned in this repo before it acts, writes down what it verified after it acts, and the next session picks up where the last one stopped. Think of it as the notes a colleague keeps about the project so they can continue on Monday where they stopped on Friday.

## Quick start

```bash
npm install -g backant-memory
backant-memory install
```

Did you use Claude Code before? Then run `backant-memory backfill --write` as well and the memory starts with what you told it in the last 30 days.

Open Claude Code in any git repository and the memory tools are there. `install` is safe to run again and running it again repairs whatever drifted.

You need Node 20 or newer and Ollama, which computes the embeddings on your machine. If Ollama already runs it is used as it is, and otherwise `install` starts it in Docker for you. The first `install` also downloads the embedding model (about 640 MB). When Ollama is down your agent still saves memories and finds them by their words, and the next save with Ollama adds what is missing. On macOS an always-on service keeps the recall fast, and on Linux `install` sets up the same hooks and tools and each hook opens the store itself. For other agents see [Other agents](#other-agents).

## What happens in a session

You open Claude Code in a repo and these things happen on their own.

**At session start** your agent gets a digest: the handoff brief if an epic is in flight, the summary of the last session under "Last session - resume here", and up to 6 short rows of the durable knowledge for this repo. Headless sessions (`claude -p` and the Agent SDK) get only the handoff brief, which is empty unless an agent daemon such as backant-kairos wrote one, and the recall on each prompt.

**On every prompt** the prompt is used as a cue and the best hits are injected as `## Memory recall - <repo>`, each line with tier, type, age, up to 3 cited files and id. Slash commands and prompts under 12 characters are skipped, a hit is shown once per session, and the hook has a hard deadline of 2.5 seconds so your prompt goes through either way.

**When you tell it something** that is still true after the task, like a decision, a rule or a fact about production, the hook saves your words as they are. The next session gets them back as `What the user said in earlier sessions` when your prompt is about the same thing. Your answers to the questions your agent asks are saved together with the question. When you change your mind you just say so, every message shows its date and the later one counts. This is for the prompts you type yourself, so the prompts of `claude -p`, of a scheduled run and of another agent stay out.

**When your prompt is about code in the repo** the same hook also looks up the functions it is about, reads them from your working tree and puts up to 8 of them next to the hits as `## Current code for this prompt`, with file and lines. Your agent can usually answer or start to edit right from there and you save the turns it would have spent on searching. When your agent starts a subagent, the subagent gets the hits and the code for its own task as well.

**At compaction and at session end** one session summary is written: the prompts, the files touched, the branch and the outcome. It is built from the transcript by plain code and the next session reads it first.

Your agent also has the nine tools below, and the block `install` adds to your global `CLAUDE.md` tells it when to use them: recall before deciding, write after verifying.

## What you save

How do we know you can trust it: we asked Claude Code the same 54 questions about 6 public codebases, four times each, once plain and once with backant-memory installed, and a blind judge graded every answer. With backant-memory it used 24% fewer tokens, needed a bit more than half as many turns and was 17% faster, and 114 of 216 answers were completely right against 109 of 216 for plain Claude Code. A question you ask for the first time costs 11% less.

The part you will probably notice first is that you can stop repeating yourself. We told Claude Code 20 decisions, rules and facts in passing, the way you do between two tasks, and asked it questions in new sessions that need them. With backant-memory 70 of 72 answers were right, with the auto-memory of Claude Code it was 50, and plain Claude Code got 0 because what you said last week is gone by then. An answer took 3.5 seconds on average where the auto-memory needed 9, and all these sessions together used 38% fewer tokens than plain Claude Code.

You can write your prompts in German, French, Spanish, Italian or Dutch too: with the public questions in German the code from the prompt hook saved 31% of the tokens with the same number of right answers. These were short questions about code. When the agent had to change code and pass a hidden test it was 16% faster with 9% fewer tokens, and on a long task it reads a lot more code than 8 functions, so the share you save gets smaller.

The questions, the script and the numbers for 8 other memory systems are in [`eval/results/LEADERBOARD.md`](./eval/results/LEADERBOARD.md).

## How the memory works

Everything lives in one SQLite file per GitHub owner under `~/.claude/kairos/memory/` and every row is stamped with `owner/repo` from the git origin of the working directory. Switching projects switches memory automatically.

Repos without a github.com origin share one local file, `ns-__local__.db`, and each one has its own key in it: `host/path` of the remote, or the git directory when there is no remote, so all worktrees of a repo share their memory. A folder that is not in a git repo has a key of its own. If you move a repo that has no remote, it starts with an empty memory.

### Two tiers

- **Short-term (stm)** is for observations, hypotheses, anomalies and episodes. It decays with every sweep (weight times 0.7) and is archived below 0.1 unless it gets reinforced. What you said yourself keeps its full weight and stays until you `forget` it.
- **Long-term (ltm)** is for verified, durable knowledge: a decision and why, a gotcha, a command that proved to work, a convention the team agreed on. Writing it requires a reason, it decays slowly (0.98) and it stays. An ltm id looks like `ltm_owner-repo_lesson_003` and every revision is kept in history.

### Episodes

An episode is an attempt at a decision point: the situation, what the agent did, what it expected and what happened, with evidence. Weight is surprise-scaled, so an outcome that matched the expectation is stored at 1.0 and a mismatch at 2.0, and similar situations recall the episode later.

### Recall

Recall is hybrid: the cue goes through BM25 full-text search and a cosine search over the embedding, and the top 50 candidates are fused with the stored weight (up to 1, and 0 for an episode), recency and how often the entry was cited:

```
0.3 · bm25 + 1.2 · cosine + 0.1 · weight + 0.05 · recency + 0.05 · citations
```

A prompt gets up to 4 entries your agent wrote and up to 6 things you said, and everything below a minimum score stays out.

Recency decays over 30 days and the citation term is capped at 5. Results are cached per cue until the store changes and every recall writes a trace, so you can see later why a hit ranked where it did. Hits carry `created` and `last_reinforced` so a months-old note reads as months old.

### Reinforce and curate

When a recalled entry proved right, `memory_reinforce` raises its citation count and its ranking boost. `memory_edit` revises an ltm entry with an audit trail, promotes stm to ltm once the evidence is there, or demotes ltm back to stm when it was contradicted. `memory_maintain` runs the decay sweep and checks a domain for repeated failure patterns before you retry an approach.

### Edges

Memories relate to each other through typed edges: related_to, contradicts, supports, supersedes and refines. An edge is proposed first and approved later, and approving a supersedes edge closes the validity of the superseded entry so it stops surfacing, and `memory_recall` with `with_edges` walks them.

### Procedures and task state

A procedure is a runbook in prose that proved to work: a trigger, the steps and the files it depends on. `procedure` with `grounding` returns the matching ones when an action starts, `outcome` records whether it worked, and `sweep` marks runbooks stale whose files changed since. `task_state` keeps one durable plan per epic, rewritten at every significant step, so a long-running piece of work survives compaction and a restart.

## Tools

Nine tools, each with an `action` enum where it has more than one job.

| Tool | What it does |
|---|---|
| `memory_recall` | hybrid recall for a cue, one entry by `id`, or relationships with `with_edges` |
| `memory_write` | write a memory; `tier: stm` or `ltm`, ltm needs a `reason` |
| `memory_write_episode` | record an attempt with expected vs actual outcome and evidence |
| `memory_reinforce` | a recalled entry proved right |
| `memory_edit` | `revise`, `promote` or `demote` an entry |
| `memory_graph` | `propose`, `approve`, `reject`, `pending` or `list` edges |
| `procedure` | `grounding`, `propose`, `outcome` or `sweep` |
| `task_state` | `read` or `write` the plan for an epic |
| `memory_maintain` | `decay_sweep` or `pattern_check` |

Servers started with `serve --tools full` (the HTTP daemon does this by default) also answer to the pre-0.4 names like `memory_write_stm` and `task_state_read`. They share the handlers, so anything that still talks to the old surface keeps working.

## Shell verbs

Some agents only have a shell, so the verbs open the same repo-scoped store the MCP server opens for that checkout, so a verb and a tool call land in one memory:

```bash
backant-memory recall --cue "auth token refresh bug" --k 5
backant-memory said --k 20      # what you said that is saved here
backant-memory reinforce --id ltm_owner-repo_lesson_003
backant-memory write --tier stm --type observation \
  --content "the retry loop swallows 429s" --source src/http/retry.ts
backant-memory write --tier ltm --type lesson \
  --content "..." --source PR#41 --reason "verified by the failing test in CI"
backant-memory episode --situation "..." --action "..." \
  --expected success --outcome partial --evidence "test X still red"
backant-memory adopt            # list rows from 0.4.1 that name no repo
backant-memory adopt --all      # they belong to the repo of this folder
backant-memory forget stm_2026-01-31_1a2b3c4d
```

`recall`, `said` and the list of `adopt` print one JSON object per line so they pipe into `jq` and `grep`, the others print one JSON line with what they changed, and a verb exits non-zero with the reason on stderr when it fails. When Ollama is down `recall` searches with the words only, says so on stderr, and fails only when no row has those words. Run them from inside the checkout the memory belongs to.

## Secrets

Every text is checked before it is stored or embedded. Provider keys, JWTs, private key blocks, passwords in URLs, bearer and basic headers, and generated values behind a name like `password=` or `token:` become `[redacted]`. In your own messages it also reads the sentence, so in "the password for staging is ..." the password becomes `[redacted]` as well. The check knows shapes, so a secret with no known prefix and no word like password, login or key around it stays.

The code that the prompt hook adds comes from source files that git tracks or would track, so everything in your `.gitignore` stays out of it. Files that you closed with a `Read(...)` rule in `permissions.deny` of your Claude Code settings stay out as well, and a secret inside the code shows as `[redacted]`. A hook only sees the rules in your settings files, so for a session with rules on the command line (`--disallowedTools` or `--settings`) set `BACKANT_MEMORY_CODE=off` and you get the recall only.

What you tell your agent is stored in the same SQLite file on your machine as everything else, and only your user account can read the file. `backant-memory said` lists what is saved for the repo you are in, newest first. Pasted text between tags and code blocks stay out of it, and so does a message with an order for an agent in it, because you probably pasted that from somewhere. Claude Code marks only a longer paste, so a few lines that you paste count as your own words and you can delete them with `forget`.

`backant-memory forget <id>` deletes a row for good, with its vector, search entry, history and edges. `forget --match "<text>"` lists each row of the repo that contains the exact text, and counts the other places that hold it (history, edge reasons, logs); `--yes` removes it from all of them. If another process blocks the cleanup of the WAL file, the command fails and tells you to run it again.

## Commands

| Command | What it does |
|---|---|
| `backant-memory install` | wires everything up; safe to re-run, `--no-hook` skips the hooks, `--compact-window <tokens>` (100000 or more, and at least two times the fixed part of your sessions, see `doctor`; 250000 is the best in money) sets `autoCompactWindow` in `~/.claude/settings.json` |
| `backant-memory backfill --days 30` | counts what you told Claude Code in the sessions on this disk, per repo; `--write` saves it, each message with its own date and in the store of its repo, and a second run adds only what is new |
| `backant-memory status` | launchd state and `/healthz` in one line (macOS) |
| `backant-memory doctor` | every install check, pass or fail per item, with Ollama and the embedding model, and the fixed context of your newest sessions (first call, tools) against `autoCompactWindow`; `--verify-restart` kills the daemon and proves launchd brings it back |
| `backant-memory usage --days 30` | adoption from your Claude Code transcripts: sessions by entrypoint, hook presence, memory calls per 1k turns, tokens of the automatic recall and how many cited files were then opened |
| `backant-memory print-config` | config snippets for other MCP clients |
| `backant-memory serve` | the MCP server; `--stdio` (default) or `--http` |
| `backant-memory uninstall` | reverses `install`; your memories stay |

`usage` is the number to watch, because a big store says little about whether your agents actually recall and write.

## What install wires up

1. On macOS an always-on service under launchd (`io.backant.memory` on `127.0.0.1:41414`) with a `0600` bearer token file. It keeps Ollama and its model there, answers the hooks on the warm path and serves MCP over HTTP for other agents. It survives sleep, crashes and reboot, and after a reboot `backant-memory status` already reports `service: running; http: healthy`.
2. The `backant-memory` MCP server in `~/.claude.json` over stdio. `memory_write` and `memory_recall` are there in every session, and Claude Code loads the other seven tools when a session needs one, which keeps every model call 1,600 tokens smaller.
3. A managed block in `~/.claude/CLAUDE.md` between `backant-memory:start` and `backant-memory:end` markers. Everything outside the markers stays yours.
4. The skill at `~/.claude/skills/backant-memory/SKILL.md`.
5. The hooks in `~/.claude/settings.json`: SessionStart, UserPromptSubmit, PreToolUse on the Agent tool (a subagent gets the recall and the code for its own prompt), PostToolUse on AskUserQuestion (your answers are saved), PreCompact and SessionEnd. Run `install` again after an update: it adds new hooks and replaces the entries of an older path.

## Other agents

`print-config` prints ready-to-paste snippets and the stdio entry is the one to prefer: each session spawns its own server and the store is scoped to that session's working directory. Agents that only speak HTTP use the streamable-HTTP entry with the bearer token.

```bash
backant-memory print-config                 # stdio and http
backant-memory print-config --client claude # stdio only
```

Currently the HTTP endpoint serves one global store, because an HTTP session carries no working directory to resolve a repo from. Repo scoping over HTTP through MCP roots is what we are working on next, and until it lands repo isolation is on the stdio path.

### Your own agent harness

If your agent runs outside Claude Code, for example an agent you built on pi or another SDK, you probably want the same memory with the same hooks. Run `backant-memory hook <event>` at the moments where Claude Code runs its hooks and give it one JSON object on standard input. It prints the text that Claude Code would put into the context, and you add that text to the context of your model. It always exits 0 and prints only what there is to add.

| Event | When you call it | What happens |
|---|---|---|
| `session-start` | a session or a work block starts | prints the brief of a plan in flight and the most important rows |
| `prompt` | a new message for your agent arrives | prints the matching rows, and with `"from_owner": true` it saves the owner's words the way it saves what you type in Claude Code |
| `agent` | your agent starts a sub agent | prints the rows for the brief of the sub agent and saves nothing |
| `session-end` | the session ends | saves the `summary` that you give it |
| `compact` | your agent compacts its context | saves the `summary` and lets the rows show again |

```bash
echo '{"session_id":"block-12","origin":"https://employee.local/jonas","prompt":"Please send me the weekly report every Friday.","from_owner":true}' \
  | backant-memory hook prompt
```

`origin` names the store when your agent works in a folder that is not a git repository. The tools run inside your program as well: `buildMemoryServer` from the package gives you each tool with its schema through `listTools()`, and `callTool(name, input)` runs it.

When your agent runs on a machine with no Ollama, set `BACKANT_MEMORY_EMBED_URL` to an embedding server in the OpenAI format and `BACKANT_MEMORY_EMBED_KEY` to its key. With neither Ollama nor a server the memory finds the rows by their words.

## Configuration

Everything is optional and read from the environment.

| Variable | Default | Notes |
|---|---|---|
| `BACKANT_MEMORY_HOME` | `~/.claude/kairos` | data home, shared with backant-kairos; set it where your agent runs and also when you run `install`, which gives it to the launchd service |
| `BACKANT_MEMORY_PORT` | `41414` | daemon port |
| `BACKANT_MEMORY_OLLAMA_URL` | `http://127.0.0.1:11434` | local Ollama; falls back to `KAIROS_OLLAMA_URL` |
| `BACKANT_MEMORY_EMBEDDING_MODEL` | `qwen3-embedding:0.6b` | falls back to `KAIROS_EMBEDDING_MODEL` |
| `BACKANT_MEMORY_EMBED_URL` | unset | an embedding server in the OpenAI format, such as `https://models.example.com/v1`, in place of Ollama; it gets up to 20 texts in one request, each cut to 10,000 characters |
| `BACKANT_MEMORY_EMBED_KEY` | unset | the key of that server, sent only as `Authorization: Bearer` |
| `BACKANT_MEMORY_TOOLS` | `core` for stdio, `full` for http | tool profile |
| `BACKANT_MEMORY_CODE` | `on` | `off` leaves the current code out of the prompt and keeps the recall; in a repository with a few hundred MB of source the hook pauses the code for a day by itself after two slow searches |
| `BACKANT_MEMORY_SAID` | `on` | saves what you type in a session; `off` stops it and what is stored already still comes back; `all` also saves the prompts of `claude -p` and of apps built on the Agent SDK, for an app where a person types |
| `BACKANT_MEMORY_DB` | unset | `serve` only: pin one store file and skip repo resolution |

A store remembers the embedding model it was built with and refuses a different one, so vector recall stays consistent across devices. Embeddings are computed on your machine through Ollama and the store is a SQLite file under your home directory.

### Move your memories to another data home

0.4.1 wrote to `~/.claude/kairos` also when `BACKANT_MEMORY_HOME` was set. `backant-memory doctor` tells you when that folder still holds stores. Close all agent sessions, then:

```bash
launchctl bootout gui/$(id -u)/io.backant.memory
mkdir -p "$BACKANT_MEMORY_HOME/memory/before-move"
mv "$BACKANT_MEMORY_HOME"/memory/ns-* "$BACKANT_MEMORY_HOME/memory/before-move/"
mv ~/.claude/kairos/memory/ns-* "$BACKANT_MEMORY_HOME/memory/"
backant-memory install
```

`before-move` then holds only the session summaries that the 0.4.1 hooks wrote.

## Uninstall

```bash
backant-memory uninstall
```

Boots the service out, removes the plist and strips only the content inside its own markers and keys, and your memories, the skill directory and `autoCompactWindow` stay.

## Shared with kairos

The store under `BACKANT_MEMORY_HOME` is shared with backant-kairos, which carries its own copy of the memory engine for now. Both read and write it, so the schema moves forward only through the versioned migrations in `src/memory/migrations/` and a version-skew guard refuses to open a store written by a newer schema, and [CONTRIBUTING.md](./CONTRIBUTING.md) has the rules for touching it.

## Contributing

Issues and pull requests are welcome at [github.com/backant-io/backant-memory](https://github.com/backant-io/backant-memory). [CONTRIBUTING.md](./CONTRIBUTING.md) has the setup, the project layout, how the tests are organised and how a release goes out, and [CHANGELOG.md](./CHANGELOG.md) has what changed per version.

## Agent Office

We also build [Agent Office](https://agentofficehq.com): AI employees for every department.

## License

Elastic-2.0. See [LICENSE](./LICENSE).
