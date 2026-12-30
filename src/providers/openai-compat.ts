// OpenAI-compatible adapter: POST /chat/completions (SSE streaming) and
// GET /models. This single protocol covers OpenAI, DeepSeek, OpenRouter,
// 9Router, FreePI/FreeAPI (inference.freepi.ai), ZelAPI, Ollama's OpenAI
// endpoint, and any custom OpenAI-compatible gateway. Per-provider differences
// (base URL, auth header, extra headers) come from ProviderInstanceConfig.

import { readSse } from "../api/sse.ts";
import { ApiError, type ChatRequest, type ModelInfo, type ToolCall, type Usage } from "../api/types.ts";
import type { StreamCallbacks, StreamResult } from "../api/client.ts";
import {
  errorFromResponse,
  makeGuard,
  throwIfGuardTimeout,
  trimBaseUrl,
  withBackoff,
  isRetryableError,
} from "./http.ts";
import { stripProviderPrefix, type ProviderAdapter, type ProviderCapabilities, type ProviderInstanceConfig, type ProviderTestResult } from "./types.ts";

export class OpenAiCompatAdapter implements ProviderAdapter {
  readonly id: string;
  readonly config: ProviderInstanceConfig;
  private readonly baseUrl: string;

  constructor(config: ProviderInstanceConfig) {
    this.config = config;
    this.id = config.id;
    this.baseUrl = trimBaseUrl(config.baseUrl);
  }

  capabilities(_model?: string): ProviderCapabilities {
    return { streaming: true, toolCalling: true, systemPrompt: true, modelsEndpoint: true };
  }

