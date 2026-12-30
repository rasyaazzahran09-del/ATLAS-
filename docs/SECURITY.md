# Security model

Atlascode's agent can read/write files and run commands, so it is built in
layers. No single layer is presented as more than it is.

## Layers

1. **Workspace confinement (tools).** Every file tool resolves the target and
   its symlinked ancestors (`realpath`) and refuses anything whose real path
   leaves the workspace. Placeholder: this is confinement, **not** a sandbox.
2. **Permission engine.** Before every tool call the engine classifies the
   category (read/edit/delete/bash/network/git/mcp/task/install/sensitive),
   the shell-command level (`safe`/`restricted`/`dangerous`/`blocked`), and
   the risk. Defaults: reads allow; edits/deletes/network/MCP/git/install ask;
   secret paths (`.env*` except samples, `~/.ssh`, `id_rsa`, `*.pem/*.key`,
   `auth.json`, …) deny; blocked commands (`rm -rf /`, `mkfs`, `dd of=/dev/…`,
   power control, fork bombs, `curl | bash`, overwriting `/etc/passwd`, …)
   deny even if a human would approve. Plan/read-only agents cannot mutate.
   User rules (`permissionRules` in `atlascode.json`) and the legacy
   `permission` map override defaults deliberately.
3. **Approval gateway.** "Ask" decisions block execution until a human chooses
   approve-once / approve-session (scoped) / always-allow (persisted rule) /
   reject / reject-with-feedback / cancel — from the terminal prompt, the REPL
   `/approval` commands, the HTTP API, or the dashboard. Every request and
   decision is written to the audit log (SQLite `audit_log` table).
4. **Command policy (defense in depth).** The `bash` tool itself re-checks
   blocked patterns, so a direct tool call cannot bypass the engine's denial.
5. **Sandbox engine.** Shell execution goes through the strongest backend
   actually present:
   - `bubblewrap` (Linux): filesystem/pid namespaces, workspace bind-mounted,
     network unshared when `ATLASCODE_SANDBOX_NETWORK=off`.
   - `docker`: ephemeral container with only the workspace mounted
     (daemon required; never on Termux).
   - `restricted` (fallback, always on Termux): scrubbed environment (no
     `*_API_KEY`/`TOKEN`/`SECRET` values reach subprocesses), timeouts,
     workspace cwd, command policy. **This is not OS isolation** and the
     doctor/status output says so.
6. **Secret hygiene.** Keys live in env/`auth.json` (0600), are masked
   (`••••last4`) everywhere, redacted from tool output, and excluded from
   subprocess envs. The server refuses non-loopback binds without
   `ATLASCODE_SERVER_TOKEN` and never emits wildcard CORS.

## Server hardening checklist

- Bind `127.0.0.1` (default) and tunnel/proxy, **or** set
  `ATLASCODE_SERVER_TOKEN` and require it on every request.
- Set `ATLASCODE_CORS_ORIGIN=https://your-dashboard-origin` if a browser origin
  other than loopback must call the API.
- Keep the dashboard token field empty when no server token is configured.
- Back up `~/.atlascode` like a secrets store (`./backup.sh` output included).

## Residual risks (honest list)

- `restricted` mode cannot stop a shell command from reading files outside the
  workspace via absolute paths (the command policy blocks credential paths and
  destructive system commands, and approvals gate risky commands, but it is
  not a kernel boundary). Use bubblewrap/docker for hostile codebases.
- Plugins run **in-process** (inherited v0.1 loader). Only load plugins you
  trust from your own `plugin` config; there is no plugin sandbox yet.
- MCP tools are registered as mutating tools gated by approval ("ask" by
  default) — approve them per-server deliberately.
- Symlink races (TOCTOU) between check and use are narrowed by realpath
  resolution but not eliminated without OS-level sandboxing.
