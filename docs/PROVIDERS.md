# Providers

Atlascode speaks to many LLM backends through small, independent adapters. Each
adapter owns its wire format (auth, endpoints, streaming, tool calling, usage
reporting); the agent loop only sees one internal shape.

| Provider id | Protocol | Default base URL | Key env | Docs |
|---|---|---|---|---|
| `openai` | OpenAI `/chat/completions` (SSE) | `https://api.openai.com/v1` | `OPENAI_API_KEY` | [OpenAI API](https://platform.openai.com/docs/api-reference) |
| `anthropic` | Anthropic Messages `/v1/messages` (SSE `tool_use`) | `https://api.anthropic.com/v1` | `ANTHROPIC_API_KEY` | [Anthropic](https://docs.anthropic.com) |
| `gemini` | Gemini `:streamGenerateContent?alt=sse` | `https://generativelanguage.googleapis.com/v1beta` | `GEMINI_API_KEY` (alias `GOOGLE_API_KEY`) | [Google AI Studio](https://ai.google.dev) |
| `deepseek` | OpenAI-compatible | `https://api.deepseek.com/v1` | `DEEPSEEK_API_KEY` | [DeepSeek](https://api-docs.deepseek.com) |
| `ollama` | Ollama native `/api/chat` (NDJSON) | `http://127.0.0.1:11434` | optional `OLLAMA_API_KEY` | [Ollama](https://github.com/ollama/ollama/blob/main/docs/api.md) |
| `openrouter` | OpenAI-compatible | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` | [OpenRouter](https://openrouter.ai/docs) |
| `router9` | OpenAI-compatible (9Router local gateway) | `http://127.0.0.1:20128/v1` | `ROUTER9_API_KEY` | [9Router](https://github.com/deolua/9router) |
| `freeapi` | OpenAI-compatible (FreePI inference API) | `https://inference.freepi.ai/v1` | `FREEAPI_API_KEY` (alias `FREEPI_API_KEY`) | [FreePI API docs](https://freepi.ai/docs/api) |
| `zelapi` (`zelai` alias) | OpenAI-compatible | `https://zelapi.web.id/v1` | `ZELAPI_API_KEY` | [ZelAPI](https://zelapi.web.id) |
| any custom id | `openai` \| `anthropic` \| `gemini` \| `ollama` | your URL | `CUSTOM_PROVIDER_*` or dashboard | your gateway |

FreePI facts (verified against freepi.ai/docs/api): base
`https://inference.freepi.ai/v1`, `Authorization: Bearer …`, `POST
/chat/completions`, `GET /models`, default model `deepseek-v4.1-flash`.
9Router facts (verified against the 9Router docs/repo): OpenAI-compatible
surface at `http://localhost:20128/v1`, Bearer key from its dashboard,
`GET /v1/models`.

## Selecting providers and models

```bash
atlascode -p "explain this repo" --provider anthropic --model claude-sonnet-4-5
atlascode -p "review" -m openrouter/deepseek/deepseek-chat-v3-0324
atlascode serve   # dashboard Providers page, or POST /api/providers
```

In the REPL: `/provider`, `/provider test [id]`, `/provider add|remove|key|default|fallback`,
`/models [provider]`, `/model <provider/model>`. In `atlascode.json`:

```jsonc
{
  "model": "openai/gpt-5-mini",
  "provider": { "openai": { "options": { "baseURL": "https://…", "apiKey": "{env:OPENAI_API_KEY}" } } },
  "fallbackProviders": ["gemini", "deepseek", "openrouter"],
  "modelRoles": { "plan": "anthropic/claude-sonnet-4-5", "coding": "deepseek/deepseek-chat", "debug": "openai/gpt-5", "subagent": "gemini/gemini-2.5-flash", "small": "ollama/llama3.1" }
}
```

Env equivalents: `DEFAULT_PROVIDER`, `DEFAULT_MODEL`, `FALLBACK_PROVIDER=gemini,deepseek,openrouter`.

## Keys and secrecy

Keys come from (highest first): per-provider `auth.json` entries set via
`/provider key` or the dashboard → env vars → `atlascode.json` `{env:VAR}`
references. `auth.json` and `atlascode.json` are written `0600`. Keys are never
printed in full (only `••••last4`), are redacted from tool output, and are
scrubbed from subprocess environments. **Never commit `.env` or `auth.json`.**

## Fallback (never silent)

When the primary provider fails with a retryable error (network, 408/409/429,
5xx, or auth rejection) *before* any output streamed, the manager tries the
next provider in `fallbackProviders`, skipping providers whose model lacks
tool calling (when tools are requested) and providers whose circuit breaker is
open (3 consecutive failures → 60s cooldown). Every skip/switch emits a
`provider_fallback` event shown in the CLI, REPL, server SSE stream, and
dashboard live log, with the reason. If output already streamed, the error is
surfaced instead of replaying the request elsewhere.

## Custom providers

```bash
# .env
CUSTOM_PROVIDER_NAME=mygw
CUSTOM_PROVIDER_BASE_URL=http://127.0.0.1:4000/v1
CUSTOM_PROVIDER_API_KEY=...
CUSTOM_PROVIDER_API_TYPE=openai   # or anthropic | gemini | ollama
CUSTOM_PROVIDER_MODEL=my-model
# then: atlascode --provider mygw -p "..."
```

Or at runtime: `/provider add mygw http://127.0.0.1:4000/v1 openai KEY model`
(REPL) / `POST /api/providers` (dashboard/API).

## Known limitation

The OpenTUI interface (`src/ui/app.ts`, inherited from v0.1) talks to an
OpenAI-compatible endpoint directly (`ZelClient`). It therefore works with
every OpenAI-compatible provider (openai, deepseek, openrouter, router9,
freeapi, zelapi, custom) via `--provider/--base-url/--api-key`, while native
Anthropic/Gemini/Ollama wire formats are used by headless mode, the REPL, and
the server. See docs/FEATURES.md.
