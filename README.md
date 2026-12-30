# atlascode

<p align="center">
  <img src="https://img.shields.io/badge/runtime-Bun%201.3.14%2B-f472b6?style=for-the-badge&logo=bun&logoColor=white" alt="bun" />
  <img src="https://img.shields.io/badge/providers-OpenAI%20%7C%20Anthropic%20%7C%20Gemini%20%7C%20DeepSeek%20%7C%20Ollama%20%7C%20OpenRouter-6366f1?style=for-the-badge" alt="providers" />
  <img src="https://img.shields.io/badge/platform-Linux%20%7C%20macOS%20%7C%20Termux-10b981?style=for-the-badge" alt="platform" />
  <img src="https://img.shields.io/badge/license-MIT-f59e0b?style=for-the-badge" alt="license" />
</p>

<p align="center">
  <img src=".github/assets/banner.png" alt="atlascode banner" width="820" />
</p>

<p align="center">
  <b>Multi-provider terminal coding agent.</b><br/>
  OpenAI · Anthropic · Google Gemini · DeepSeek · Ollama · OpenRouter · 9Router · FreePI/FreeAPI · any OpenAI/Anthropic-compatible endpoint
</p>

<p align="center">
  <img src=".github/assets/start.gif" alt="atlascode starting up" width="820" />
</p>

> v0.2 ships a modular provider layer, an interactive approval gateway with a
> permission engine and shell command policy, nested sub-agents (planner,
> coder, researcher, explorer, debugger, tester, reviewer, documentation),
> SQLite-backed sessions with checkpoints/branching/crash recovery, skills
> (SKILL.md), MCP resources/prompts discovery, a sandbox engine
> (bubblewrap/docker when available, honestly-labelled restricted mode
> otherwise), a REPL with slash commands, and an HTTP API + web dashboard.

**Quick start:** `./install.sh && ./start.sh` — or `bun install && bun run dev`.

📚 Full docs: [docs/INSTALL.md](docs/INSTALL.md) · [docs/PROVIDERS.md](docs/PROVIDERS.md) ·
[docs/COMMANDS.md](docs/COMMANDS.md) · [docs/SECURITY.md](docs/SECURITY.md) ·
[docs/API.md](docs/API.md) · [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) ·
[docs/FEATURES.md](docs/FEATURES.md) (what is done and what remains)

---

## Screenshots

<p align="center">
  <img src=".github/assets/tui.png" alt="interactive TUI" width="49%" />
  <img src=".github/assets/picker.png" alt="model / agent picker" width="49%" />
</p>
<p align="center">
  <img src=".github/assets/dashboard.png" alt="web dashboard" width="49%" />
  <img src=".github/assets/permission-panel.png" alt="permission approval panel" width="49%" />
</p>

---

## Jalankan di VPS (via Termius) & di Termux (HP langsung)

> Ganti tulisan `USERNAME-GITHUB-KAMU` / nama repo di semua command dengan
> punya kamu sendiri. Semua blok command di bawah tinggal copy-paste satu per
> satu.

### A. Di VPS — konek pakai aplikasi Termius

Di aplikasi **Termius**: tap **+ (New Host)**, isi **Address** = IP VPS kamu,
**Port** = `22`, **Username** = `root` (atau user VPS kamu), **Password/key**
sesuai VPS, lalu connect. Setelah terminal VPS terbuka, jalankan tiap blok di
bawah satu per satu.

**1) Paket dasar + Bun**

```bash
sudo apt-get update -y
sudo apt-get install -y git curl unzip ca-certificates
curl -fsSL https://bun.sh/install | bash
export PATH="$HOME/.bun/bin:$PATH"
```

**2) Clone & install**

```bash
git clone https://github.com/USERNAME-GITHUB-KAMU/atlascode.git
cd atlascode
chmod +x install.sh start.sh doctor.sh update.sh backup.sh
./install.sh
```

**3) Isi API key** — pilih salah satu:

```bash
# cara A — lewat file .env
nano .env        # tempel baris ini (ganti dengan key kamu): OPENAI_API_KEY=sk-xxxx
                 # simpan: Ctrl+O lalu Enter, keluar: Ctrl+X
```

```bash
# cara B — tanpa edit file, langsung dari REPL
./start.sh repl
# lalu ketik: /apikey set openai sk-xxxx
# lalu ketik: /exit
```

**4) Jalankan**

```bash
./start.sh            # TUI interaktif
```

```bash
./start.sh repl       # REPL: /help, /model, /apikey, /sessions, /exit
```

```bash
./start.sh serve      # dashboard + API (di http://127.0.0.1:4096)
```

**5) Perawatan rutin**

```bash
./doctor.sh                          # cek runtime, provider, sandbox, error
./backup.sh                          # backup config + .env + database session
git pull && bun install              # update ke versi terbaru dari GitHub
```

