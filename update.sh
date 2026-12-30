#!/usr/bin/env bash
# Update atlascode from its git upstream (or pull the latest code), then reinstall deps.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.bun/bin:$PATH"
if git rev-parse --git-dir >/dev/null 2>&1; then
  git pull --ff-only
else
  echo "not a git checkout — download the latest ATLASCODE-FINAL.zip and extract it, then copy your .env and ~/.atlascode back" >&2
  exit 1
fi
bun install
echo "updated. run ./doctor.sh to verify."
