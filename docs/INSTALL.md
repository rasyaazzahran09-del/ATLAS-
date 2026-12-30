# Installation — Ubuntu VPS & Android Termux

Atlascode needs **Bun >= 1.3** and **git**. No laptop/PC is required; everything
below works from a phone over SSH/Termux or a small VPS.

## One-command install

```bash
unzip ATLASCODE-FINAL.zip
cd ATLAS-
./install.sh
./start.sh            # interactive TUI
./start.sh repl       # REPL with /provider /model /sessions ...
./start.sh serve      # API + dashboard -> http://127.0.0.1:4096
```

`install.sh` checks/installs Bun, installs git (+ bubblewrap on Debian/Ubuntu
when apt is available), runs `bun install`, creates config directories,
copies `.env.example` to `.env` if missing, runs DB migrations, and finishes
with `atlascode doctor`.

## Manual install (equivalent)

```bash
curl -fsSL https://bun.sh/install | bash   # or: pkg install bun / your distro method
git clone https://github.com/rasyaazzahran09-del/ATLAS-.git && cd ATLAS-
bun install
cp .env.example .env   # then add provider keys
bun run src/index.ts doctor
bun run dev            # == ./start.sh
```

## Android Termux notes

- Termux: `pkg install curl git` first if needed; Bun installs into
  `~/.bun/bin` (the installer appends it to `~/.bashrc`).
- Docker does **not** exist on Termux and bubblewrap is generally unavailable,
  so the sandbox engine reports `restricted` mode: workspace confinement +
  command policy + secret-scrubbed environment + timeouts. That is **not**
  full OS isolation — `atlascode doctor` says so explicitly.
- SQLite uses Bun's built-in `bun:sqlite` (WAL mode) — no native compilation,
  no external sqlite binary required.
- Keep sessions/config under `~/.atlascode` (override with `ATLASCODE_HOME`).

## Ubuntu VPS notes

- For real process isolation, install bubblewrap: `sudo apt install bubblewrap`
  (the installer tries this best-effort). Atlascode then runs shell commands
  under `bwrap` with the workspace bind-mounted read-write and the rest of the
  filesystem read-only; set `ATLASCODE_SANDBOX_NETWORK=off` to also unshare the
  network namespace. Docker mode (`ATLASCODE_SANDBOX=docker`) is available when
  a daemon is present.
- `atlascode serve` binds `127.0.0.1` by default. For remote access, put it
  behind SSH tunnelling or a reverse proxy **and** set
  `ATLASCODE_SERVER_TOKEN` — the server refuses non-loopback binds without a
  token. Never expose it with a wildcard CORS policy (atlascode never emits one).

## Scripts

| Script | Purpose |
|---|---|
| `./install.sh` | Bun + deps + config + migrations + doctor |
| `./start.sh [repl\|serve\|-p "prompt"\|doctor]` | Launch TUI (default), REPL, server, or pass-through args |
| `./doctor.sh` | Runtime/provider/sandbox/storage diagnostics (live provider model listing) |
| `./update.sh` | `git pull --ff-only` + `bun install` (git checkouts) |
| `./backup.sh [dir]` | Back up `.env`, `atlascode.json`, and `~/.atlascode` (auth + SQLite sessions). Treat output as secret. |

Restore a backup by copying `atlascode-home/` back to `~/.atlascode` and
`env.backup` back to `./.env`.
