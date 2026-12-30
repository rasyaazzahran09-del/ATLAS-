// Built-in provider catalogue + ProviderManager.
//
// The manager owns every configured provider instance, resolves `provider/model`
// references, applies the fallback chain with a per-provider circuit breaker,
// and is the ChatClient the agent loop talks to. Fallback is never silent:
// every skip/switch is reported through StreamCallbacks.onProviderFallback.

import type { ChatRequest, ModelInfo } from "../api/types.ts";
import { ApiError } from "../api/types.ts";
import type { ProviderFallbackInfo, StreamCallbacks, StreamResult } from "../api/client.ts";
import { maskKey, redactSecrets } from "../utils/security.ts";
import { OpenAiCompatAdapter } from "./openai-compat.ts";
import { AnthropicAdapter } from "./anthropic.ts";
import { GeminiAdapter } from "./gemini.ts";
import { OllamaAdapter } from "./ollama.ts";
import type {
  ApiType,
  ProviderAdapter,
  ProviderInstanceConfig,
  ProviderStatus,
  ProviderTestResult,
} from "./types.ts";
import { splitProviderModel } from "./types.ts";

export interface BuiltinProviderDef {
  id: string;
  name: string;
  kind: string;
  apiType: ApiType;
  defaultBaseUrl: string;
  envKeyVars: string[];
  envBaseVars: string[];
  envModelVars: string[];
  defaultModel?: string;
  suggestedModels: string[];
  apiKeyRequired: boolean;
  placeholderKey?: string;
}

/** Built-in catalogue. FreePI and 9Router defaults follow their published docs. */
export const BUILTIN_PROVIDERS: BuiltinProviderDef[] = [
  {
    id: "openai", name: "OpenAI", kind: "openai", apiType: "openai",
    defaultBaseUrl: "https://api.openai.com/v1",
    envKeyVars: ["OPENAI_API_KEY"], envBaseVars: ["OPENAI_BASE_URL"], envModelVars: ["OPENAI_MODEL"],
    defaultModel: "gpt-5-mini", suggestedModels: ["gpt-5-mini", "gpt-5", "gpt-4o-mini"], apiKeyRequired: true,
  },
  {
    id: "anthropic", name: "Anthropic Claude", kind: "anthropic", apiType: "anthropic",
    defaultBaseUrl: "https://api.anthropic.com/v1",
    envKeyVars: ["ANTHROPIC_API_KEY"], envBaseVars: ["ANTHROPIC_BASE_URL"], envModelVars: ["ANTHROPIC_MODEL"],
    defaultModel: "claude-sonnet-4-5", suggestedModels: ["claude-sonnet-4-5", "claude-haiku-4-5"], apiKeyRequired: true,
  },
  {
    id: "gemini", name: "Google Gemini", kind: "gemini", apiType: "gemini",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    envKeyVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"], envBaseVars: ["GEMINI_BASE_URL", "GOOGLE_BASE_URL"], envModelVars: ["GEMINI_MODEL"],
    defaultModel: "gemini-2.5-flash", suggestedModels: ["gemini-2.5-flash", "gemini-2.5-pro"], apiKeyRequired: true,
  },
  {
    id: "deepseek", name: "DeepSeek", kind: "deepseek", apiType: "openai",
    defaultBaseUrl: "https://api.deepseek.com/v1",
    envKeyVars: ["DEEPSEEK_API_KEY"], envBaseVars: ["DEEPSEEK_BASE_URL"], envModelVars: ["DEEPSEEK_MODEL"],
    defaultModel: "deepseek-chat", suggestedModels: ["deepseek-chat", "deepseek-reasoner"], apiKeyRequired: true,
  },
  {
    id: "ollama", name: "Ollama (local/remote)", kind: "ollama", apiType: "ollama",
    defaultBaseUrl: "http://127.0.0.1:11434",
    envKeyVars: ["OLLAMA_API_KEY"], envBaseVars: ["OLLAMA_BASE_URL", "OLLAMA_HOST"], envModelVars: ["OLLAMA_MODEL"],
    defaultModel: "llama3.1", suggestedModels: ["llama3.1", "qwen2.5-coder"], apiKeyRequired: false,
  },
  {
    id: "openrouter", name: "OpenRouter", kind: "openrouter", apiType: "openai",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    envKeyVars: ["OPENROUTER_API_KEY"], envBaseVars: ["OPENROUTER_BASE_URL"], envModelVars: ["OPENROUTER_MODEL"],
    defaultModel: "deepseek/deepseek-chat-v3-0324", suggestedModels: ["deepseek/deepseek-chat-v3-0324"], apiKeyRequired: true,
  },
  {
    // 9Router (github.com/deolua/9router): OpenAI-compatible surface at
    // http://localhost:20128/v1, Bearer auth, GET /v1/models.
    id: "router9", name: "9Router", kind: "router9", apiType: "openai",
    defaultBaseUrl: "http://127.0.0.1:20128/v1",
    envKeyVars: ["ROUTER9_API_KEY", "9ROUTER_API_KEY"], envBaseVars: ["ROUTER9_BASE_URL", "9ROUTER_BASE_URL"], envModelVars: ["ROUTER9_MODEL"],
    suggestedModels: [], apiKeyRequired: true,
  },
  {
    // FreePI inference API (freepi.ai/docs/api): OpenAI-compatible at
    // https://inference.freepi.ai/v1, Bearer auth, POST /chat/completions,
    // GET /models, default model deepseek-v4.1-flash.
    id: "freeapi", name: "FreeAPI (FreePI)", kind: "freeapi", apiType: "openai",
    defaultBaseUrl: "https://inference.freepi.ai/v1",
    envKeyVars: ["FREEAPI_API_KEY", "FREEPI_API_KEY"], envBaseVars: ["FREEAPI_BASE_URL", "FREEPI_BASE_URL"], envModelVars: ["FREEAPI_MODEL", "FREEPI_MODEL"],
    defaultModel: "deepseek-v4.1-flash", suggestedModels: ["deepseek-v4.1-flash"], apiKeyRequired: true,
  },
  {
    id: "zelapi", name: "ZelAPI", kind: "zelapi", apiType: "openai",
    defaultBaseUrl: "https://zelapi.web.id/v1",
    envKeyVars: ["ZELAPI_API_KEY"], envBaseVars: ["ZELAPI_BASE_URL"], envModelVars: ["ZELAPI_MODEL", "ATLASCODE_MODEL"],
    defaultModel: "agnes-3.0-flash", suggestedModels: ["agnes-3.0-flash"], apiKeyRequired: false, placeholderKey: "zelapi",
  },
];

