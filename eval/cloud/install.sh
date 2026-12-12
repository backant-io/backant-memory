#!/usr/bin/env bash
# Setup for a Grok/Cursor cloud agent that hill-climbs backant-memory.
#   install.sh base   toolchains and git identity (environment "baseInstall", saved in the snapshot)
#   install.sh deps   project build and task repos (environment "install", each VM start)
# No secrets here: ANTHROPIC_API_KEY comes from the dashboard secrets; the git
# identity comes from GIT_USER_NAME / GIT_USER_EMAIL set by the personal environment.
set -euo pipefail
cd "$(dirname "$0")/../.."
mode="${1:-deps}"

if [ "$mode" = "base" ]; then
  # Commits are in the owner's name only, with a plain message.
  if [ -n "${GIT_USER_NAME:-}" ] && [ -n "${GIT_USER_EMAIL:-}" ]; then
    git config --global user.name "$GIT_USER_NAME"
    git config --global user.email "$GIT_USER_EMAIL"
  fi
  hooks="$HOME/.githooks"
  mkdir -p "$hooks"
  cat > "$hooks/commit-msg" <<'HOOK'
#!/usr/bin/env bash
# Strip agent attribution: no co-author lines, no "made/generated with" lines.
f="$1"
grep -viE '^(co-authored-by:|generated with|made with)' "$f" > "$f.clean" || true
mv "$f.clean" "$f"
HOOK
  chmod +x "$hooks/commit-msg"
  cp "$hooks/commit-msg" "$hooks/prepare-commit-msg"
  git config --global core.hooksPath "$hooks"

  command -v claude >/dev/null || npm install -g --silent @anthropic-ai/claude-code
  command -v uvx >/dev/null || { curl -LsSf https://astral.sh/uv/install.sh | sh; }
  command -v ollama >/dev/null || { curl -fsSL https://ollama.com/install.sh | sh; }
  (pgrep -x ollama >/dev/null || (ollama serve >/tmp/ollama.log 2>&1 &)); sleep 3
  ollama pull qwen3-embedding:0.6b
  echo "base done"
  exit 0
fi

npm ci --silent
npm run build --silent
node eval/run.mjs prepare --tasks eval/tasks/public-dev.jsonl
node eval/run.mjs prepare --tasks eval/tasks/public-test.jsonl
echo "deps done"
