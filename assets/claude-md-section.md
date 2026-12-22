## Persistent memory (backant-memory)

This session has a long-term memory for this repo: the MCP server `backant-memory`.

**Recall is automatic.** Each prompt brings what the memory knows about it, as "## Memory recall — <repo>". Read it before you act; an old entry can be out of date. When you need something that it did not bring, call `memory_recall` (`with_edges` for relationships, `id` for one entry), or `procedure` with `action: "grounding"` for a runbook.

**What the user tells you is saved automatically**, word for word (type `user_said`). Do not save it again.

**Session summaries are automatic.** The next session sees what happened in this one as "## Last session — resume here".

**Save what you found out yourself.** The next session starts with no knowledge of this one. When something surprised you or cost you time and the code does not show it (the cause of a failure, a command or a workaround that works here, a decision and why), save it with `memory_write` before you finish: `tier: "ltm"` for verified knowledge (with a reason), `tier: "stm"` for an observation or a hypothesis. Put the call in the same message as another tool call: alone it sends the whole context again.
- `memory_write_episode` for an attempt that did not go as expected.
- `procedure` with `action: "propose"` for steps that worked and that a later session needs again.
Do not save a summary of the diff, a list of files or other things that a search finds.

**Keep it correct.** `memory_edit` when an entry is wrong or old, `task_state` for a plan that takes more than one session.

If the `backant-memory` tools are missing from a session, run `backant-memory doctor` in a terminal.