**Perintah slash tambahan** (ketik di dalam `./start.sh repl`):

```text
/upload project.zip                 # upload file/zip ke uploads/ (zip langsung diekstrak)
/upload list                        # lihat isi uploads/
/apikey                             # lihat provider + key (disamarkan)
/apikey set openai sk-xxxx          # pasang / tambah / ganti API key (alias: add, change)
/apikey remove openai               # hapus key provider
/addskill deploy deploy ke vps      # buat skill baru (SKILL.md) di .atlascode/skills/
/addmcp local files -- bun run ./mcp/server.ts   # pasang MCP server lokal
/addmcp remote docs https://mcp.example.com/sse  # pasang MCP server remote
/addmcp remove files                # hapus MCP server
```

> Dashboard mode `serve` untuk dibuka dari luar VPS: set
> `ATLASCODE_SERVER_TOKEN=token-rahasia-kamu` di `.env`, lalu jalankan
> `./start.sh serve --host 0.0.0.0 --port 4096`, dan isi token yang sama di
> kolom token pada halaman dashboard. Jangan expose port tanpa token.

**6) Biar server tetap hidup setelah Termius ditutup** — pakai `tmux`:

```bash
sudo apt-get install -y tmux
tmux new -s atlascode                # masuk sesi tmux baru
```

```bash
cd atlascode && ./start.sh serve    # jalankan di dalam sesi tmux
# keluar tanpa mematikan server: tekan Ctrl+B lalu lepas, lalu tekan D
```

```bash
tmux attach -t atlascode             # masuk lagi kapan saja
```

### B. Di Termux — langsung di HP (tanpa VPS)

Buka aplikasi **Termux**, lalu jalankan tiap blok berurutan.

**1) Paket dasar + Bun**

```bash
pkg update -y
pkg install -y git curl nano
pkg install -y bun
export PATH="$HOME/.bun/bin:$PATH"
```

**2) Clone & install**

```bash
git clone https://github.com/USERNAME-GITHUB-KAMU/atlascode.git
cd atlascode
chmod +x install.sh start.sh doctor.sh update.sh backup.sh
./install.sh
```

**3) Isi API key**

```bash
nano .env        # isi API key, contoh barisnya: OPENAI_API_KEY=sk-xxxx
                 # simpan: Ctrl+O lalu Enter, keluar: Ctrl+X
```

**4) Jalankan**

```bash
./start.sh repl
```

> Kalau `pkg install -y bun` gagal di HP kamu, pakai cara resmi Bun:
> `curl -fsSL https://bun.sh/install | bash` lalu
> `export PATH="$HOME/.bun/bin:$PATH"`, setelah itu lanjut dari
> `git clone ...` di atas.

Command sehari-hari di Termux (setiap kali buka Termux):

```bash
cd ~/atlascode
```

```bash
./start.sh            # TUI interaktif
```

```bash
./start.sh repl       # REPL (paling enak di HP): /model, /apikey, /sessions, /exit
```

```bash
./start.sh serve      # dashboard di http://127.0.0.1:4096 (buka di Chrome HP)
```

```bash
./doctor.sh               # cek provider & error
./backup.sh               # backup
git pull && bun install   # update dari GitHub
```

Catatan Termux: tidak ada Docker/bubblewrap di Android, jadi Atlascode jalan di
mode **restricted** (command policy + env tanpa secret + batas workspace).
Peringatan itu normal dan memang ditampilkan apa adanya oleh `./doctor.sh`.
Opsional, agar proses tidak dimatikan Android saat layar terkunci:
`pkg install -y termux-api` lalu jalankan `termux-wake-lock` sebelum
`./start.sh serve`.

### C. Upload kode ini ke GitHub — sekali saja

1. Di [github.com](https://github.com) buat repo baru (biarkan kosong: jangan
   centang README/template apa pun).
2. Dari folder project yang sudah ada, jalankan:

```bash
git remote add origin https://github.com/USERNAME-GITHUB-KAMU/atlascode.git
git branch -M main
git push -u origin main
```

   Waktu diminta login:

   ```text
   username: username GitHub kamu
   password: Personal Access Token GitHub (bukan password akun)
   ```

   > Cara buat token: github.com → **Settings** → **Developer settings** →
   > **Personal access tokens** → **Tokens (classic)** → **Generate**
   > (centang `repo`).

3. Update berikutnya cukup:

```bash
git add -A
git commit -m "update"
git push
```

---

## Features

- **Multi-provider**: OpenAI, Anthropic, Google Gemini, DeepSeek, Ollama,
  OpenRouter, 9Router, FreePI/FreeAPI, and any custom OpenAI/Anthropic-compatible
  endpoint — switch or mix providers per-agent.
- **Multi-line TUI composer** with `@file` completion, prompt history, and
  Enter to send / Shift+Enter for a new line.
