#!/usr/bin/env bash
# Atlascode launcher. Usage:
#   ./start.sh              interactive TUI
#   ./start.sh repl         REPL with slash commands
#   ./start.sh serve        API server + dashboard
#   ./start.sh -p "prompt"  headless turn
#   ./start.sh doctor|providers|...
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.bun/bin:$PATH"
if [ -f .env ]; then set -a; . ./.env; set +a; fi
if ! command -v bun >/dev/null 2>&1; then
  echo "bun not found — run ./install.sh first" >&2
  exit 1
fi
MODE="${1:-tui}"
case "$MODE" in
  tui)  exec bun run src/index.ts ;;
  repl) shift; exec bun run src/index.ts repl "$@" ;;
  serve) shift; exec bun run src/index.ts serve "$@" ;;
  *)    exec bun run src/index.ts "$@" ;;
esac
