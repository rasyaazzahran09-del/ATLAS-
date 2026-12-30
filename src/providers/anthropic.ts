// Anthropic Messages API adapter: POST /v1/messages with x-api-key auth,
// separate `system` field, tool_use/tool_result content blocks, and SSE
// streaming (message_start / content_block_delta / message_delta events).
// Also used for custom Anthropic-compatible gateways (apiType "anthropic").

import { readSse } from "../api/sse.ts";
import { ApiError, type ChatMessage, type ChatRequest, type ModelInfo, type ToolCall, type Usage } from "../api/types.ts";
import type { StreamCallbacks, StreamResult } from "../api/client.ts";
import { errorFromResponse, makeGuard, throwIfGuardTimeout, trimBaseUrl, withBackoff, isRetryableError } from "./http.ts";
import { stripProviderPrefix, type ProviderAdapter, type ProviderCapabilities, type ProviderInstanceConfig, type ProviderTestResult } from "./types.ts";

interface AnthropicToolDef { name: string; description?: string; input_schema: Record<string, unknown> }
interface ContentBlock { type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown>; tool_use_id?: string; content?: string; is_error?: boolean }

function toAnthropicMessages(messages: ChatMessage[]): { system: string; messages: { role: "user" | "assistant"; content: ContentBlock[] }[] } {
  const systemParts: string[] = [];
  const out: { role: "user" | "assistant"; content: ContentBlock[] }[] = [];
  for (const msg of messages) {
    if (msg.role === "system") {
      if (msg.content) systemParts.push(msg.content);
      continue;
    }
    if (msg.role === "tool") {
      // Tool results must be user messages carrying tool_result blocks; merge
      // into the previous user turn when it only holds tool_results.
      const block: ContentBlock = {
        type: "tool_result",
        tool_use_id: msg.tool_call_id ?? "",
        content: msg.content ?? "",
      };
      const last = out.at(-1);
      if (last?.role === "user" && last.content.every((b) => b.type === "tool_result")) last.content.push(block);
      else out.push({ role: "user", content: [block] });
      continue;
    }
    const blocks: ContentBlock[] = [];
    if (msg.content) blocks.push({ type: "text", text: msg.content });
    for (const call of msg.tool_calls ?? []) {
      let input: Record<string, unknown> = {};
      try { input = JSON.parse(call.function.arguments || "{}"); } catch { input = {}; }
      blocks.push({ type: "tool_use", id: call.id, name: call.function.name, input });
    }
    if (blocks.length === 0) blocks.push({ type: "text", text: "" });
    out.push({ role: msg.role === "assistant" ? "assistant" : "user", content: blocks });
  }
  // Anthropic requires alternating roles starting with user; merge neighbours.
  const merged: typeof out = [];
  for (const m of out) {
    const last = merged.at(-1);
    if (last && last.role === m.role) last.content.push(...m.content);
    else merged.push({ role: m.role, content: [...m.content] });
  }
  if (merged.length === 0 || merged[0]!.role !== "user") {
    merged.unshift({ role: "user", content: [{ type: "text", text: "(continue)" }] });
  }
  return { system: systemParts.join("\n\n"), messages: merged };
}

