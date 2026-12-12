#!/usr/bin/env bash
# Start one Grok cloud agent per track in eval/cloud/tracks.json.
#   eval/cloud/launch.sh                 all 30 tracks
#   eval/cloud/launch.sh integrator k-and-length   only these tracks
# Each agent gets eval/cloud/GOAL.md plus its track. Run from a pushed branch.
set -euo pipefail
cd "$(dirname "$0")/../.."
model="${GROK_MODEL:-grok-4.7}"
log="eval/cloud/launched.jsonl"
python3 - "$@" <<'PY' | while IFS=$'\t' read -r id msgfile; do
import json, sys, tempfile
tracks = json.load(open("eval/cloud/tracks.json"))
want = set(sys.argv[1:])
goal = open("eval/cloud/GOAL.md").read()
for t in tracks:
    if want and t["id"] not in want:
        continue
    f = tempfile.NamedTemporaryFile("w", delete=False, suffix=".md")
    f.write(f"{goal}\nTrack id: {t['id']}\nYour branch: hillclimb/{t['id']}\nFocus: {t['focus']}\n")
    f.close()
    print(f"{t['id']}\t{f.name}")
PY
  out="$(grok cloud send --model "$model" --format json -m "$(cat "$msgfile")" < /dev/null | python3 -c 'import sys,json; r=sys.stdin.read()
try: print(json.dumps(json.loads(r)))
except Exception: print(json.dumps(r.strip()))')"
  rm -f "$msgfile"
  printf '{"track":"%s","started":"%s","agent":%s}\n' "$id" "$(date -u +%FT%TZ)" "$out" >> "$log"
  echo "started $id"
done
