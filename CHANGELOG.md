# Changelog

Versions follow the git tags and GitHub Releases. 0.3.0 and 0.4.0 were tagged on GitHub and reached npm together with 0.4.1.

## 0.6.0 (2026-12-24)

Changes:

- `backant-memory hook <event>` gives any other agent harness the hooks of Claude Code: `session-start`, `prompt`, `agent`, `session-end` and `compact`, each with one JSON object on standard input. Each event runs the same functions as the Claude Code hook of that moment. The words of a prompt are saved only with `from_owner: true`. `origin` names the store of a folder that is not a git repository. The session start of a harness shows no "Last session" part, and a session summary is the text that the harness gives.
- Embeddings can come from a server in the OpenAI format: `BACKANT_MEMORY_EMBED_URL` and `BACKANT_MEMORY_EMBED_KEY`. Each text is cut to 10,000 characters, and a batch sends 20 texts in one request. An error names only the status of the server. An empty `BACKANT_MEMORY_OLLAMA_URL` with no server makes the memory find by words at once.
- The package exports `buildMemoryServer`. Its `listTools()` gives each tool of the profile with its schema, so that a host can give the tools to its model in process.

## 0.5.0 (2026-12-23)

Upgrade notes:

- Run `backant-memory install` after the update. It adds the new PreToolUse and PostToolUse hooks, and with `BACKANT_MEMORY_HOME` set it gives this folder to the service.
- `serve`, the shell verbs and `install` now use `BACKANT_MEMORY_HOME`. 0.4.1 ignored it and wrote to `~/.claude/kairos/memory`. If you set this variable, the rows from before do not show until you move them: see "Move your memories to another data home" in the README.
- Each repo without a github.com origin has its own memory. In 0.4.1 all of them shared one, and each saw the rows of the others. Old rows go to the repo that their sources name with a full path. The others stay in the store and do not show: `backant-memory adopt` lists them, `backant-memory adopt --all` or `adopt <id>` gives them to the repo of the folder.
- A github.com remote with a user name or token in the URL, with `http://` or with a trailing slash is now `owner/repo`. Rows that 0.4.1 wrote for such a checkout stay in `ns-__local__.db`, and `adopt` copies them.

- `backant-memory backfill --write` saves what you told Claude Code in the sessions of the last 30 days, so the new recall of your own words has something to find on the first day.

Changes:

- What you tell your agent is saved by the prompt hook, word for word: decisions, rules and facts, and your answers to its questions (AskUserQuestion). Before, the agent had to decide to save it, and in our test it saved 13 of 20 facts. A later session gets them back with date and time, in places of their own, and a later message replaces an earlier one. The two best matches bring the nearest later message with them, because a new value often has other words than your question. The decay sweep keeps them. `backant-memory said` lists what is saved, `forget <id>` deletes it, and `BACKANT_MEMORY_SAID=off` switches this off. Only what a person types is saved: no headless prompt (`claude -p`, the Agent SDK; `BACKANT_MEMORY_SAID=all` saves these too), no scheduled prompt, no pasted text and no prompt that another hook blocked. A password that a sentence tells becomes `[redacted]`.
- Only `memory_write` and `memory_recall` are in each session of Claude Code, and it loads the other seven tools when a session needs one: `install` no longer sets `alwaysLoad`, and the server names the two. All nine added 2,171 tokens to each model call, 10% of a short session, and the two add 530. For clients that load all tools the list is 41% smaller: 7,636 to 4,497 characters, with the same names and parameters.
- The instructions in `CLAUDE.md` are shorter and ask for no extra memory turns: no `memory_reinforce` call after each useful hit, and a save goes together with another tool call.
- `memory_graph` propose works without `dream_source_id`. Before, it failed with a database error. `procedure` and `memory_graph` name the fields that a call omits.
- The prompt hook also adds the current code that a prompt is about: up to 8 functions from the working tree and the places of the functions they call, at most 9,900 characters together with the recall. Two git calls and a ranking select it, no model and no index. A prompt that is not about code in the repo gets none.
- The embedding model decides if a prompt is about the code that the words found. In 497 real prompts of one developer two times as many prompts with useful code get it (66%, before 32%). It needs about 60 ms. With no model, or a model that is too slow, the words decide as before.
- The code also comes with a prompt in German, French, Spanish, Italian or Dutch, and the frequent words of these languages no longer find unrelated memories.
- The code in the prompt follows your `Read(...)` rules in `permissions.deny` (user, project, local and managed settings), and a secret in it becomes `[redacted]`. `BACKANT_MEMORY_CODE=off` switches the code off.
- In a repository that is too large to search in 2 seconds the prompt hook leaves the code out for a day after two slow prompts.
- A PreToolUse hook on the Agent tool gives a subagent the recall and the code for its own prompt.
- The session-start digest shows at most 6 rows of 300 characters. Headless sessions (`claude -p`, the Agent SDK) get only the handoff brief.
- No recall for text that Claude Code sends as a prompt: the end of a background task, a subagent report, a shell command. In one real store these were two of three recalls.
- After a compaction the recall shows rows and code again that the session had seen before.
- Recall says which cited lines changed since the row was written.
- Secrets are redacted before a text is stored or embedded. `backant-memory forget <id>` or `forget --match "<text>"` deletes rows for good, also in the store that 0.4.1 shared between repos.
- The session summary shows the last message that you typed as the last request, also when you typed it while the agent was working. In 8 of 38 real sessions it showed an older one.
- `usage` reports the tokens of the automatic recall and how many cited files were then opened.
- The recall finds more of what a prompt needs: the cue has the question form that the embedding model was trained with, the cosine has the largest weight (1.2), an episode gets no bonus for its surprise weight, function words are not in the keyword query, and a prompt shows only entries above a limit. In 200 real prompts with labelled entries it found 94% of the entries that the agent had to know (before 74%) with 19% fewer characters.
- `doctor` checks each hook event, its file and double entries, and the data home of the service. An update keeps the port and the data home of the service.
- Recall on each prompt shows up to 900 characters and 3 cited files per hit.
- The hooks use the memory of the folder where the session started. Before, they followed each `cd` of the agent, also into another repo.
- A git that does not answer in time gives an error. Before, the text went to the store of another place.
- The store file is readable only for your user account.
- `install --compact-window <tokens>` sets `autoCompactWindow` in the Claude Code settings. It refuses a window smaller than two times the fixed part of your newest sessions.
- `doctor` shows the fixed part (first call, number and tokens of the tools) and warns when it is more than half of the window.
- When the tools fill the context and a session compacts again after less than 20 calls, one message tells you. The model does not see it.
- Before a compaction the summary is asked to keep your standing instructions, open tasks, decisions and ids. After it, the session gets back the last request, the files changed and read, and the commands that worked.
- With a Node from Homebrew, the hooks and the service now start with `/opt/homebrew/bin/node`. Before, they kept the folder of the version, and the next `brew upgrade node` stopped the complete memory. Run `backant-memory install` one time to get the new path; `doctor` shows a Node that is not there.
- `install`, `uninstall`, `doctor` and `usage` follow `CLAUDE_CONFIG_DIR`. Before, they used `~/.claude`, and a session with another folder had no memory.
- `install` writes a settings file complete or not at all. With a full disk the old way cut `~/.claude.json`, which holds the login and the projects.
- `install` downloads the embedding model when Ollama does not have it, and the service checks it. Before, nothing did, and each save of a new user failed with a 404 until they pulled the model by hand.
- `install` works on Linux: hooks, skill and MCP server, with no always-on service. Before, it stopped at `launchctl` and registered nothing.
- `doctor` checks Ollama and the embedding model. The service uses `BACKANT_MEMORY_OLLAMA_URL` too.
- The search log (`recall_trace`) keeps 30 days. Each recall deletes up to 200 older rows. This limit was only in the code and nothing used it: in one real store the old log and the old cache were 80% of 216 MB.
- When Ollama is down, each kind of memory is saved and recall finds it by its words. The next save with Ollama adds the missing vectors. Before, the save failed, the recall was empty and the session summary was lost.
- A local Ollama is used as it is; Docker is only necessary to start one.
- The daemon no longer stops after its first `/digest` request.
- The digest is no longer empty when the active `task_state` has no `touched` list.
- The global store of the HTTP daemon is in `BACKANT_MEMORY_HOME`.
- `memory_recall` with a larger `k` no longer returns the shorter cached list.
- A cut text no longer ends with half of an emoji.
- Session summaries and recall keep no text that tries to give orders to an agent, no tags and no hidden characters.
- Patched versions of the MCP SDK and its web server parts.