- **Markdown-rendered assistant replies** (headings, bold, code spans, lists,
  quotes) instead of raw `**` and backticks.
- **Command palette and leader key** (`Ctrl+P`, `Ctrl+X …`) with searchable
  dialogs for providers, models, agents, sessions and themes.
- **Agent system**: built-in `build` and `plan` agents, plus any agents you
  define in `atlascode.json`; `Shift+Tab` cycles them.
- **Sub-agents**: the model (or `/subagent`) can delegate a job to a nested
  agent — planner, coder, researcher, explorer, debugger, tester, reviewer,
  documentation — with its own context, prompt, tools, model and permissions.
- **Permission control** per tool family (`ask` / `allow` / `deny`), with an
  interactive Allow once / Always allow / Deny panel, backed by a shell
  command policy engine.
- **Rich toolset**: shell, file read/write/edit, multi-edit, directory listing,
  glob, grep, web fetch, plus every tool an MCP server exposes.
- **MCP**: local (stdio) and remote (Streamable HTTP) servers, with
  resources/prompts discovery.
- **Skills** (`SKILL.md`): drop-in instructions the agent can load for a
  particular kind of task.
- **Sandbox engine**: bubblewrap/docker isolation when available, an honestly
  labelled restricted mode otherwise.
- **Plugins**: TypeScript modules that can add watermark art, prompt
  customization, palette overrides, header/status segments, keybindings,
  commands, tools and event observers.
- **Sessions**: SQLite-backed, saved per turn, resumable, forkable,
  searchable, revertable, with checkpoints/branching/crash recovery and
  undo/redo.
- **Stats and compaction**: token usage per provider, manual or automatic
  history compaction.
- **Resilient networking**: four retries 30 seconds apart for transient
  provider failures, and request/header timeouts from config.
- **Headless mode** (`-p`, stdin piping) and an **HTTP server**
  (`atlascode serve`) with JSON and SSE turn endpoints, plus a web dashboard.
- **Dark and light palettes**, fully themeable.

## Requirements