  supportsTools(_model?: string): boolean {
    const known = this.config.toolCallingModels ?? [];
    if (known.length === 0) return true;
    const m = stripProviderPrefix(_model ?? this.config.defaultModel ?? "", this.id);
    return known.some((k) => k === m || k.startsWith(m) || m.startsWith(k));
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "text/event-stream, application/json",
      ...(this.config.headers ?? {}),
    };
    if (this.config.apiKey) headers["authorization"] = `Bearer ${this.config.apiKey}`;
    return headers;
  }

  private modelId(requestModel: string): string {
    return stripProviderPrefix(requestModel, this.id) || this.config.defaultModel || requestModel;
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    return withBackoff(
      async () => {
        const guard = makeGuard(signal, {
          timeoutMs: this.config.timeoutMs,
          headerTimeoutMs: this.config.headerTimeoutMs,
        });
        try {
          let response: Response;
          try {
            response = await fetch(`${this.baseUrl}/models`, { headers: this.headers(), signal: guard.signal });
          } catch (error) {
            throwIfGuardTimeout(guard, signal);
            throw error;
          }
          guard.headersArrived();
          if (!response.ok) throw await errorFromResponse(response);
          const body = (await response.json()) as { data?: ModelInfo[] } | ModelInfo[];
          const models = Array.isArray(body) ? body : body.data ?? [];
          return models.filter((m) => typeof m?.id === "string");
        } finally {
          guard.done();
        }
      },
      { retries: this.config.retries ?? 2, signal, shouldRetry: isRetryableError },
    );
  }

  async streamChat(request: ChatRequest, callbacks: StreamCallbacks = {}, signal?: AbortSignal): Promise<StreamResult> {
    let emitted = false;
    const tracked: StreamCallbacks = {
      ...callbacks,
      onContent: (t) => { emitted = true; callbacks.onContent?.(t); },
      onReasoning: (t) => { emitted = true; callbacks.onReasoning?.(t); },
    };
    return withBackoff(() => this.streamOnce(request, tracked, signal), {
      retries: this.config.retries ?? 3,
      signal,
      shouldRetry: (e) => !emitted && isRetryableError(e),
      onRetry: (attempt, error, delayMs) =>
        callbacks.onRetry?.(attempt, this.config.retries ?? 3, error instanceof Error ? error.message : String(error), delayMs),
    });
  }

  private async streamOnce(request: ChatRequest, callbacks: StreamCallbacks, signal?: AbortSignal): Promise<StreamResult> {
    const guard = makeGuard(signal, {
      timeoutMs: this.config.timeoutMs,
      headerTimeoutMs: this.config.headerTimeoutMs,
    });
    try {
      const body: Record<string, unknown> = {
        model: this.modelId(request.model),
        messages: request.messages,
        stream: true,
      };
      if (request.tools) body.tools = request.tools;
      if (request.tool_choice) body.tool_choice = request.tool_choice;
      if (request.temperature !== undefined) body.temperature = request.temperature;
      let response: Response;
      try {
        response = await fetch(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify(body),
          signal: guard.signal,
        });
      } catch (error) {
        throwIfGuardTimeout(guard, signal);
        throw error;
      }
      guard.headersArrived();
      if (!response.ok) throw await errorFromResponse(response);
      if (!response.body) throw new ApiError("the gateway returned an empty body", 502);

      // Tolerate gateways that ignore `stream:true` and return plain JSON.
      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.includes("text/event-stream")) {
        const parsed = (await response.json().catch(() => null)) as {
          choices?: { message?: { content?: string; reasoning_content?: string; reasoning?: string; tool_calls?: ToolCall[] }; finish_reason?: string }[];
          usage?: Usage;
        } | null;
        const choice = parsed?.choices?.[0];
        const content = choice?.message?.content ?? "";
        const reasoning = choice?.message?.reasoning_content ?? choice?.message?.reasoning ?? "";
        if (content) callbacks.onContent?.(content);
        if (reasoning) callbacks.onReasoning?.(reasoning);
        return {
          content,
          reasoning,
          toolCalls: choice?.message?.tool_calls ?? [],
          finishReason: choice?.finish_reason ?? null,
          usage: parsed?.usage,
        };
      }

      let content = "";
      let reasoning = "";
      let finishReason: string | null = null;
      let usage: Usage | undefined;
      const calls = new Map<number, { id: string; name: string; arguments: string }>();
      const order: number[] = [];

      await readSse(response.body, (event) => {
        const data = event.data.trim();
        if (!data || data === "[DONE]") return;
        let chunk: {
          choices?: {
            delta?: {
              content?: string | null;
              reasoning_content?: string | null;
              reasoning?: string | null;
              tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
            };
            finish_reason?: string | null;
          }[];
          usage?: Usage;
        };
        try { chunk = JSON.parse(data); } catch { return; }
        if (chunk.usage) usage = chunk.usage;
        const choice = chunk.choices?.[0];
        if (!choice) return;
        const delta = choice.delta ?? {};
        if (typeof delta.content === "string" && delta.content) { content += delta.content; callbacks.onContent?.(delta.content); }
        const r = delta.reasoning_content ?? delta.reasoning;
        if (typeof r === "string" && r) { reasoning += r; callbacks.onReasoning?.(r); }
        for (const tc of delta.tool_calls ?? []) {
          const index = tc.index ?? 0;
          let entry = calls.get(index);
          if (!entry) { entry = { id: "", name: "", arguments: "" }; calls.set(index, entry); order.push(index); }
          if (tc.id) entry.id = tc.id;
          if (tc.function?.name) entry.name = tc.function.name;
          if (tc.function?.arguments) entry.arguments += tc.function.arguments;
          callbacks.onToolCall?.({ index, id: tc.id, name: tc.function?.name, arguments: tc.function?.arguments ?? "" });
        }
        if (choice.finish_reason) finishReason = choice.finish_reason;
      }, guard.signal);

      const toolCalls: ToolCall[] = order.map((index) => {
        const c = calls.get(index)!;
        return { id: c.id || `call_${index}`, type: "function" as const, function: { name: c.name, arguments: c.arguments } };
      });
      return { content, reasoning, toolCalls, finishReason, usage };
    } finally {
      guard.done();
    }
  }

  async testConnection(signal?: AbortSignal): Promise<ProviderTestResult> {
    const started = Date.now();
    try {
      const models = await this.listModels(signal);
      return {
        ok: true,
        provider: this.id,
        latencyMs: Date.now() - started,
        message: `connected, ${models.length} model(s) listed`,
        models: models.slice(0, 100).map((m) => m.id),
        modelCount: models.length,
      };
    } catch (error) {
      return {
        ok: false,
        provider: this.id,
        latencyMs: Date.now() - started,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