export function builtinProvider(id: string): BuiltinProviderDef | undefined {
  return BUILTIN_PROVIDERS.find((p) => p.id === id);
}

function envFirst(env: Record<string, string | undefined>, vars: string[]): string | undefined {
  for (const v of vars) {
    const value = env[v]?.trim();
    if (value) return value;
  }
  return undefined;
}

export interface ProviderManagerOptions {
  env?: Record<string, string | undefined>;
  /** Explicit instances (from atlascode.json `provider` section / CLI), win over env. */
  instances?: ProviderInstanceConfig[];
  /** Auth-file keys keyed by provider id (from ~/.atlascode/auth.json). */
  authKeys?: Record<string, string>;
  defaultProvider?: string;
  defaultModel?: string;
  /** Ordered fallback provider ids tried after the primary. */
  fallbackChain?: string[];
  /** Persist a changed key (provider id, key|undefined). Optional. */
  onPersistKey?: (providerId: string, apiKey: string | undefined) => Promise<void> | void;
  circuitFailureThreshold?: number;
  circuitCooldownMs?: number;
}

export function buildBuiltinInstances(
  env: Record<string, string | undefined>,
  authKeys: Record<string, string> = {},
  overrides: ProviderInstanceConfig[] = [],
): ProviderInstanceConfig[] {
  const instances: ProviderInstanceConfig[] = [];
  for (const def of BUILTIN_PROVIDERS) {
    const apiKey =
      authKeys[def.id] ??
      (def.id === "zelapi" ? authKeys["zelai"] : undefined) ??
      envFirst(env, def.envKeyVars);
    const baseUrl = envFirst(env, def.envBaseVars) ?? def.defaultBaseUrl;
    const defaultModel = envFirst(env, def.envModelVars) ?? def.defaultModel;
    instances.push({
      id: def.id,
      name: def.name,
      kind: def.kind,
      apiType: def.apiType,
      baseUrl,
      apiKey: apiKey || (def.placeholderKey && !def.apiKeyRequired ? def.placeholderKey : undefined),
      defaultModel,
      enabled: true,
    });
  }
  // ZelAPI was historically addressed as "zelai" in atlascode.json models.
  const zelapi = instances.find((i) => i.id === "zelapi")!;
  instances.push({ ...zelapi, id: "zelai", name: "ZelAPI (zelai alias)" });

  // Custom provider from CUSTOM_PROVIDER_* env (single instance, any apiType).
  const customName = env.CUSTOM_PROVIDER_NAME?.trim();
  const customBase = env.CUSTOM_PROVIDER_BASE_URL?.trim();
  if (customName && customBase) {
    const apiTypeRaw = (env.CUSTOM_PROVIDER_API_TYPE?.trim() || "openai").toLowerCase();
    const apiType: ApiType = apiTypeRaw === "anthropic" || apiTypeRaw === "gemini" || apiTypeRaw === "ollama" ? apiTypeRaw : "openai";
    instances.push({
      id: customName,
      name: customName,
      kind: "custom",
      apiType,
      baseUrl: customBase,
      apiKey: env.CUSTOM_PROVIDER_API_KEY?.trim() || authKeys[customName],
      defaultModel: env.CUSTOM_PROVIDER_MODEL?.trim(),
      enabled: true,
    });
  }

  for (const override of overrides) {
    const idx = instances.findIndex((i) => i.id === override.id);
    if (idx === -1) instances.push(override);
    else instances[idx] = { ...instances[idx], ...override, apiKey: override.apiKey ?? instances[idx]!.apiKey };
  }
  return instances;
}

