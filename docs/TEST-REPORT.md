# Test report — ATLASCODE-FINAL (v0.2.0)

Environment: Bun 1.5.0, TypeScript 7.1.2 (`tsc --noEmit` clean), Linux sandbox
(no API keys available; live provider calls were made unauthenticated where
the upstreams allow model listing).

## Automated tests

```
bun test
141 pass · 0 fail · 504 expect() calls · 21 test files
```

- **Pre-existing suite (90 tests):** all passing. Three tests were adapted
  where behaviour intentionally changed in v0.2, with the new contract
  asserted instead of the old one:
  - `test/agents.test.ts` — catalogue grew from 4 to 12 agents (build/plan
    remain the only primaries); a configured `reviewer` now inherits the
    built-in sub-agent mode.
  - `test/loop.test.ts` — sub-agents may now nest up to the configurable
    depth (default 3, was 1); the depth-limit refusal is still tested at the
    limit (`depth: 3`), plus nested execution end-to-end.
  - `test/mcp.test.ts` — connections now carry `resources`/`prompts`/`status`
    and failed servers are recorded (after one retry) instead of dropped.
- **New suites (51 tests):**
  - `test/providers.test.ts` (10) — mock-upstream tests for OpenAI-compatible,
    Anthropic, Gemini and Ollama adapters: auth headers, wire-format
    conversion (system/tool_use/tool_result/functionCall/NDJSON), streaming,
    tool calls, usage mapping; fallback announcement; tool-capability
    skipping; circuit breaker; key masking/redaction.
  - `test/permissions.test.ts` (9) — command policy levels (blocked/
    dangerous/restricted/safe), sensitive-path denial, plan-mode and rule
    behaviour, gateway approve-once/session/always/reject-with-feedback/
    timeout/cancel semantics.
  - `test/session-db.test.ts` (7) — SQLite WAL persistence, rename/archive/
    search, checkpoints, branching + divergence, export/import, legacy JSON
    import (corrupt files skipped), crash-recovery marking without replay.
  - `test/extended-tools.test.ts` (10) — delete/create/apply_patch semantics,
    symlink-escape refusal, blocked-command refusal in the bash tool itself,
    env secret scrubbing, git reporting, run_tests detection,
    project_analysis, use_skill + reference-traversal refusal.
  - `test/skills-context.test.ts` (6) — SKILL.md loading/matching, project
    analysis + relevant-file ranking, slash commands backed by real
    manager/store/gateway services.
  - `test/sandbox.test.ts` (3) — env scrubbing, honest restricted-mode
    labelling.
  - `test/server-extended.test.ts` (6) — dashboard serving, OpenAPI surface,
    masked provider listing, CORS (loopback-only reflection, never wildcard),
    **end-to-end approval gating over HTTP** (a bash tool call parks at the
    gateway until `/respond` approves it), session checkpoint/branch APIs.
- **Typecheck:** `bunx tsc --noEmit` → clean (0 errors).
- **Scripts:** `bash -n` syntax check on all installer/launcher scripts → OK.

## Live provider checks (`atlascode doctor`, no keys configured)

| Provider | Result |
|---|---|
| openai | Reachable; correctly reports missing bearer key |
| anthropic | Reachable; correctly reports missing `x-api-key` |
| gemini | Reachable; permission denied without key |
| deepseek | Reachable; authentication failure without key |
| ollama | Connection refused (no local server in sandbox) — expected |
| openrouter | **OK — 491 models listed** (public catalogue) |
| router9 (9Router) | Connection refused (no local 9Router in sandbox) — expected |
| freeapi (FreePI) | **OK — models endpoint live** at `inference.freepi.ai/v1` |
| zelapi | **OK — 48 models listed**; chat completions now require a real ZelAPI key (gateway-side policy; error surfaced clearly) |

Live chat/agent turns require real API keys, which were not available in the
build environment; agent behaviour is covered end-to-end by the mock-upstream
and scripted-client tests above (including a full approval-gated tool turn
over HTTP). Configure any key (see `.env.example`) and run `atlascode doctor`
to re-verify live.

## Manual smoke tests performed

- `atlascode --help`, `atlascode providers` (masked listing), `atlascode doctor`.
- REPL over piped stdin: `/help`, `/provider`, `/status`, `/exit`.
- Headless `-p` against live upstreams without keys: clean, explained errors
  from FreePI (`Missing bearer API key`) and Anthropic (`x-api-key header is
  required`) instead of hangs or silent failures.