- **Bun 1.3.14+** (OpenTUI's engine requirement; 1.4+ recommended).
- A terminal with truecolor and a TTY for the interactive UI (headless and
  serve modes work without one).
- Linux or macOS (the tools spawn `bash`; the UI itself is cross-platform).
  Android works via Termux in restricted sandbox mode.
- Network access to whichever provider(s) you configure (OpenAI, Anthropic,
  Gemini, DeepSeek, Ollama, OpenRouter, or a custom OpenAI/Anthropic-compatible
  `baseURL`).

## Install

From this checkout:

```sh
bun install
bun run src/index.ts
```

Or link it as a command:

```sh
bun link
atlascode
```

`bun link` only works while `~/.bun/bin` is on `PATH`. For a launcher that
works in every shell (and after a reboot), put a wrapper on the system path:

```sh
cat > /usr/local/bin/atlascode <<EOF
#!/bin/sh
exec $(command -v bun) $(pwd)/src/index.ts "\$@"
EOF
chmod 755 /usr/local/bin/atlascode
```

## Quickstart

```sh
atlascode                           # interactive terminal UI
atlascode -p "list the files in src and explain the SSE parser"
echo "review the diff for bugs" | atlascode -p
atlascode --list-models             # the configured provider catalogue
atlascode serve --port 4096         # HTTP API instead of the UI
atlascode update --check            # is this checkout behind its upstream?
```

## First run

The first launch opens a welcome screen:

1. **Provider + API key** — pick a provider (OpenAI, Anthropic, Gemini,
   DeepSeek, Ollama, OpenRouter, or a custom endpoint) and paste a key, or
   press Enter to skip. Local providers like Ollama need no key. A key can
   always be added later with `/apikey set <provider> <key>`.
2. **Appearance** — choose the `dark` or `light` terminal palette (`↑`/`↓`,
   Enter to save, Esc to go back).

Choices are written to `$ATLASCODE_HOME/atlascode.json` (default `~/.atlascode`)
and the flow is not shown again once that file exists. Re-run it with
`--onboard`, or skip it with `--no-onboarding`; `--theme dark|light` picks the
palette directly.

## Authentication

Each provider is configured independently. Set whichever keys you need:

```sh
export OPENAI_API_KEY=...
export ANTHROPIC_API_KEY=...
export GEMINI_API_KEY=...
export DEEPSEEK_API_KEY=...
export OPENROUTER_API_KEY=...
```

Local/keyless providers (Ollama, some custom endpoints) need no key.

Keys are stored in `$ATLASCODE_HOME/auth.json` (default `~/.atlascode/auth.json`,
mode `0600`), one entry per provider:

```json
{
  "openai": { "type": "api", "key": "sk-..." },
  "anthropic": { "type": "api", "key": "sk-ant-..." }
}
```

A key can also come from `--api-key`, or `provider.<id>.options.apiKey` in
`atlascode.json` (a `{env:VAR}` reference is resolved). Keys are never written
into the repository.

## Configuration (`atlascode.json`)

Preferences live in `$ATLASCODE_HOME/atlascode.json`. A `atlascode.json` in the
workspace is layered on top of the global one, and legacy `config.json` files
are migrated automatically (`config.json.migrated`).

Precedence: **CLI flag → environment → project `atlascode.json` → global
`atlascode.json` → default.**

```json
{
  "theme": { "name": "atlascode", "mode": "dark" },
  "model": "openai/gpt-4o",
  "small_model": "anthropic/claude-haiku",
  "provider": {
    "openai": {
      "options": { "baseURL": "https://api.openai.com/v1", "apiKey": "{env:OPENAI_API_KEY}" }
    },
    "anthropic": {
      "options": { "baseURL": "https://api.anthropic.com/v1", "apiKey": "{env:ANTHROPIC_API_KEY}" }
    },
    "ollama": {
      "options": { "baseURL": "http://localhost:11434/v1" }
    },
    "custom": {
      "options": {
        "baseURL": "https://your-endpoint.example.com/v1",
        "apiKey": "{env:CUSTOM_API_KEY}",
        "timeout": 600000,
        "headerTimeout": 60000
      }
    }
  },
  "permission": { "edit": "ask", "bash": "allow" },
  "compaction": { "auto": true, "threshold": 80000 },
  "keybinds": { "leader": "ctrl+x" },
  "agent": {
    "reviewer": {
      "description": "reviews diffs",
      "prompt": "You review code.",
      "tools": { "write_file": false }
    }
  },
  "mcp": {
    "filesystem": {
      "type": "local",
      "command": ["npx", "-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
      "enabled": true
    }
  },
  "plugin": ["./plugins/my-plugin.ts"],
  "update": { "auto": false }
}
```

| Key | Meaning |
| --- | --- |
| `theme` | Palette name or `{ name, mode }`; `mode` is `dark`, `light` or `system`. |
| `model` | Default model, `provider/model` or a bare id (the prefix is stripped before calling the provider). |
| `small_model` | Cheaper model for summaries and compaction. |
| `provider.<id>.options` | `baseURL`, `apiKey` (literal or `{env:VAR}`), `timeout` (whole request, ms), `headerTimeout` (ms to first headers). Any OpenAI/Anthropic-compatible provider can be listed. |
| `provider.<id>.models` | Per-model metadata; `name` is used as the display name. |
| `permission` | Tool-family permissions, see [Permissions](#permissions). |
| `agent` | Agent definitions, see [Agents](#agents-and-sub-agents). |
| `compaction` | `{ auto, threshold }`: summarize when the token estimate passes `threshold`. `autocompact: true` is shorthand. |
| `keybinds` | `leader` changes the leader key (default `ctrl+x`). |
| `mcp` | MCP servers, see [MCP](#mcp-servers). |
| `plugin` | Plugin module paths (resolved against `$ATLASCODE_HOME` unless absolute). |
| `update` | `{ auto: true }` enables startup auto-update. |
| `instructions` | Accepted for schema compatibility (not consumed yet). |

`atlascode.json` and `auth.json` are written with `0600` permissions.

## Models

The catalogue is assembled from every configured provider:

- A model id is `provider/model` (`openai/gpt-4o`, `anthropic/claude-sonnet`);
  the provider selects that provider's `baseURL`/`apiKey` and the prefix is
  stripped before the request. The picker groups models by provider and
  tolerates providers that are unreachable.
- `provider.<id>.models.<id>.name` gives a display name, used in the header,
  footer, stats and picker.
- `F2` / `Shift+F2` cycles models; `/model` or `Ctrl+X m` opens the picker;
  `/model <id>` switches directly. The choice is saved to `atlascode.json`.

## Agents and sub-agents

Agents are prompt + model + tool + permission bundles. Built-in:

| Agent | Mode | Purpose |
| --- | --- | --- |
| `build` | primary | Full toolset: edit, run, test. |
| `plan` | primary | Read-only: inspect and propose a plan; mutating calls are refused. |
| `general` | subagent | Full toolset, used by the `task` tool. |
| `explore` | subagent | Read-only investigation, used by the `task` tool. |

Add or override agents in `atlascode.json`:

```json
"agent": {
  "reviewer": {
    "description": "reviews diffs",
    "prompt": "You review code carefully.",
    "mode": "primary",
    "model": "anthropic/claude-haiku",
    "tools": { "write_file": false },
    "permission": { "bash": "ask" }
  }
}
```

- `mode`: `primary` (picker + `Shift+Tab`), `subagent` (only the `task` tool),
  or `all` (default for new agents).
- `prompt` replaces the built-in system prompt.
- `tools` disables tools by name; a disabled tool is neither offered nor run.
- `permission` overrides the global permission for that agent.

**Running a sub-agent** happens three ways: the model calls the `task` tool,
you type `/subagent <name> <task>`, or you use `/subagent new <name> <desc>` to
create one on the spot (it is saved under `agent` in `atlascode.json`). A
sub-agent gets a fresh history, its own system prompt, and inherits the
approval UI; it cannot spawn further sub-agents.

## Permissions

Each tool belongs to a family: `bash`, `edit` (`write_file`, `edit_file`,
`multiedit`, `apply_patch`), `mcp`, `task`, `webfetch`, or `read`.

```json
"permission": { "edit": "ask", "bash": "allow", "webfetch": "deny" }
```

| Value | Behavior |
| --- | --- |
| `ask` | Default for mutating tools: the permission panel appears. |
| `allow` | Runs without asking. |
| `deny` | Refused; the model is told why. |

Read-only tools run without asking. In `plan` mode, mutating tools are always
refused. Headless runs (`-p`) deny anything that is not read-only unless
`--yolo` is passed; the server applies `yolo` per request or `--yolo` globally.

The permission panel offers **Allow once**, **Always allow** (for the rest of
the session), and **Deny** (`y` / `a` / `n`, or `↑`/`↓` + Enter).

## Tools

| Tool | Family | What it does |
| --- | --- | --- |
| `bash` | bash | Run a shell command in the workspace. |
| `read_file` | read | Read a file, optionally a line range, with line numbers. |
| `write_file` | edit | Create or overwrite a file. |
| `edit_file` | edit | One exact-string replacement (unique unless `replace_all`). |
| `multiedit` | edit | Several replacements in one file; all-or-nothing. |
| `list_files` | read | List a directory tree (skips `.git`, `node_modules`). |
| `glob` | read | Find files by glob pattern. |
| `grep` | read | Search file contents with a regex. |
| `webfetch` | webfetch | Fetch an HTTP(S) URL as text. |
| `task` | task | Run a sub-agent. |

Filesystem tools are confined to the workspace: paths that escape it are
refused. `bash` is only as confined as your permission settings.

MCP tools are registered alongside these as `<server>__<tool>`.

## MCP servers

Model Context Protocol servers live under `mcp` in `atlascode.json`. Local
servers are spawned over stdio; remote servers use Streamable HTTP.

```json
"mcp": {
  "filesystem": {
    "type": "local",
    "command": ["npx", "-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
    "environment": {},
    "enabled": true
  },
  "remote": {
    "type": "remote",
    "url": "https://example.com/mcp",
    "headers": { "Authorization": "Bearer ..." }
  }
}
```

At startup atlascode connects each server, lists its tools, and registers them
with the model. Tool calls ask for approval like any mutating tool. `/mcp`
lists connected servers and their tools; a server that fails to start is
reported and skipped.

## Plugins

`atlascode` loads TypeScript plugins listed under `plugin` in `atlascode.json`
(paths resolve against `$ATLASCODE_HOME` unless absolute):

```json
{ "plugin": ["./plugins/my-plugin.ts"] }
```

A plugin is a module whose default export implements `AtlascodePlugin`
(`src/plugin/types.ts`):

```ts
import type { AtlascodePlugin } from "../src/plugin/types.ts";

export default {
  name: "demo",
  description: "a tiny plugin",
  watermark: (width) => "        ,,\n       (o )\n   ><((((°>",
  prompt: { placeholder: "ask me anything…", height: 2 },
  theme: { dark: { accent: "#00ff88" } },
  header: () => "demo",
  status: () => "plugin-status",
  keys: [{ key: "ctrl+k", description: "say hi", run: (ctx) => ctx.print("hi!") }],
  commands: [
    { name: "hello", description: "print a greeting", run: (ctx) => ctx.print("hello") },
  ],
  tools: [], // extra model tools, registered like built-ins
  onEvent: (event) => {
    // observe agent events: deltas, tool calls, usage, errors…
  },
} satisfies AtlascodePlugin;
```

| Hook | Effect |
| --- | --- |
| `watermark` | Art behind the chat. Return `undefined` to defer to the next plugin. |
| `watermarkFrames` / `watermarkFps` | Animate the watermark. |
| `prompt` | Composer `placeholder` and `height` (1-10). |
| `theme` | Palette token overrides per mode (`dark` / `light`). |
| `header` | Extra segment on the header's right side. |
| `status` | Extra segment in the status bar while idle. |
| `keys` | Global keybindings (`ctrl+k`, `f5`, `shift+tab`, …). |
| `commands` | Slash commands; they join the `/` menu and the palette. |
| `tools` | Extra tools for the model. |
| `onEvent` | Observe agent events. |

A plugin that fails to load is reported and skipped; a plugin's errors never
break a turn.

`plugins/atlascode.ts` is mandatory: it always loads last and supplies the default
logo, so any user plugin's watermark overrides it. `plugins/night.ts`,
`morning.ts` and `afternoon.ts` keep the atlascode wordmark centered and decorate
around it (moon, stars, sun, clouds, birds) for their part of the day - enable
all three and the clock picks the scene. `ATLASCODE_DAYPART=night|morning|afternoon`
previews one. Art supports `{role}` … `{/}` color tags (`{accent}`, `{warning}`,
`{muted}`, …).

## Sessions

Every conversation is saved after each turn to
`$ATLASCODE_HOME/sessions/<id>.json` (default `~/.atlascode/sessions`), titled
after its first prompt and renameable with `/rename`. `/sessions` (or
`Ctrl+O`, or `Ctrl+X l`) lists them newest first with age, message count and
model; reopening one restores its whole transcript and tool history. In the
picker, type to search, `Ctrl+D` deletes, Enter resumes.

Also: `/fork` copies the whole session, `/fork-from` forks from before a chosen
message, `/revert` truncates the current session to before a chosen message
(and puts its text back in the composer), `/undo` / `/redo` step through the
last changes.

## Stats, compaction and retries

- **Stats**: token usage is accumulated per session and shown at the right of
  the status bar (`ctx`, total `in`, total `out`); `/stats` prints the full
  breakdown. Usage is stored with the session.
- **Compaction**: `/compact` (or `Ctrl+X c`) asks the model to summarize the
  conversation and replaces the history with `system + summary`. With
  `compaction.auto` the same happens at the start of a turn once the token
  estimate passes `threshold`. `small_model` is used for the summary when set.
- **Retries**: transient provider failures (network errors, timeouts, 408,
  429, 5xx) are retried **4 times, 30 seconds apart**. A stream that already
  showed text is never replayed. The status bar shows `retrying in 30s (1/4)`.

## Interactive UI

Typing `/` opens the command menu above the prompt box; `↑`/`↓` move, `Tab` or
`Enter` selects, `Esc` closes.

| Command | Action |
| --- | --- |
| `/help` | open the command palette |
| `/model [id]` | select a model, or switch directly |
| `/models` | select a model from the catalogue |
| `/agent` | select the build or plan agent (also `Shift+Tab`) |
| `/sessions` | search saved sessions and resume one |
| `/new` | start a new session |
| `/rename <name>` | name the current session |
| `/theme` | select the terminal palette |
| `/stats` | token usage and session details |
| `/debug` | diagnostics: versions, paths, tools, plugins, stats (Enter copies a row) |
| `/compact` | summarize the conversation to free context |
| `/undo` / `/redo` | undo / redo the last message |
| `/find` | find in the session transcript |
| `/mcp` | list connected MCP servers and tools |
| `/subagent` | pick, run, or create a sub-agent |
| `/fork` / `/fork-from` | fork the session (from a message) |
| `/revert` | revert to before an earlier message |
| `/diff` | show the workspace git diff |
| `/update` | check for and install updates (`/update check` to only report) |
| `/menu` | open the sidebar menu |
| `/clear` | clear the transcript and conversation |
| `/yolo` | toggle auto-approval of tool calls |
| `/apikey` | manage provider API keys |
| `/quit`, `/exit` | exit |

Every picker is searchable: type to filter, `↑`/`↓` to move, `Enter` to choose,
`Esc` to close.

### Keys

| Key | Action |
| --- | --- |
| `Enter` / `Shift+Enter` | Send / new line (`Ctrl+J` also adds a line) |
| `@` | Complete workspace file paths |
| `↑` / `↓` | Prompt history from an empty composer |
| `Ctrl+P`, `Ctrl+X p` | Command palette |
| `Ctrl+X` then `m`/`a`/`l`/`s`/`t`/`n`/`f`/`c`/`u`/`r`/`y`/`q` | model / agent / sessions / status / theme / new / find / compact / undo / redo / copy answer / quit |
| `Shift+Tab` | Switch agent |
| `F2` / `Shift+F2` | Cycle the model forward / backward |
| `Ctrl+O` | Session list |
| `Ctrl+R` | Rename the session |
| `Ctrl+Z` | Toggle the sidebar menu |
| `PageUp` / `PageDown` | Scroll the transcript |
| `Esc` | Interrupt a running turn, or close a dialog |
| `Ctrl+C` | Interrupt a running turn, or quit when idle |
| `Ctrl+D` | Exit when the composer is empty |
| `y` / `a` / `n` | Allow once / always allow / deny a tool call |

The sidebar (`Ctrl+Z`) has New chat, Sessions, Models, Agents, Theme, Stats and
Quit.

## Headless mode

`atlascode exec` is not a separate command; use `-p` / `--prompt`:

```sh
atlascode -p "run cargo test and fix any failing unit tests"
echo "review the current git diff for bugs" | atlascode -p
atlascode --prompt "..."   # --prompt implies headless
```

Progress and tool activity stream to `stderr`, the final assistant response to
`stdout`. Mutating tools are denied unless `--yolo`; read-only tools run.

## HTTP server (`atlascode serve`)

`atlascode serve [--host 127.0.0.1] [--port 4096]` runs the agent without a UI:

| Method & path | Purpose |
| --- | --- |
| `GET /health` | liveness and version |
| `GET /api/models` | the configured provider catalogue |
| `GET /api/sessions` | saved sessions |
| `GET /api/sessions/:id` | one session, with its full history |
| `DELETE /api/sessions/:id` | delete a session |
| `POST /api/turn` | run one turn |

`POST /api/turn` takes
`{ "prompt": "...", "session_id"?: "...", "model"?: "...", "agent"?: "build"|"plan", "stream"?: true, "yolo"?: true }`.
Without `stream` it replies `{ session_id, text, tool_calls }`; with
`stream: true` it emits SSE events (`start`, `assistant_delta`, `tool_start`,
`tool_end`, `usage`, `done`, then `[DONE]`). Mutating tool calls are denied
unless `yolo` is true for that turn (or the server runs with `--yolo`). Set
`ATLASCODE_SERVER_TOKEN` to require `Authorization: Bearer <token>`.
`ATLASCODE_SERVER_PORT` sets the default port.

```sh
atlascode serve --port 4096
curl -s localhost:4096/health
curl -s -X POST localhost:4096/api/turn -H 'content-type: application/json' \
  -d '{"prompt":"list the files in src","yolo":true}'
```

## Updating

- `atlascode update [--check]` updates this checkout from its git upstream.
- `/update` does the same from inside the chat.
- `atlascode --update auto` remembers the choice: every start checks and applies
  updates (`--update off` disables it, `--update check` only reports once).

Updates only fast-forward (`git pull --ff-only`) and refresh dependencies:
they never reset, clean, or delete files. User configuration lives outside
the checkout in `$ATLASCODE_HOME` (`atlascode.json`, `auth.json`, `sessions/`),
so it is never touched, and a checkout with local changes is left alone.

## How it works

### 1. Startup

`src/index.ts` loads `atlascode.json` + `auth.json`, resolves them into a
`Config` (CLI flags over environment over project/global config), and picks a
mode: TUI (default), headless (`-p`), `--list-models`, `serve`, or `update`.
The TUI then creates the OpenTUI renderer, runs onboarding if this is a first
run, connects MCP servers and plugins, and opens the composer.

```mermaid
flowchart TD
  A["atlascode"] --> B{"mode?"}
  B -->|"default"| C["TUI (OpenTUI)"]
  B -->|"-p / --print"| D["headless one turn"]
  B -->|"serve"| E["HTTP server /api"]
  B -->|"update"| F["git fetch + pull --ff-only"]
  C --> G["load atlascode.json + auth.json"]
  G --> H["connect MCP servers"]
  H --> I["load plugins (logo last)"]
  I --> J["composer ready"]
  D --> K["runTurn"]
  J --> K
  K --> L["save session"]
```

### 2. One turn

A submitted prompt starts `runTurn` (`src/agent/loop.ts`):

1. If auto-compaction is on and the estimated history size is over the
   threshold, the history is summarized first (the new prompt is appended
   after, so it is never folded away).
2. The history is sent to the active provider's chat-completions endpoint with
   `stream: true` and the tool schemas the agent may use.
3. The SSE stream (`src/api/sse.ts`) is parsed chunk by chunk; text and
   reasoning deltas go to the UI, tool-call fragments are accumulated by index
   into complete calls.
4. The assistant message (text and/or tool calls) is appended to the history.
5. Each tool call is checked against the agent's tool list, plan mode, and the
   permission table. `ask` opens the Allow/Always/Deny panel; `allow` runs
   directly; `deny` records a refusal for the model.
6. Approved calls execute (in parallel tool batches they run concurrently),
   and their output is appended as `tool` messages.
7. Steps 2-6 repeat until the model answers without tool calls, the step limit
   is hit, or the turn is interrupted. Every turn ends with exactly one
   terminal state (complete, aborted, or error).

```mermaid
flowchart TD
  U["prompt submitted"] --> AC{"auto-compact<br/>over threshold?"}
  AC -->|"yes"| S["summarize history"]
  AC -->|"no"| R
  S --> R["POST /chat/completions<br/>(stream)"]
  R --> P["parse SSE deltas"]
  P --> M["append assistant message"]
  M --> T{"tool calls?"}
  T -->|"no"| DONE["turn complete"]
  T -->|"yes"| PERM{"permission"}
  PERM -->|"allow"| RUN["execute tools"]
  PERM -->|"ask"| PANEL["Allow once /<br/>Always allow / Deny"]
  PERM -->|"deny"| REJ["record refusal"]
  PANEL -->|"approved"| RUN
  PANEL -->|"denied"| REJ
  RUN --> RES["append tool results"]
  REJ --> RES
  RES --> LIM{"steps left?"}
  LIM -->|"yes"| R
  LIM -->|"no"| ERR["step-limit error"]
```

### 3. Streaming and retries

The client (`src/api/client.ts`) reads the response as an SSE stream. Before
anything is shown, a failed request is retried by `src/retry.ts` (4 retries,
30 s apart) for network errors, timeouts, 408, 429 and 5xx; after the first
visible token it is never retried, to avoid duplicated output. `timeout` and
`headerTimeout` from the active provider's options bound each attempt.

### 4. Persistence

The conversation is a plain `ChatMessage[]`. After each turn it is written to
`$ATLASCODE_HOME/sessions/<id>.json` together with the model, title and token
stats. Resuming rebuilds the transcript from that history; compaction and undo
just replace the array and save again.

### 5. Customization

Tools live in one registry (`src/agent/tools.ts`) that plugins and MCP servers
add to at startup. The UI is driven by hooks: each rendered element registers a
painter that re-applies its colors when the theme changes, and plugin hooks
supply the watermark, prompt options, header/status segments, keybindings,
commands and event observers. The logo itself is a mandatory plugin.

## Architecture

```
src/
├─ index.ts          entry: TUI, headless (-p), --list-models, serve, update
├─ config.ts         CLI flags + environment
├─ settings.ts       atlascode.json + auth.json ($ATLASCODE_HOME)
├─ models.ts         provider model catalogue + tiers
├─ retry.ts          retry policy (4 retries, 30s)
├─ update.ts         git fast-forward updates
├─ server.ts         `atlascode serve`: HTTP/SSE surface
├─ api/
│  ├─ types.ts       OpenAI/Anthropic-compatible wire types
│  ├─ sse.ts         incremental text/event-stream parser
│  └─ client.ts      ProviderClient: GET /models, POST /chat/completions
├─ agent/
│  ├─ agents.ts      agent catalog (defaults + atlascode.json)
│  ├─ compact.ts     summarize the conversation
│  ├─ tools.ts       built-in tools + the runtime registry
│  └─ loop.ts        stream → tool calls → results → repeat
├─ mcp/
│  ├─ client.ts      MCP stdio and Streamable HTTP clients
│  └─ index.ts       connect servers, register their tools
├─ plugin/
│  ├─ types.ts       AtlascodePlugin hooks
│  └─ load.ts        plugin loader
├─ session/
│  └─ store.ts       SQLite session store + metadata index
└─ ui/
   ├─ app.ts         OpenTUI layout, dialogs, key handling
   ├─ prompt.ts      the composer: multi-line input + prompt history
   ├─ onboarding.ts  first-run welcome: provider + key + appearance
   ├─ theme.ts       design tokens, dark and light palettes
   ├─ art.ts         {role} art parser for watermarks
   ├─ keys.ts        keybinding matcher
   └─ brand.ts       the block-letter wordmark
plugins/
├─ atlascode.ts        mandatory logo watermark
├─ night.ts          moon and stars by night
├─ morning.ts        sunrise scene
├─ afternoon.ts      high sun scene
└─ art.ts            centering, clouds, daypart helpers
test/                unit and integration tests (bun test)
```

## Development

```sh
bun test          # unit and integration tests
bun run typecheck # tsc --noEmit
bun run dev       # start the TUI from source
```

The tests cover the SSE parser, the API client against a mock provider, every
tool, the agent loop (sub-agents, permissions, auto-compaction), MCP over stdio
and HTTP, plugins, settings/migration, the session store, the update logic and
the serve endpoints. UI behavior is exercised by driving the real TUI in a PTY.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `atlascode: command not found` | `~/.bun/bin` is not on `PATH`; use a wrapper in `/usr/local/bin` (see [Install](#install)). |
| `Invalid API key for this provider.` | The stored key is wrong or expired: set a new one with `/apikey set <provider> <key>` or the matching `_API_KEY` env var. |
| `Model '…' is not available for this provider.` | Check the id with `--list-models`; the catalogue may have changed. |
| `retrying in 30s` | The provider is failing transiently; atlascode retries 4 times before giving up. |
| Sandboxed shell refuses a path | File tools stay inside the workspace; use `bash` with the right permissions for anything outside. |
| The UI is garbled | Use a truecolor terminal and a font with box-drawing glyphs. |

---

<p align="center">
  <sub>built with Bun + OpenTUI</sub>
</p>