export function createAdapter(config: ProviderInstanceConfig): ProviderAdapter {
  switch (config.apiType) {
    case "anthropic": return new AnthropicAdapter(config);
    case "gemini": return new GeminiAdapter(config);
    case "ollama": return new OllamaAdapter(config);
    default: return new OpenAiCompatAdapter(config);
  }
}

interface CircuitState {
  failures: number;
  openUntil: number;
  lastError?: string;
  lastOkAt?: number;
}

export class ProviderManager {
  private readonly adapters = new Map<string, ProviderAdapter>();
  private readonly circuits = new Map<string, CircuitState>();
  private readonly opts: Required<Pick<ProviderManagerOptions, "circuitFailureThreshold" | "circuitCooldownMs">> & ProviderManagerOptions;
  defaultProvider: string;
  defaultModel?: string;
  fallbackChain: string[];

  constructor(options: ProviderManagerOptions = {}) {
    this.opts = {
      ...options,
      circuitFailureThreshold: options.circuitFailureThreshold ?? 3,
      circuitCooldownMs: options.circuitCooldownMs ?? 60_000,
    };
    const env = options.env ?? process.env;
    const instances = buildBuiltinInstances(env, options.authKeys ?? {}, options.instances ?? []);
    for (const inst of instances) {
      if (inst.enabled === false) continue;
      this.adapters.set(inst.id, createAdapter(inst));
      this.circuits.set(inst.id, { failures: 0, openUntil: 0 });
    }
    this.defaultProvider = options.defaultProvider ?? env.DEFAULT_PROVIDER?.trim() ?? "zelapi";
    if (!this.adapters.has(this.defaultProvider) && this.adapters.has("zelapi")) this.defaultProvider = "zelapi";
    this.defaultModel = options.defaultModel ?? env.DEFAULT_MODEL?.trim() ?? env.ATLASCODE_MODEL?.trim();
    const fbEnv = env.FALLBACK_PROVIDER?.trim();
    this.fallbackChain = options.fallbackChain ?? (fbEnv ? fbEnv.split(",").map((s) => s.trim()).filter(Boolean) : []);
  }

  listProviders(): ProviderStatus[] {
    return [...this.adapters.values()].map((adapter) => this.statusOf(adapter));
  }

  getProvider(id: string): ProviderStatus | undefined {
    const adapter = this.adapters.get(id);
    return adapter ? this.statusOf(adapter) : undefined;
  }

  has(id: string): boolean { return this.adapters.has(id); }

  adapter(id: string): ProviderAdapter | undefined { return this.adapters.get(id); }

