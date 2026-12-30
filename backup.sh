#!/usr/bin/env bash
# Backup atlascode config, credentials, sessions database, and .env.
# Usage: ./backup.sh [output-dir]   (default: ./backups/atlascode-backup-<timestamp>)
set -euo pipefail
cd "$(dirname "$0")"
OUT="${1:-./backups/atlascode-backup-$(date +%Y%m%d-%H%M%S)}"
HOME_DIR="${ATLASCODE_HOME:-$HOME/.atlascode}"
mkdir -p "$OUT"
[ -f .env ] && cp .env "$OUT/env.backup" || true
[ -f atlascode.json ] && cp atlascode.json "$OUT/" || true
if [ -d "$HOME_DIR" ]; then
  cp -R "$HOME_DIR" "$OUT/atlascode-home"
  echo "backed up $HOME_DIR -> $OUT/atlascode-home (contains auth.json + sessions.db; treat as secret)"
else
  echo "no atlascode home at $HOME_DIR to back up" >&2
fi
echo "backup written to $OUT"
echo "restore: copy atlascode-home back to $HOME_DIR and .env back to ./env"
