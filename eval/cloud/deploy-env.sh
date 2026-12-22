#!/usr/bin/env bash
# Deploy the personal Grok/Cursor cloud environment for backant-memory.
# The git identity is read from this checkout's git config and goes only into the
# personal environment (not into the public repo).
set -euo pipefail
cd "$(dirname "$0")/../.."
name="$(git config user.name)"; email="$(git config user.email)"
[ -n "$name" ] && [ -n "$email" ] || { echo "git user.name/user.email not set" >&2; exit 1; }
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
python3 - "$name" "$email" > "$tmp/environment.json" <<'PY'
import json, shlex, sys
name, email = sys.argv[1], sys.argv[2]
ident = f"GIT_USER_NAME={shlex.quote(name)} GIT_USER_EMAIL={shlex.quote(email)}"
print(json.dumps({
    "name": "memory-hillclimb",
    "baseInstall": f"{ident} bash eval/cloud/install.sh base",
    "install": f"{ident} bash eval/cloud/install.sh deps",
    "start": "pgrep -x ollama >/dev/null || (ollama serve >/tmp/ollama.log 2>&1 &)",
    "disableAllMcpServers": True,
}, indent=2))
PY
grok env deploy "$tmp/environment.json" --repo https://github.com/backant-io/backant-memory --name memory-hillclimb