  private statusOf(adapter: ProviderAdapter): ProviderStatus {
    const circuit = this.circuits.get(adapter.id);
    const now = Date.now();
    const state = !circuit || circuit.openUntil <= now ? (circuit && circuit.failures > 0 ? "half-open" : "closed") : "open";
    const def = builtinProvider(adapter.id);
    return {
      id: adapter.id,
      name: adapter.config.name ?? def?.name ?? adapter.id,
      apiType: adapter.config.apiType,
      kind: adapter.config.kind ?? def?.kind ?? "custom",
      baseUrl: adapter.config.baseUrl,
      apiKeyMasked:
        adapter.config.apiKey && adapter.config.apiKey !== "zelapi"
          ? maskKey(adapter.config.apiKey)
          : adapter.config.apiKey === "zelapi"
            ? "(none)"
            : maskKey(adapter.config.apiKey),
      hasApiKey: Boolean(adapter.config.apiKey && adapter.config.apiKey !== "zelapi"),
      enabled: adapter.config.enabled !== false,
      defaultModel: adapter.config.defaultModel,
      capabilities: adapter.capabilities(),
      circuit: state as ProviderStatus["circuit"],
      consecutiveFailures: circuit?.failures ?? 0,
      lastError: circuit?.lastError,
      lastOkAt: circuit?.lastOkAt,
    };
  }

  /** Register or replace a provider instance at runtime (e.g. /provider add). */
  upsertProvider(config: ProviderInstanceConfig): void {
    this.adapters.set(config.id, createAdapter(config));
    if (!this.circuits.has(config.id)) this.circuits.set(config.id, { failures: 0, openUntil: 0 });
  }

  removeProvider(id: string): boolean {
    const removed = this.adapters.delete(id);
    this.circuits.delete(id);
    this.fallbackChain = this.fallbackChain.filter((p) => p !== id);
    if (this.defaultProvider === id) this.defaultProvider = "zelapi";
    return removed;
  }

  async setApiKey(id: string, apiKey: string | undefined): Promise<void> {
    const adapter = this.adapters.get(id);
    if (!adapter) throw new Error(`unknown provider: ${id}`);
    this.upsertProvider({ ...adapter.config, apiKey });
    this.circuits.set(id, { failures: 0, openUntil: 0 });
    await this.opts.onPersistKey?.(id, apiKey);
  }

  setBaseUrl(id: string, baseUrl: string): void {
    const adapter = this.adapters.get(id);
    if (!adapter) throw new Error(`unknown provider: ${id}`);
    this.upsertProvider({ ...adapter.config, baseUrl });
  }

  setDefault(provider: string, model?: string): void {
    if (!this.adapters.has(provider)) throw new Error(`unknown provider: ${provider}`);
    this.defaultProvider = provider;
    if (model) this.defaultModel = model;
  }

  setFallbackChain(chain: string[]): void {
    this.fallbackChain = chain.filter((id) => this.adapters.has(id));
  }

  /** Resolve a model reference to {provider, model} for a concrete adapter. */
  resolve(ref?: string): { provider: string; model: string; adapter: ProviderAdapter } {
    const trimmed = (ref ?? "").trim();
    const { provider: refProvider, model: refModel } = splitProviderModel(trimmed);
    if (refProvider && this.adapters.has(refProvider)) {
      const adapter = this.adapters.get(refProvider)!;
      const model = refModel || this.defaultModel || adapter.config.defaultModel || "";
      return { provider: adapter.id, model, adapter };
    }
    const adapter = this.adapters.get(this.defaultProvider) ?? this.adapters.get("zelapi") ?? [...this.adapters.values()][0]!;
    // Bare model (may contain slashes, e.g. an OpenRouter id) belongs to the default provider.
    const model = trimmed || this.defaultModel || adapter.config.defaultModel || "";
    return { provider: adapter.id, model, adapter };
  }

  async listModels(providerId?: string, signal?: AbortSignal): Promise<ModelInfo[]> {
    const { adapter } = providerId ? this.resolve(`${providerId}/`) : this.resolve();
    const target = providerId ? (this.adapters.get(providerId) ?? adapter) : adapter;
    return target.listModels(signal);
  }