## 0.4.1 (2026-09-24)

- WAL journal mode, `busy_timeout` and reconnect-and-retry on `SQLITE_BUSY` for the shared namespace database (#10, fixes #8).
- launchd: boot the loaded job out before bootstrap.
- The session-summary test reads the latest summary with the same fixed clock it was written with.

## 0.4.0 (2026-08-18)

- Nine core tools as the stdio default: `memory_recall`, `memory_write`, `memory_write_episode`, `memory_reinforce`, `memory_edit`, `memory_graph`, `procedure`, `task_state`, `memory_maintain`.
- Every pre-0.4 tool name stays reachable behind `serve --tools full` (the HTTP daemon default) or `BACKANT_MEMORY_TOOLS=full`.
- `memory_recall` returns `{hits, count, note?}` and an empty result carries a note.
- ltm ids are scoped to the repo and retry on a primary-key conflict (#7).

## 0.3.0 (2026-08-18)

- `alwaysLoad: true` on the MCP entry written by `install`, so the tools are loaded in every session.
- UserPromptSubmit hook: every prompt is a cue and the top hits are injected as `## Memory recall - <repo>` with tier, type, age and id. Skips slash and trivial prompts, shows a hit once per session, 2.5 s hard deadline, warm path through the daemon's new `/recall`.
- PreCompact and SessionEnd hook: one deterministic `session_summary` row per session, shown at session start as "Last session - resume here".
- `backant-memory usage`: adoption report from Claude Code transcripts.
- Recall hits carry `created` and `last_reinforced`; the hooks honour `BACKANT_MEMORY_HOME`; `doctor` checks alwaysLoad and all hooks.

## 0.2.1 (2026-08-10)

- `postinstall` rewrites the launchd plist only when it owns it. Dependency installs and nested global installs leave an existing service untouched (#3).

## 0.2.0 (2026-08-05)

- Library export surface (`.`, `./tools`, `./docker`, `./ollama`, `./package.json`) with type declarations.
- Versioned forward-only migrations with a `schema_migrations` ledger, a `schema_version` stamp and a runtime skew guard, replacing the sha256 schema freeze.
- The session-start hook injects the handoff brief.
- The publish workflow gates on the test suite.

## 0.1.0 (2026-07-03)

- First release: the memory engine with its 24 tools as an MCP server over stdio and HTTP, repo-scoped stores, local embeddings through Ollama, a launchd service with a bearer token, the session-start recall hook, and `install`, `doctor`, `status` and `print-config`.
