// Guards against an arm that is silently the same as "none": a hook that stops
// with an error (a build without its packages) leaves a normal answer and exit 0.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Start each hook of the arm one time on an empty store. Stop when one fails.
export function wantHooks(name, a) {
  const home = mkdtempSync(join(tmpdir(), "memhook-"));
  const env = { ...process.env, ...a.env };
  // Port 9 has no daemon: the probe reads and writes only the empty store.
  if (a.env?.BACKANT_MEMORY_HOME) Object.assign(env, { BACKANT_MEMORY_HOME: home, BACKANT_MEMORY_PORT: "9" });
  try {
    for (const [event, groups] of Object.entries(a.hooks ?? {})) for (const h of groups.flatMap((g) => g.hooks)) {
      const input = JSON.stringify({ hook_event_name: event, session_id: "probe", cwd: home, prompt: "Which file starts the server of this repo?", source: "startup", tool_name: "Read", tool_input: { file_path: "a.ts" }, last_assistant_message: "" });
      const r = spawnSync("sh", ["-c", h.command], { cwd: home, env, input, encoding: "utf8", timeout: (h.timeout ?? 10) * 1000 });
      if (r.status !== 0) throw new Error(`arm ${name}: the ${event} hook stops with exit ${r.status ?? r.signal}: ${h.command}\n${String(r.stderr).slice(-600)}`);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
}

// How many memories a store holds: rows for our databases, else files with content.
export async function storeRows(dir) {
  const files = existsSync(dir) ? readdirSync(dir, { recursive: true }).map((f) => join(dir, String(f))) : [];
  const dbs = files.filter((f) => /\/ns-[^/]*\.db$/.test(f));
  if (!dbs.length) return files.filter((f) => /\.(md|jsonl|db|sqlite3?)$/.test(f) && statSync(f).size > 0).length;
  const { createClient } = await import("@libsql/client");
  let n = 0;
  for (const f of dbs) {
    const db = createClient({ url: `file:${f}` });
    try { n += Number((await db.execute("SELECT count(*) AS n FROM memory WHERE type <> 'session_summary'")).rows[0].n); } finally { db.close(); }
  }
  return n;
}

// The result line of a run, and what went wrong on the way to it.
export function readTrace(out) {
  const t = { result: null, hook_errors: 0, recall_chars: 0, api_retries: 0, retry_ms: 0, mcp_failed: 0, calls: [] };
  for (const line of out.split("\n")) {
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (j.type === "result") t.result = j;
    // What the turns are for: one list per message, "Read src/a.ts:10+40".
    else if (j.type === "assistant") {
      const uses = (j.message?.content ?? []).filter((c) => c.type === "tool_use").map(({ name, input: i = {} }) => `${name} ${i.file_path ?? i.command ?? i.pattern ?? i.description ?? ""}${i.offset ? `:${i.offset}+${i.limit ?? ""}` : ""}`.slice(0, 200));
      if (uses.length) t.calls.push({ id: j.message.id, uses });
    }
    else if (j.subtype === "api_retry") { t.api_retries++; t.retry_ms += j.retry_delay_ms ?? 0; }
    else if (j.subtype === "init") t.mcp_failed += (j.mcp_servers ?? []).filter((m) => m.status === "failed").length;
    else if (j.subtype === "hook_response") {
      if (j.outcome !== "success" || j.exit_code) t.hook_errors++;
      if (j.hook_event === "UserPromptSubmit" || j.hook_event === "SessionStart") t.recall_chars += (j.stdout ?? "").length;
    }
  }
  return t;
}
