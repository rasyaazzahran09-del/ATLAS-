# Architecture (v0.2) & migration notes

## Phase 1 audit of the original ZIP (summary)

The original `atlascode-main.zip` (v0.1) was a solid Bun/TypeScript TUI agent:
`ZelClient` (single OpenAI-compatible gateway), a tool loop with boolean
approver, 10 tools, one-level sub-agents, JSON-file sessions, stdio/HTTP MCP,
an in-process plugin loader, an HTTP server with wildcard CORS, and a large
OpenTUI app. Gaps vs. the target: one provider, one-level sub-agents, JSON
sessions, boolean approvals, no command policy/sandbox, no skills, no
context engine, no dashboard.

Migration strategy: **keep the working core** (loop, tools, TUI, MCP, plugins,
settings, retry/SSE helpers and their tests) and add the new systems around
it behind compatible interfaces:

- `ChatClient.streamChat` (the loop's existing interface) is now satisfied by
  `ProviderManager`, so the loop needed only additive changes (rich approvals,
  fallback events, depth config).
- `SessionStore` keeps its public API but is backed by SQLite; legacy JSON
  files import transparently.
- Legacy permission map (`permission: {bash: "ask"}`) still works; the
  permission engine supersedes it only when wired in (headless/REPL/server),
  and falls back to identical wording for legacy callers/tests.

## Module map

```
src/
  providers/   types.ts (adapter contract) · registry.ts (catalogue + ProviderManager
               + fallback/circuit breaker) · openai-compat.ts · anthropic.ts ·
               gemini.ts · ollama.ts · http.ts (guards/backoff)
  permissions/ engine.ts (categories, command policy, rules, defaults)
  approval/    gateway.ts (pending approvals, session/always rules, audit events)
  sandbox/     engine.ts (bubblewrap/docker/restricted detection + execution, env scrub)
  database/    db.ts (bun:sqlite WAL, versioned migrations)
  session/     store.ts (SQLite-backed SessionStore + legacy JSON import,
               checkpoints, branches, recovery, tool/agent history)
  context/     engine.ts (project analysis, relevant-file ranking, summaries)
  skills/      skills.ts (SKILL.md discovery/matching/use_skill support)
  cli/         commands.ts (/help /provider /model /session ... + terminal approver)
  core/        doctor.ts (atlascode doctor diagnostics)
  dashboard/   html.ts (self-contained dashboard page)
  agent/       loop.ts (depth-configurable sub-agents, parallel spawner) ·
               tools.ts (22 tools incl. git/patch/run_tests/diagnostics/use_skill) ·
               agents.ts (build/plan + 10 sub-agent types) · compact.ts
  api/ mcp/ plugin/ ui/   (retained v0.1 subsystems, extended where noted)
  server.ts    REST/SSE/WS API + dashboard hosting + CORS/token hardening
  config.ts / settings.ts  provider/fallback/role-model/sandbox configuration
  index.ts     wiring: manager + engine + gateway + skills for TUI/headless/REPL/serve
```

## Data flows

- **Turn:** UI surface → `runTurn` → `ProviderManager.streamChat`
  (adapter per provider; fallback announced via events) → tool calls →
  `PermissionEngine.evaluate` → allow / deny / gateway-ask → tool execution
  (sandboxed shell) → audit + session persistence.
- **Approval:** gateway promise ↔ terminal prompt / REPL `/approval` / REST
  respond / dashboard buttons — all resolve the same pending request.
- **Sessions:** every turn checkpoints first, records a `tasks` row
  (`running` → `completed|failed`); startup recovery flips orphaned `running`
  rows to `interrupted` and reports them without replaying operations.

## Deliberate non-goals / retained limitations

See docs/FEATURES.md for the honest remaining-work list (TUI OpenAI-compat
limitation, in-process plugins, MCP SSE channel, branch merge, live-key
verification needing real credentials).
