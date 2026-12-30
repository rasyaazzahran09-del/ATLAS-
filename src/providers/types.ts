// Unified provider abstraction.
//
// Every upstream (OpenAI, Anthropic, Gemini, Ollama, ...) has a different wire
// format. Adapters translate the internal ChatRequest/StreamResult shape used
// by the agent loop to and from each provider's native protocol. The loop and
// tools never see provider-specific formats.

import type { StreamCallbacks, StreamResult } from "../api/client.ts";
import type { ChatRequest, ModelInfo, ToolCallDelta } from "../api/types.ts";

export type { ChatRequest, ModelInfo, StreamCallbacks, StreamResult, ToolCallDelta };

export type ProviderKind =
  | "openai"
  | "anthropic"
  | "gemini"
  | "ollama"
  | "custom";

export type ApiType = "openai" | "anthropic" | "gemini" | "ollama";

export interface ProviderCapabilities {
  streaming: boolean;
  toolCalling: boolean;
  systemPrompt: boolean;
  reasoning?: boolean;
  modelsEndpoint: boolean;
}

export interface ProviderInstanceConfig {
  /** Stable id used in `provider/model` references, e.g. "openai". */
  id: string;
  /** Display name. */
  name?: string;
  /** Wire protocol spoken by this instance. */
  apiType: ApiType;
  /** Convenience grouping for built-ins (deepseek/openrouter/... are openai-compat). */
  kind?: string;
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  defaultModel?: string;
  /** Models this instance is known to serve with tool calling. Empty = unknown. */
  toolCallingModels?: string[];
  timeoutMs?: number;
  headerTimeoutMs?: number;
  retries?: number;
  enabled?: boolean;
}

export interface ProviderTestResult {
  ok: boolean;
  provider: string;
  latencyMs: number;
  message: string;
  models?: string[];
  modelCount?: number;
}

export interface ProviderStatus {
  id: string;
  name: string;
  apiType: ApiType;
  kind: string;
  baseUrl: string;
  /** Masked key preview only — never the full key. */
  apiKeyMasked: string;
  hasApiKey: boolean;
  enabled: boolean;
  defaultModel?: string;
  capabilities: ProviderCapabilities;
  circuit: "closed" | "open" | "half-open";
  consecutiveFailures: number;
  lastError?: string;
  lastOkAt?: number;
}

export interface ProviderAdapter {
  readonly id: string;
  readonly config: ProviderInstanceConfig;
  capabilities(model?: string): ProviderCapabilities;
  supportsTools(model?: string): boolean;
  listModels(signal?: AbortSignal): Promise<ModelInfo[]>;
  streamChat(
    request: ChatRequest,
    callbacks?: StreamCallbacks,
    signal?: AbortSignal,
  ): Promise<StreamResult>;
  testConnection(signal?: AbortSignal): Promise<ProviderTestResult>;
}

export interface ProviderFallbackInfo {
  /** Provider that was attempted and failed (or was skipped). */
  fromProvider: string;
  fromModel: string;
  /** Provider selected next, if any. */
  toProvider?: string;
  toModel?: string;
  reason: string;
  skipped?: boolean;
  attempt: number;
}

export function stripProviderPrefix(model: string, providerId?: string): string {
  const slash = model.indexOf("/");
  if (slash === -1) return model;
  const head = model.slice(0, slash);
  if (providerId && head !== providerId) return model;
  return model.slice(slash + 1);
}

/** Split `provider/model` (model may itself contain slashes, e.g. openrouter). */
export function splitProviderModel(ref: string): { provider?: string; model: string } {
  const slash = ref.indexOf("/");
  if (slash === -1) return { model: ref };
  return { provider: ref.slice(0, slash), model: ref.slice(slash + 1) };
}
