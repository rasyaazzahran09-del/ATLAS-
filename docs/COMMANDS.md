# Commands

## CLI entry points

```bash
atlascode                      # interactive OpenTUI (TTY required)
atlascode repl                 # line REPL with slash commands (below)
atlascode -p "fix the bug"     # headless one-shot (prompt arg or stdin)
echo "review this" | atlascode -p
atlascode serve                # HTTP API + dashboard (127.0.0.1:4096)
atlascode doctor               # diagnostics incl. live provider tests
atlascode providers            # provider list (keys masked)
atlascode --list-models        # models for the selected provider
atlascode update [--check]     # git-checkout updater / auto-update mode flags
atlascode --help / --version
```

Flags: `-m/--model`, `--provider`, `--fallback a,b,c`, `--base-url`,
`--api-key`, `-C/--cwd`, `--yolo`, `--max-steps`, `--max-depth`,
`--max-concurrent`, `--approval-timeout <ms>`, `--sandbox auto|bubblewrap|docker|restricted`,
`--host`, `--port`, `--theme`, `--onboard/--no-onboarding`, `-p/--print`, `--prompt`.

## REPL slash commands (all backed by real services)

| Command | Behaviour |
|---|---|
| `/help` | Command list |
| `/status` | Provider/model/agent/session/yolo/sandbox/skills snapshot |
| `/provider` | List providers (masked keys, circuit state) |
| `/provider add <id> <baseUrl> [apiType] [apiKey] [model]` | Register + persist + live-test a provider |
| `/provider remove <id>` | Remove a provider instance |
| `/provider test [id]` | Live connection test (lists models, latency) |
| `/provider default <id> [model]` | Set default provider/model (persisted) |
| `/provider key <id> <key>` | Store key in `auth.json` (0600); prints masked form only |
| `/provider fallback <a,b,…>` | Set the announced fallback chain |
| `/models [provider]` | List models (`*` = current) |
| `/model [provider/model\|model]` | Show or switch model |
| `/agents` | Agent catalogue (primaries + sub-agents) |
| `/sessions` | List sessions (DB-backed, incl. archived flag) |
| `/session new\|rename <t>\|archive\|delete\|search <q>\|checkpoint\|restore [id]\|branch [t]\|export` | Full session lifecycle |
| `/compact` | Summarize history with the small model to reclaim context |
| `/undo` / `/redo` | Restore pre-turn checkpoint / redo point |
| `/diff` | `git diff` of the workspace |
| `/clear` | Reset conversation (system prompt rebuilt with fresh context) |
| `/plan` / `/build` | Switch read-only plan mode / build mode |
| `/permissions` | Permission summary + pending gateway approvals |
| `/approval list\|approve\|session\|always\|reject <id> [fb]\|cancel-all` | Drive the approval gateway |
| `/mcp` | MCP connections: tools/resources/prompts/status |
| `/addmcp local <name> -- <cmd> [args…]` | Register a stdio MCP server (saved to `atlascode.json`, connects next start) |
| `/addmcp remote <name> <url> [Header=value…]` | Register a remote (SSE/HTTP) MCP server |
| `/addmcp remove <name>` | Delete a configured MCP server |
| `/skills` | Loaded skills (project `.atlascode/skills`, `skills/`, global `~/.atlascode/skills`) |
| `/addskill <name> [description] [--global]` | Create a SKILL.md scaffold in `.atlascode/skills/<name>/` (or `~/.atlascode/skills/<name>/` with `--global`) and register it for the current session |
| `/apikey` | List providers with masked keys |
| `/apikey set\|add\|change <provider> <key>` | Store/replace the API key in `auth.json` (0600); masked confirmation |
| `/apikey remove <provider>` | Delete a stored API key |
| `/upload <path>` | Copy a local file (zip, tar, anything) into `uploads/`; `.zip` archives are extracted to `uploads/<name>/` |
| `/upload list` | Browse uploaded files |
| `/plugins` | Loaded plugin names |
| `/init` | Project analysis (languages, frameworks, scripts, relevant files) |
| `/doctor` | Full diagnostics (runtime, storage, sandbox, providers) |
| `/config` | Effective config (keys masked) |
| `/exit` | Leave the REPL |

Any non-slash line is sent to the agent. During a turn, approval prompts show
tool, category, risk, target/command, reason, and agent, with choices
`1 once · 2 session · 3 always · 4 reject · 5 reject+feedback · 6 cancel task`.

## Web dashboard upload

`atlascode serve` exposes an **Upload files** card on the Overview tab (pick one
or more files, tick "extract .zip", press **Upload**) backed by:

```bash
curl -F "file=@project.zip" http://127.0.0.1:4096/api/upload            # zip extracted
curl -F "file=@notes.txt" http://127.0.0.1:4096/api/upload?extract=0    # saved as-is
```

Files land in `uploads/` inside the agent workspace and are announced over the
event stream (`{ "type": "upload", ... }`). Extraction is dependency-free and
hardened against zip-slip (`..` traversal, absolute paths) and zip bombs
(1 GiB total / 20k entries caps).

