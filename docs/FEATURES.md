# Feature status — delivered vs. remaining (honest)

## Delivered and tested

- **Multi-provider manager** (`src/providers/`): OpenAI, Anthropic Messages,
  Google Gemini, DeepSeek, Ollama (native), OpenRouter, 9Router, FreePI/FreeAPI
  (`inference.freepi.ai/v1`, per published docs), ZelAPI, custom
  OpenAI/Anthropic/Gemini/Ollama-compatible instances. Per-provider adapters
  for auth, request/response formats, streaming, tool calling, usage, errors,
  timeouts and exponential-backoff retries. CRUD for providers/keys/base URLs,
  model listing, connection tests, masked keys (`auth.json` 0600), default +
  per-role models (plan/coding/debug/subagent/small), and an **announced**
  fallback chain with tool-capability skipping and circuit breakers.
- **Agent engine:** full reason→explore→plan→approve→act→test→fix→verify loop
  intact and extended; context engine (repo analysis, framework/lang/script
  detection, relevant-file ranking); 22 tools incl. delete_file,
  create_directory, apply_patch, git_status/diff/log/branch/commit, run_tests,
  diagnostics, project_analysis, use_skill.
- **Approval gateway:** rich requests (tool, target, command, risk, agent,
  time, reason), approve-once/session/always (persisted rules)/reject/
  reject-with-feedback/cancel, wired identically to CLI prompt, REPL
  `/approval`, REST, and dashboard buttons; audit log in SQLite.
- **Permission engine + command policy:** category/risk model, safe/
  restricted/dangerous/blocked shell classification, sensitive-path denial,
  plan/read-only agent enforcement, custom `permissionRules`.
- **Sub-agents:** build/plan primaries + general, explore, planner, coder,
  researcher, explorer, debugger, tester, reviewer, documentation; nested
  delegation to a configurable depth (default 3, hard cap 8), per-agent
  model/tools/permissions, concurrency-capped parallel spawning.
- **Sessions:** SQLite (WAL, migrations, legacy-JSON import) with
  create/rename/archive/search/delete/resume/export/import, token/tool/agent
  history, automatic + manual checkpoints, branch/fork/restore/compare, and
  crash recovery that reports (never auto-replays) interrupted tasks.
- **MCP:** stdio + Streamable-HTTP clients, tools/resources/prompts
  discovery, per-tool approval gating, one-retry reconnect with backoff,
  `reconnect()` API, failure records instead of silent drops.
- **Skills:** SKILL.md discovery (project/global, front-matter, references,
  script inventory), prompt matching + index injection, `use_skill` tool.
- **Plugins:** retained loader (`plugin` config) with validated manifests;
  plugin tools/commands registered as before.
- **Sandbox:** bubblewrap → docker → restricted auto-detection with honest
  labelling; env scrubbing; network-off option for bwrap/docker.
- **Interfaces:** OpenTUI (retained), headless `-p`, REPL with 25+ real slash
  commands, `atlascode doctor/providers` CLI, HTTP API (OpenAPI 3.1) with SSE +
  WebSocket event streams, and a responsive self-contained web dashboard
  (Overview/Chat/Sessions/Providers/Approvals/Agents & Skills/System).
- **Installers/scripts:** `install.sh`, `start.sh`, `doctor.sh`, `update.sh`,
  `backup.sh`, full `.env.example`, docs under `docs/`.
- **Tests:** 141 passing (90 pre-existing, adapted where behaviour
  intentionally changed, + 51 new). See docs/TEST-REPORT.md.

## Remaining / not done (with reasons)

1. **TUI wire format.** `src/ui/app.ts` still uses the v0.1 `ZelClient`
   (OpenAI-compatible). OpenAI-compatible providers work fully in the TUI via
   `--provider/--base-url/--api-key`; native Anthropic/Gemini/Ollama formats
   work in headless/REPL/server. Rewriting the 2.5k-line TUI transport was
   judged higher-risk than valuable in this pass; the manager is the seam.
2. **Live provider verification.** All adapters are verified against mock
   upstreams in tests. Live calls need real API keys, which are not available
   in the build environment; `atlascode doctor` performs live model-listing
   tests per provider on your machine.
3. **Plugin isolation & registry.** Plugins still run in-process (v0.1
   design). There is no install-from-registry flow and no per-plugin process
   sandbox; only load trusted plugins. Custom provider *instances* are fully
   supported, but plugin-registered provider adapter *code* is not dynamically
   loaded (add an adapter module under `src/providers/` instead).
4. **MCP server-push channel.** The Streamable-HTTP client covers POST
   request/response (+ SSE replies); a long-lived GET SSE channel for
   server-initiated notifications is not implemented.
5. **Branch merge.** Sessions can branch, compare (divergence point), restore
   checkpoints, and switch — textual merging of diverged conversation
   histories is not implemented (checkpoint restore is the recovery path).
6. **Skill scripts.** Skills may bundle scripts; they are inventoried and run
   only through the normal `bash` tool + approval flow, never automatically.
7. **Termux sandbox ceiling.** Without bubblewrap/docker (unavailable on
   Android), execution is restricted-mode (policy + scrubbing + confinement),
   explicitly not full isolation.