  async testConnection(providerId?: string, signal?: AbortSignal): Promise<ProviderTestResult> {
    const targetId = providerId ?? this.defaultProvider;
    const adapter = this.adapters.get(targetId);
    if (!adapter) return { ok: false, provider: targetId, latencyMs: 0, message: `unknown provider: ${targetId}` };
    // Half-open probe: bypass the circuit for an explicit user test.
    const result = await adapter.testConnection(signal);
    if (result.ok) this.recordSuccess(targetId);
    else this.recordFailure(targetId, result.message);
    return { ...result, message: redactSecrets(result.message) };
  }

  private circuitOpen(id: string): boolean {
    const c = this.circuits.get(id);
    return Boolean(c && c.openUntil > Date.now());
  }

  private recordSuccess(id: string): void {
    const c = this.circuits.get(id);
    if (c) { c.failures = 0; c.openUntil = 0; c.lastError = undefined; c.lastOkAt = Date.now(); }
  }

  private recordFailure(id: string, message: string): void {
    const c = this.circuits.get(id) ?? { failures: 0, openUntil: 0 };
    c.failures += 1;
    c.lastError = redactSecrets(message).slice(0, 300);
    if (c.failures >= this.opts.circuitFailureThreshold) c.openUntil = Date.now() + this.opts.circuitCooldownMs;
    this.circuits.set(id, c);
  }

  /**
   * ChatClient facade used by the agent loop. Tries the requested provider,
   * then each fallback (skipping tool-incompatible or circuit-open providers),
   * reporting every skip/switch via onProviderFallback — never silently.
   */
  async streamChat(request: ChatRequest, callbacks: StreamCallbacks = {}, signal?: AbortSignal): Promise<StreamResult> {
    const primary = this.resolve(request.model);
    const chain: { provider: string; model: string }[] = [{ provider: primary.provider, model: primary.model }];
    for (const fb of this.fallbackChain) {
      if (fb === primary.provider) continue;
      const adapter = this.adapters.get(fb);
      if (!adapter) continue;
      chain.push({ provider: fb, model: adapter.config.defaultModel ?? primary.model });
    }

    const wantsTools = Boolean(request.tools && request.tools.length > 0);
    let lastError: unknown;
    for (let attempt = 0; attempt < chain.length; attempt++) {
      const target = chain[attempt]!;
      const adapter = this.adapters.get(target.provider)!;
      const info: ProviderFallbackInfo = {
        fromProvider: attempt === 0 ? target.provider : chain[attempt - 1]!.provider,
        fromModel: attempt === 0 ? request.model : chain[attempt - 1]!.model,
        toProvider: target.provider,
        toModel: target.model,
        reason: "",
        attempt,
      };
      if (attempt > 0) {
        info.reason = `previous provider failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`;
        callbacks.onProviderFallback?.(info);
      }
      if (this.circuitOpen(target.provider)) {
        info.skipped = true;
        info.reason = `circuit open after repeated failures (last: ${this.circuits.get(target.provider)?.lastError ?? "unknown"})`;
        callbacks.onProviderFallback?.(info);
        lastError = new ApiError(info.reason, 503);
        continue;
      }
      if (wantsTools && !adapter.supportsTools(target.model)) {
        info.skipped = true;
        info.reason = `${target.provider} model ${target.model} does not support tool calling`;
        callbacks.onProviderFallback?.(info);
        lastError = new ApiError(info.reason, 400);
        continue;
      }

      let emitted = false;
      const tracked: StreamCallbacks = {
        ...callbacks,
        onContent: (t) => { emitted = true; callbacks.onContent?.(t); },
        onReasoning: (t) => { emitted = true; callbacks.onReasoning?.(t); },
      };
      try {
        const result = await adapter.streamChat({ ...request, model: target.model }, tracked, signal);
        this.recordSuccess(target.provider);
        return result;
      } catch (error) {
        this.recordFailure(target.provider, error instanceof Error ? error.message : String(error));
        lastError = error;
        if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
        if (emitted) throw error; // already streamed partial output: do not replay elsewhere
        const status = error instanceof ApiError ? error.status : undefined;
        const retryable = status === undefined || status === 408 || status === 409 || status === 429 || status >= 500 || status === 401 || status === 403;
        if (!retryable) throw error;
        // loop continues to the next chain entry; the switch is announced above
      }
    }
    throw lastError instanceof Error ? lastError : new ApiError(String(lastError ?? "all providers failed"), 502);
  }
}

export { maskKey };