export class AnthropicAdapter implements ProviderAdapter {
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
      "anthropic-version": "2023-06-01",
      ...(this.config.headers ?? {}),
    };
    if (this.config.apiKey) headers["x-api-key"] = this.config.apiKey;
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
          response = await fetch(`${this.baseUrl}/models`, { headers: this.headers(), signal: guard.signal });
        } catch (error) { throwIfGuardTimeout(guard, signal); throw error; }
        guard.headersArrived();
        if (!response.ok) throw await errorFromResponse(response);
        const body = (await response.json()) as { data?: ModelInfo[] } | ModelInfo[];
        const models = Array.isArray(body) ? body : body.data ?? [];
        return models.filter((m) => typeof m?.id === "string");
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
    const { system, messages } = toAnthropicMessages(request.messages);
    const tools: AnthropicToolDef[] | undefined = request.tools?.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: (t.function.parameters as Record<string, unknown>) ?? { type: "object", properties: {} },
    }));
    const body: Record<string, unknown> = {
      model: this.modelId(request.model),
      max_tokens: (request as ChatRequest & { maxTokens?: number }).maxTokens ?? 4096,
      messages,
      stream: true,
    };
    if (system) body.system = system;
    if (tools && tools.length > 0) body.tools = tools;
    if (request.temperature !== undefined) body.temperature = request.temperature;

    const guard = makeGuard(signal, { timeoutMs: this.config.timeoutMs, headerTimeoutMs: this.config.headerTimeoutMs });
    try {
      let response: Response;
      try {
        response = await fetch(`${this.baseUrl}/messages`, {
          method: "POST", headers: this.headers(), body: JSON.stringify(body), signal: guard.signal,
        });
      } catch (error) { throwIfGuardTimeout(guard, signal); throw error; }
      guard.headersArrived();
      if (!response.ok) throw await errorFromResponse(response);
      if (!response.body) throw new ApiError("the gateway returned an empty body", 502);

      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.includes("text/event-stream")) {
        const parsed = (await response.json().catch(() => null)) as {
          content?: ContentBlock[]; stop_reason?: string; usage?: { input_tokens?: number; output_tokens?: number };
        } | null;
        let content = "";
        const toolCalls: ToolCall[] = [];
        for (const block of parsed?.content ?? []) {
          if (block.type === "text" && block.text) content += block.text;
          if (block.type === "tool_use") toolCalls.push({ id: block.id ?? "", type: "function", function: { name: block.name ?? "", arguments: JSON.stringify(block.input ?? {}) } });
        }
        if (content) callbacks.onContent?.(content);
        const usage: Usage | undefined = parsed?.usage ? { prompt_tokens: parsed.usage.input_tokens, completion_tokens: parsed.usage.output_tokens, total_tokens: (parsed.usage.input_tokens ?? 0) + (parsed.usage.output_tokens ?? 0) } : undefined;
        return { content, reasoning: "", toolCalls, finishReason: parsed?.stop_reason ?? null, usage };
      }

      let content = "";
      let finishReason: string | null = null;
      let usage: Usage | undefined;
      const calls = new Map<number, { id: string; name: string; partialJson: string }>();
      const order: number[] = [];
      let inputTokens = 0;
      let outputTokens = 0;

      await readSse(response.body, (event) => {
        const data = event.data.trim();
        if (!data || data === "[DONE]") return;
        let parsed: {
          type?: string;
          message?: { usage?: { input_tokens?: number; output_tokens?: number } };
          index?: number;
          content_block?: { type?: string; id?: string; name?: string; text?: string };
          delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string };
          usage?: { output_tokens?: number; input_tokens?: number };
        };
        try { parsed = JSON.parse(data); } catch { return; }
        switch (parsed.type) {
          case "message_start":
            inputTokens = parsed.message?.usage?.input_tokens ?? 0;
            outputTokens = parsed.message?.usage?.output_tokens ?? 0;
            break;
          case "content_block_start": {
            const block = parsed.content_block;
            const index = parsed.index ?? 0;
            if (block?.type === "tool_use") {
              calls.set(index, { id: block.id ?? "", name: block.name ?? "", partialJson: "" });
              if (!order.includes(index)) order.push(index);
            } else if (block?.type === "text" && block.text) {
              content += block.text;
              callbacks.onContent?.(block.text);
            }
            break;
          }
          case "content_block_delta": {
            const delta = parsed.delta;
            if (delta?.type === "text_delta" && delta.text) {
              content += delta.text;
              callbacks.onContent?.(delta.text);
            } else if (delta?.type === "input_json_delta" && delta.partial_json) {
              const index = parsed.index ?? 0;
              const entry = calls.get(index);
              if (entry) {
                entry.partialJson += delta.partial_json;
                callbacks.onToolCall?.({ index, id: entry.id, name: entry.name, arguments: delta.partial_json });
              }
            } else if (delta?.type === "thinking_delta" && delta.text) {
              callbacks.onReasoning?.(delta.text);
            }
            break;
          }
          case "message_delta":
            if (parsed.delta?.stop_reason) finishReason = parsed.delta.stop_reason;
            if (parsed.usage?.output_tokens) outputTokens = parsed.usage.output_tokens;
            if (parsed.usage?.input_tokens) inputTokens = parsed.usage.input_tokens;
            break;
          case "message_stop":
            usage = { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens };
            break;
          default:
            break;
        }
      }, guard.signal);

      const toolCalls: ToolCall[] = order.map((index) => {
        const c = calls.get(index)!;
        return { id: c.id || `toolu_${index}`, type: "function" as const, function: { name: c.name, arguments: c.partialJson || "{}" } };
      });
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
