#!/data/data/com.termux/files/usr/bin/bash
# Thin wrapper: Termux users run ./install.sh (it detects Termux via `pkg`).
set -euo pipefail
cd "$(dirname "$0")/.."
exec ./install.sh
