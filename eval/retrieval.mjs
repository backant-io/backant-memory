#!/usr/bin/env node
// Retrieval check without an LLM: for each task whose evidence names memory ids,
// is a gold id in the top-k the prompt hook would inject? Reports hit@k and MRR.
//   node eval/retrieval.mjs <tasks.jsonl> [port] [k]
// Needs an eval daemon (BACKANT_MEMORY_HOME token) on the port.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [tasksPath, port = process.env.BACKANT_MEMORY_PORT ?? "41515", kArg = "10"] = process.argv.slice(2);
const k = Number(kArg);
const token = readFileSync(join(process.env.BACKANT_MEMORY_HOME, "memory", ".backant-memory-token"), "utf8").trim();
const tasks = readFileSync(tasksPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
let n = 0, at4 = 0, atk = 0, rr = 0;
for (const t of tasks) {
  const gold = (t.evidence ?? []).filter((e) => /^(ltm|stm)_/.test(e));
  if (!gold.length) continue;
  n++;
  const url = `http://127.0.0.1:${port}/recall-prompt?cwd=${encodeURIComponent(t.repo_dir)}&cue=${encodeURIComponent(t.prompt.replace(/\s+/g, " ").slice(0, 600))}&k=${k}&caller=eval`;
  const j = await (await fetch(url, { headers: { Authorization: `Bearer ${token}` } })).json();
  const ids = (j.hits ?? []).map((h) => h.id);
  const rank = ids.findIndex((id) => gold.includes(id)) + 1;
  if (rank && rank <= 4) at4++;
  if (rank) { atk++; rr += 1 / rank; }
  console.log(`${t.id} rank=${rank || "-"} top4=${(j.hits ?? []).slice(0, 4).map((h) => `${h.type}`).join(",")}`);
}
console.log(`tasks with gold ids: ${n}; hit@4 ${at4}/${n}; hit@${k} ${atk}/${n}; MRR@${k} ${(rr / n).toFixed(2)}`);
