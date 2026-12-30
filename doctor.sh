#!/usr/bin/env bash
# Atlascode diagnostics: runtime, providers (live model listing), sandbox, storage.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.bun/bin:$PATH"
if [ -f .env ]; then set -a; . ./.env; set +a; fi
exec bun run src/index.ts doctor "$@"
