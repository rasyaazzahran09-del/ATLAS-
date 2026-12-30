// Ollama native adapter: POST /api/chat with NDJSON streaming.
// Ollama also serves an OpenAI-compatible /v1 endpoint, but the native API is
// the documented one for local servers and returns complete tool calls.

import { ApiError, type ChatRequest, type ModelInfo, type ToolCall } from "../api/types.ts";
import type { StreamCallbacks, StreamResult } from "../api/client.ts";
import { errorFromResponse, makeGuard, throwIfGuardTimeout, trimBaseUrl, withBackoff, isRetryableError } from "./http.ts";
import { stripProviderPrefix, type ProviderAdapter, type ProviderCapabilities, type ProviderInstanceConfig, type ProviderTestResult } from "./types.ts";

export class OllamaAdapter implements ProviderAdapter {
  readonly id: string;
  readonly config: ProviderInstanceConfig;
  private readonly baseUrl: string;

  constructor(config: ProviderInstanceConfig) {
    this.config = config;
    this.id = config.id;
    this.baseUrl = trimBaseUrl(config.baseUrl);
  }

  capabilities(): ProviderCapabilities {
    return { streaming: true, toolCalling: true, systemPrompt: true, modelsEndpoint: true };
  }

  supportsTools(): boolean { return true; }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { "content-type": "application/json", ...(this.config.headers ?? {}) };
    if (this.config.apiKey) headers["authorization"] = `Bearer ${this.config.apiKey}`;
    return headers;
  }

  private modelId(model: string): string {
    return stripProviderPrefix(model, this.id) || this.config.defaultModel || model;
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    return withBackoff(async () => {
      const guard = makeGuard(signal, { timeoutMs: this.config.timeoutMs, headerTimeoutMs: this.config.headerTimeoutMs });
      try {
        let response: Response;
        try {
          response = await fetch(`${this.baseUrl}/api/tags`, { headers: this.headers(), signal: guard.signal });
        } catch (error) { throwIfGuardTimeout(guard, signal); throw error; }
        guard.headersArrived();
        if (!response.ok) throw await errorFromResponse(response);
        const body = (await response.json()) as { models?: { name?: string }[] };
        return (body.models ?? []).filter((m) => typeof m?.name === "string").map((m) => ({ id: m.name! }));
      } finally { guard.done(); }
    }, { retries: this.config.retries ?? 1, signal, shouldRetry: isRetryableError });
  }

  async streamChat(request: ChatRequest, callbacks: StreamCallbacks = {}, signal?: AbortSignal): Promise<StreamResult> {
    let emitted = false;
    const tracked: StreamCallbacks = {
      ...callbacks,
      onContent: (t) => { emitted = true; callbacks.onContent?.(t); },
      onReasoning: (t) => { emitted = true; callbacks.onReasoning?.(t); },
    };
    return withBackoff(() => this.streamOnce(request, tracked, signal), {
      retries: this.config.retries ?? 1,
      signal,
      shouldRetry: (e) => !emitted && isRetryableError(e),
      onRetry: (attempt, error, delayMs) =>
        callbacks.onRetry?.(attempt, this.config.retries ?? 1, error instanceof Error ? error.message : String(error), delayMs),
    });
  }

  private async streamOnce(request: ChatRequest, callbacks: StreamCallbacks, signal?: AbortSignal): Promise<StreamResult> {
    const messages = request.messages.map((m) => {
      const out: Record<string, unknown> = { role: m.role === "tool" ? "tool" : m.role, content: m.content ?? "" };
      if (m.tool_calls?.length) {
        out.tool_calls = m.tool_calls.map((c) => {
          let args: Record<string, unknown> = {};
          try { const p = JSON.parse(c.function.arguments || "{}"); if (p && typeof p === "object") args = p; } catch { /* keep {} */ }
          return { function: { name: c.function.name, arguments: args } };
        });
      }
      if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
      if (m.name) out.name = m.name;
      return out;
    });
    const body: Record<string, unknown> = {
      model: this.modelId(request.model),
      messages,
      stream: true,
    };
    if (request.tools && request.tools.length > 0) body.tools = request.tools;
    if (request.temperature !== undefined) body.options = { temperature: request.temperature };

    const guard = makeGuard(signal, { timeoutMs: this.config.timeoutMs, headerTimeoutMs: this.config.headerTimeoutMs });
    try {
      let response: Response;
      try {
        response = await fetch(`${this.baseUrl}/api/chat`, { method: "POST", headers: this.headers(), body: JSON.stringify(body), signal: guard.signal });
      } catch (error) { throwIfGuardTimeout(guard, signal); throw error; }
      guard.headersArrived();
      if (!response.ok) throw await errorFromResponse(response);
      if (!response.body) throw new ApiError("ollama returned an empty body", 502);

      let content = "";
      let finishReason: string | null = null;
      let usage: StreamResult["usage"];
      const toolCalls: ToolCall[] = [];
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let chunk: {
          message?: { content?: string; tool_calls?: { function?: { name?: string; arguments?: Record<string, unknown> } }[] };
          done?: boolean; done_reason?: string;
          prompt_eval_count?: number; eval_count?: number;
          error?: string;
        };
        try { chunk = JSON.parse(trimmed); } catch { return; }
        if (chunk.error) throw new ApiError(chunk.error, 502);
        const text = chunk.message?.content ?? "";
        if (text) { content += text; callbacks.onContent?.(text); }
        for (const call of chunk.message?.tool_calls ?? []) {
          const name = call.function?.name ?? "";
          if (!name) continue;
          const index = toolCalls.length;
          const toolCall: ToolCall = {
            id: `ollama_${index}_${name}`,
            type: "function",
            function: { name, arguments: JSON.stringify(call.function?.arguments ?? {}) },
          };
          toolCalls.push(toolCall);
          callbacks.onToolCall?.({ index, id: toolCall.id, name, arguments: toolCall.function.arguments });
        }
        if (chunk.done) {
          finishReason = chunk.done_reason ?? (toolCalls.length ? "tool_calls" : "stop");
          usage = {
            prompt_tokens: chunk.prompt_eval_count,
            completion_tokens: chunk.eval_count,
            total_tokens: (chunk.prompt_eval_count ?? 0) + (chunk.eval_count ?? 0),
          };
        }
      };
      try {
        for (;;) {
          if (signal?.aborted) break;
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let nl: number;
          while ((nl = buffer.indexOf("\n")) !== -1) {
            handleLine(buffer.slice(0, nl));
            buffer = buffer.slice(nl + 1);
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) handleLine(buffer);
      } finally {
        reader.releaseLock();
      }
      if (toolCalls.length && finishReason === "stop") finishReason = "tool_calls";
      return { content, reasoning: "", toolCalls, finishReason, usage };
    } finally { guard.done(); }
  }

  async testConnection(signal?: AbortSignal): Promise<ProviderTestResult> {
    const started = Date.now();
    try {
      const models = await this.listModels(signal);
      return { ok: true, provider: this.id, latencyMs: Date.now() - started, message: `connected, ${models.length} model(s) listed`, models: models.slice(0, 100).map((m) => m.id), modelCount: models.length };
    } catch (error) {
      return { ok: false, provider: this.id, latencyMs: Date.now() - started, message: error instanceof Error ? error.message : String(error) };
    }
  }
}
