#!/usr/bin/env bash
# Setup for a Grok/Cursor cloud agent that hill-climbs backant-memory.
#   install.sh base   toolchains and git identity (environment "baseInstall", saved in the snapshot)
#   install.sh deps   project build and task repos (environment "install", each VM start)
# No secrets here: XAI_API_KEY comes from the dashboard runtime secrets (required for
# EVAL_AGENT=grok). The git identity comes from GIT_USER_NAME / GIT_USER_EMAIL set by
# the personal environment.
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

  # Eval agent CLI (EVAL_AGENT=grok). Keep PATH updated for non-login shells.
  if ! command -v grok >/dev/null; then
    curl -fsSL https://x.ai/cli/install.sh | bash
  fi
  export PATH="${HOME}/.grok/bin:${PATH}"
  grep -q '.grok/bin' "${HOME}/.bashrc" 2>/dev/null || echo 'export PATH="$HOME/.grok/bin:$PATH"' >> "${HOME}/.bashrc"
  grep -q '.grok/bin' "${HOME}/.profile" 2>/dev/null || echo 'export PATH="$HOME/.grok/bin:$PATH"' >> "${HOME}/.profile"
  command -v grok >/dev/null || { echo "grok CLI install failed" >&2; exit 1; }
  grok --version

  command -v uvx >/dev/null || { curl -LsSf https://astral.sh/uv/install.sh | sh; }
  # claude-mem's worker is a bun script (eval system "claude-mem").
  if ! command -v bun >/dev/null && [ ! -x "${HOME}/.bun/bin/bun" ]; then
    curl -fsSL https://bun.sh/install | bash
  fi
  export BUN_INSTALL="${HOME}/.bun"
  export PATH="${BUN_INSTALL}/bin:${PATH}"
  grep -q '.bun/bin' "${HOME}/.bashrc" 2>/dev/null || echo 'export PATH="$HOME/.bun/bin:$PATH"' >> "${HOME}/.bashrc"
  grep -q '.bun/bin' "${HOME}/.profile" 2>/dev/null || echo 'export PATH="$HOME/.bun/bin:$PATH"' >> "${HOME}/.profile"
  command -v ollama >/dev/null || { curl -fsSL https://ollama.com/install.sh | sh; }
  (pgrep -x ollama >/dev/null || (ollama serve >/tmp/ollama.log 2>&1 &)); sleep 3
  ollama pull qwen3-embedding:0.6b
  echo "base done"
  exit 0
fi

# Runtime secret required for headless eval runs (never commit a key).
if [ -z "${XAI_API_KEY:-}" ]; then
  echo "XAI_API_KEY is missing. Add it as a cloud runtime secret, then restart." >&2
  exit 1
fi
export PATH="${HOME}/.grok/bin:${PATH}"
command -v grok >/dev/null || { echo "grok CLI not on PATH; re-run install.sh base" >&2; exit 1; }

npm ci --silent
npm run build --silent
node eval/run.mjs prepare --tasks eval/tasks/public-dev.jsonl
node eval/run.mjs prepare --tasks eval/tasks/public-test.jsonl
echo "deps done"
