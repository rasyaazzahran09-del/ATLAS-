// Google AI Studio / Gemini adapter: POST /v1beta/models/{model}:streamGenerateContent?alt=sse
// with x-goog-api-key auth, contents/parts format, functionCall parts, and
// usageMetadata token reporting.

import { readSse } from "../api/sse.ts";
import { ApiError, type ChatMessage, type ChatRequest, type ModelInfo, type ToolCall, type Usage } from "../api/types.ts";
import type { StreamCallbacks, StreamResult } from "../api/client.ts";
import { errorFromResponse, makeGuard, throwIfGuardTimeout, trimBaseUrl, withBackoff, isRetryableError } from "./http.ts";
import { stripProviderPrefix, type ProviderAdapter, type ProviderCapabilities, type ProviderInstanceConfig, type ProviderTestResult } from "./types.ts";

type Part = { text?: string; functionCall?: { name: string; args?: Record<string, unknown> }; functionResponse?: { name: string; response: Record<string, unknown> } };
interface Content { role: "user" | "model"; parts: Part[] }

function toContents(messages: ChatMessage[]): { system?: string; contents: Content[] } {
  const systemParts: string[] = [];
  const contents: Content[] = [];
  const toolNameById = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role === "system") { if (msg.content) systemParts.push(msg.content); continue; }
    if (msg.role === "tool") {
      contents.push({
        role: "user",
        parts: [{ functionResponse: { name: toolNameById.get(msg.tool_call_id ?? "") ?? msg.name ?? "tool", response: { result: msg.content ?? "" } } }],
      });
      continue;
    }
    const parts: Part[] = [];
    if (msg.content) parts.push({ text: msg.content });
    for (const call of msg.tool_calls ?? []) {
      toolNameById.set(call.id, call.function.name);
      let args: Record<string, unknown> = {};
      try { const p = JSON.parse(call.function.arguments || "{}"); if (p && typeof p === "object") args = p; } catch { /* keep {} */ }
      parts.push({ functionCall: { name: call.function.name, args } });
    }
    if (parts.length === 0) parts.push({ text: "" });
    contents.push({ role: msg.role === "assistant" ? "model" : "user", parts });
  }
  return { system: systemParts.length ? systemParts.join("\n\n") : undefined, contents };
}

export function geminiModelPathId(model: string): string {
  return model.startsWith("models/") ? model.slice("models/".length) : model;
}

export class GeminiAdapter implements ProviderAdapter {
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
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "text/event-stream, application/json",
      ...(this.config.headers ?? {}),
    };
    if (this.config.apiKey) headers["x-goog-api-key"] = this.config.apiKey;
    return headers;
  }

  private modelId(model: string): string {
    const bare = stripProviderPrefix(model, this.id) || this.config.defaultModel || model;
    return geminiModelPathId(bare.replace(/^google\//, ""));
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    return withBackoff(async () => {
      const guard = makeGuard(signal, { timeoutMs: this.config.timeoutMs, headerTimeoutMs: this.config.headerTimeoutMs });
      try {
        let response: Response;
        try {
          response = await fetch(`${this.baseUrl}/models`, { headers: this.headers(), signal: guard.signal });
        } catch (error) { throwIfGuardTimeout(guard, signal); throw error; }
        guard.headersArrived();
        if (!response.ok) throw await errorFromResponse(response);
        const body = (await response.json()) as { models?: { name?: string; displayName?: string }[] };
        return (body.models ?? [])
          .filter((m) => typeof m?.name === "string")
          .map((m) => ({ id: geminiModelPathId(m.name!), name: m.displayName }));
      } finally { guard.done(); }
    }, { retries: this.config.retries ?? 2, signal, shouldRetry: isRetryableError });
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
    const { system, contents } = toContents(request.messages);
    const generationConfig: Record<string, unknown> = {};
    if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
    const maxTokens = (request as ChatRequest & { maxTokens?: number }).maxTokens;
    if (maxTokens) generationConfig.maxOutputTokens = maxTokens;
    const body: Record<string, unknown> = { contents };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;
    if (request.tools && request.tools.length > 0) {
      body.tools = [{
        functionDeclarations: request.tools.map((t) => ({
          name: t.function.name,
          description: t.function.description,
          parameters: t.function.parameters ?? { type: "object", properties: {} },
        })),
      }];
    }

    const guard = makeGuard(signal, { timeoutMs: this.config.timeoutMs, headerTimeoutMs: this.config.headerTimeoutMs });
    try {
      const url = `${this.baseUrl}/models/${encodeURIComponent(this.modelId(request.model))}:streamGenerateContent?alt=sse`;
      let response: Response;
      try {
        response = await fetch(url, { method: "POST", headers: this.headers(), body: JSON.stringify(body), signal: guard.signal });
      } catch (error) { throwIfGuardTimeout(guard, signal); throw error; }
      guard.headersArrived();
      if (!response.ok) throw await errorFromResponse(response);
      if (!response.body) throw new ApiError("the gateway returned an empty body", 502);

      const contentType = response.headers.get("content-type") ?? "";
      interface GeminiChunk {
        candidates?: { content?: { parts?: Part[] }; finishReason?: string }[];
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
      }
      const handleChunk = (chunk: GeminiChunk, state: { content: string; calls: ToolCall[]; finish: string | null; usage?: Usage }) => {
        if (chunk.usageMetadata) {
          state.usage = {
            prompt_tokens: chunk.usageMetadata.promptTokenCount,
            completion_tokens: chunk.usageMetadata.candidatesTokenCount,
            total_tokens: chunk.usageMetadata.totalTokenCount,
          };
        }
        const candidate = chunk.candidates?.[0];
        if (!candidate) return;
        if (candidate.finishReason) state.finish = candidate.finishReason;
        for (const part of candidate.content?.parts ?? []) {
          if (typeof part.text === "string" && part.text) {
            state.content += part.text;
            callbacks.onContent?.(part.text);
          }
          if (part.functionCall) {
            const index = state.calls.length;
            const call: ToolCall = {
              id: `gemini_${index}_${part.functionCall.name}`,
              type: "function",
              function: { name: part.functionCall.name, arguments: JSON.stringify(part.functionCall.args ?? {}) },
            };
            state.calls.push(call);
            callbacks.onToolCall?.({ index, id: call.id, name: call.function.name, arguments: call.function.arguments });
          }
        }
      };

      const state: { content: string; calls: ToolCall[]; finish: string | null; usage?: Usage } = { content: "", calls: [], finish: null };
      if (!contentType.includes("text/event-stream")) {
        const parsed = (await response.json().catch(() => null)) as GeminiChunk | null;
        if (parsed) handleChunk(parsed, state);
      } else {
        await readSse(response.body, (event) => {
          const data = event.data.trim();
          if (!data || data === "[DONE]") return;
          try { handleChunk(JSON.parse(data) as GeminiChunk, state); } catch { return; }
        }, guard.signal);
      }
      return { content: state.content, reasoning: "", toolCalls: state.calls, finishReason: state.finish, usage: state.usage };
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
