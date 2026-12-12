#!/usr/bin/env bash
# Start one Grok cloud agent per track in eval/cloud/tracks.json.
#   eval/cloud/launch.sh                 all tracks except integrator
#   eval/cloud/launch.sh integrator k-and-length   only these tracks
# Each agent gets eval/cloud/GOAL.md plus its track and fixed eval runner env.
# Run from a pushed branch. Fixed models (override with env):
#   EVAL_AGENT JUDGE_AGENT EVAL_MODEL JUDGE_MODEL GROK_MODEL
set -euo pipefail
cd "$(dirname "$0")/../.."
model="${GROK_MODEL:-grok-4.7-high}"
eval_agent="${EVAL_AGENT:-grok}"
eval_model="${EVAL_MODEL:-grok-4.7-medium-fast}"
judge_agent="${JUDGE_AGENT:-grok}"
judge_model="${JUDGE_MODEL:-grok-4.7-high}"
log="eval/cloud/launched.jsonl"
mkdir -p eval/cloud
export EVAL_AGENT="$eval_agent" EVAL_MODEL="$eval_model" JUDGE_AGENT="$judge_agent" JUDGE_MODEL="$judge_model"
python3 - "$@" <<'PY' | while IFS=$'\t' read -r id msgfile; do
import json, os, sys, tempfile
tracks = json.load(open("eval/cloud/tracks.json"))
want = set(sys.argv[1:])
# Default: skip integrator (this machine's job). Explicit ids still launch.
if not want:
    tracks = [t for t in tracks if t["id"] != "integrator"]
goal = open("eval/cloud/GOAL.md").read()
fixed = (
    f"\nFixed eval runner (do not change):\n"
    f"EVAL_AGENT={os.environ['EVAL_AGENT']}\n"
    f"EVAL_MODEL={os.environ['EVAL_MODEL']}\n"
    f"JUDGE_AGENT={os.environ['JUDGE_AGENT']}\n"
    f"JUDGE_MODEL={os.environ['JUDGE_MODEL']}\n"
)
for t in tracks:
    if want and t["id"] not in want:
        continue
    f = tempfile.NamedTemporaryFile("w", delete=False, suffix=".md")
    f.write(f"{goal}\nTrack id: {t['id']}\nYour branch: hillclimb/{t['id']}\nFocus: {t['focus']}\n{fixed}")
    f.close()
    print(f"{t['id']}\t{f.name}")
PY
  out="$(grok cloud send --model "$model" --format json -m "$(cat "$msgfile")" < /dev/null | python3 -c 'import sys,json; r=sys.stdin.read()
try: print(json.dumps(json.loads(r)))
except Exception: print(json.dumps(r.strip()))')"
  rm -f "$msgfile"
  printf '{"track":"%s","started":"%s","eval_agent":"%s","eval_model":"%s","judge_agent":"%s","judge_model":"%s","agent":%s}\n' \
    "$id" "$(date -u +%FT%TZ)" "$eval_agent" "$eval_model" "$judge_agent" "$judge_model" "$out" >> "$log"
  echo "started $id"
done
