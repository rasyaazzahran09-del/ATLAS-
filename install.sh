#!/usr/bin/env bash
# Atlascode installer for Ubuntu VPS and Android Termux.
# Usage: ./install.sh   (then: ./start.sh)
set -euo pipefail
cd "$(dirname "$0")"

echo "== atlascode installer =="
echo "platform: $(uname -s) $(uname -m)"

# 1. Runtime: Bun is required (Bun >= 1.3).
if ! command -v bun >/dev/null 2>&1; then
  echo "Bun not found — installing Bun..."
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL https://bun.sh/install | bash
  else
    echo "ERROR: curl is required to install Bun. Install curl first:" >&2
    echo "  Ubuntu/VPS: sudo apt-get update && sudo apt-get install -y curl git" >&2
    echo "  Termux:     pkg install curl git" >&2
    exit 1
  fi
  export PATH="$HOME/.bun/bin:$PATH"
  # Persist PATH for future shells when possible.
  if [ -f "$HOME/.bashrc" ] && ! grep -q '.bun/bin' "$HOME/.bashrc" 2>/dev/null; then
    echo 'export PATH="$HOME/.bun/bin:$PATH"' >> "$HOME/.bashrc"
  fi
fi
export PATH="$HOME/.bun/bin:$PATH"
echo "bun: $(bun --version)"

# 2. Optional system tools (best-effort, platform aware).
if command -v pkg >/dev/null 2>&1; then
  echo "Termux detected — installing git if missing..."
  pkg install -y git >/dev/null 2>&1 || true
  echo "NOTE: Docker/bubblewrap sandboxes are unavailable on Termux; atlascode will use restricted execution (command policy + env scrubbing + workspace confinement — not full isolation)."
elif command -v apt-get >/dev/null 2>&1; then
  if [ "$(id -u)" = "0" ] || command -v sudo >/dev/null 2>&1; then
    echo "Ubuntu/Debian detected — installing git + bubblewrap if missing (best-effort)..."
    SUDO=""; [ "$(id -u)" != "0" ] && SUDO="sudo"
    $SUDO apt-get update -qq && $SUDO apt-get install -y -qq git bubblewrap >/dev/null 2>&1 || \
      echo "WARN: apt install failed (offline?); continuing without bubblewrap."
  fi
fi

# 3. Dependencies.
echo "installing dependencies..."
bun install

# 4. Config dirs, .env, database migration + health check.
mkdir -p "${ATLASCODE_HOME:-$HOME/.atlascode}/sessions"
if [ ! -f .env ]; then
  cp .env.example .env
  echo "created .env from .env.example — add your provider keys there (or via /provider key in the REPL)."
fi
echo "running migrations + doctor..."
bun run src/index.ts doctor || true

cat <<'NEXT'

Done. Next steps:
  ./start.sh                interactive TUI
  ./start.sh repl           line REPL with /provider, /model, /sessions ...
  ./start.sh serve          API server + dashboard on http://127.0.0.1:4096
  bun run src/index.ts -p "explain this repo"   headless one-shot

Set at least one provider key (OPENAI_API_KEY, ANTHROPIC_API_KEY,
GEMINI_API_KEY, DEEPSEEK_API_KEY, OPENROUTER_API_KEY, ROUTER9_API_KEY,
FREEAPI_API_KEY, ZELAPI_API_KEY) or run a local Ollama server.
NEXT
