# HTTP API & dashboard

Start with `atlascode serve` (default `http://127.0.0.1:4096`). The dashboard is
served at `/` (single self-contained HTML file; works on Chrome Android).
The machine-readable contract is `GET /openapi.json` (OpenAPI 3.1).

## Authentication & CORS

- If `ATLASCODE_SERVER_TOKEN` is set, every request needs
  `Authorization: Bearer <token>` (the dashboard has a token field for this).
- Binding a non-loopback host without a token is refused at startup.
- CORS reflects only loopback origins (when bound locally) or exact origins
  in `ATLASCODE_CORS_ORIGIN` — never `*`.

## Turns & streaming

`POST /api/turn` `{prompt, session_id?, model?, agent?, stream?, yolo?}`:

- Non-streaming: `{session_id, text, tool_calls[]}` (502 with `error` on failure).
- Streaming (`stream:true`): SSE `data:` events — `start`, `assistant_delta`,
  `tool_start/tool_end`, `approval_requested`, `provider_fallback`, `usage`,
  `retry`, `error`, `done`, then `[DONE]`.
- Approvals: when the permission engine returns "ask", an
  `approval_requested` event is emitted and execution waits (configurable via
  `--approval-timeout`, default 300s in serve mode) for
  `POST /api/approvals/{id}/respond` `{outcome, feedback?}` where outcome is
  `approve_once|approve_session|always_allow|reject|reject_with_feedback|cancel`.
- Every turn auto-creates a pre-turn checkpoint; sessions, tool executions and
  audit entries persist in SQLite.

## Endpoint summary

| Endpoint | Purpose |
|---|---|
| `GET /health` | `{ok, name, version}` |
| `GET /` | Web dashboard |
| `GET /openapi.json` | OpenAPI 3.1 document |
| `GET /api/status` | Overview aggregate for the dashboard |
| `POST /api/turn` | Agent turn (JSON or SSE) |
| `GET /api/sessions` · `GET /api/sessions/search?q=` | List / search sessions |
| `GET/DELETE /api/sessions/{id}` | Load / delete |
| `POST /api/sessions/{id}/rename\|archive\|checkpoint\|restore\|branch` | Session lifecycle |
| `GET /api/sessions/{id}/checkpoints` · `GET /api/sessions/{id}/export` | Checkpoints / export JSON |
| `GET/POST /api/providers` · `DELETE /api/providers/{id}` | Provider CRUD (keys masked; POST upserts + persists key) |
| `POST /api/providers/{id}/test` · `.../key` · `/api/providers/default` | Test / set key / set default |
| `GET /api/models?provider=` | Model list from the provider |
| `GET /api/agents` · `/api/skills` · `/api/plugins` · `/api/tools` | Catalogues |
| `GET /api/mcp` | MCP connections (tools/resources/prompts/status) |
| `GET /api/permissions` | Permission config + pending approvals |
| `GET /api/approvals` · `POST /api/approvals/{id}/respond` | Approval gateway |
| `GET /api/sandbox` · `GET /api/doctor?test=1` | Sandbox status / diagnostics |
| `GET /api/audit?limit=` | Recent audit entries |
| `GET /api/events` (SSE) · `GET /ws/events` (WebSocket upgrade) | Live event streams |
