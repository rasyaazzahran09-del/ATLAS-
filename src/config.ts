import { resolve } from "node:path";
import {
  isThemeMode,
  type AgentConfig,
  type McpConfig,
  type ProviderOptions,
  type PermissionConfig,
  type RuntimeSettings,
  type ThemeMode,
} from "./settings.ts";
import { buildBuiltinInstances, builtinProvider } from "./providers/registry.ts";
import type { ProviderInstanceConfig } from "./providers/types.ts";

export const DEFAULT_BASE_URL = "https://zelapi.web.id/v1";
export const DEFAULT_MODEL = "agnes-3.0-flash";
export const APP_NAME = "atlascode";
export const APP_VERSION = "0.2.0";

export interface Config {
  baseUrl: string;
  apiKey?: string;
  model: string;
  cwd: string;
  theme: ThemeMode;

  onboard: boolean;

  mcpServers: Record<string, McpConfig>;

  leader: string;

  agents: Record<string, AgentConfig>;

  permission: PermissionConfig;

  autoCompact: { enabled: boolean; threshold: number };

  smallModel?: string;

  modelLabels: Record<string, string>;

  provider: string;

  providers: Record<string, ProviderOptions>;

  requestTimeout?: number;

  headerTimeout?: number;

  plugins: string[];
  yolo: boolean;
  maxSteps: number;
  print: boolean;

  serve: boolean;

  update: boolean;

  updateCheck: boolean;

  updateMode?: "auto" | "off" | "check";

  autoUpdate: boolean;
  host: string;
  port: number;
  prompt?: string;
  listModels: boolean;
  /** Ordered fallback provider ids (primary failure -> next, announced, never silent). */
  fallbackChain: string[];
  roleModels: { plan?: string; coding?: string; debug?: string; subagent?: string; small?: string };
  maxSubagentDepth: number;
  maxConcurrentSubagents: number;
  approvalTimeoutMs: number;
  sandbox: string;
  doctor: boolean;
  repl: boolean;
  providersList: boolean;
}

export function bareModelId(model: string): string {
  const slash = model.indexOf("/");
  return slash === -1 ? model : model.slice(slash + 1);
}

function flagValue(argv: string[], i: number): string | undefined {
  const arg = argv[i]!;
  const eq = arg.indexOf("=");
  if (eq !== -1) return arg.slice(eq + 1);
  return argv[i + 1];
}


export function apiTypeForProvider(id: string): ProviderInstanceConfig["apiType"] {
  if (id === "anthropic" || id === "claude") return "anthropic";
  if (id === "gemini" || id === "google") return "gemini";
  if (id === "ollama") return "ollama";
  return "openai";
}

/** Convert atlascode.json `provider` entries into manager instances (defined fields only). */
export function providerInstancesFromSettings(
  providers: Record<string, ProviderOptions> = {},
): ProviderInstanceConfig[] {
  return Object.entries(providers).map(([id, opts]) => {
    const inst: ProviderInstanceConfig = {
      id,
      apiType: apiTypeForProvider(builtinProvider(id)?.apiType === "anthropic" ? "anthropic" : id),
      baseUrl: opts.baseURL ?? builtinProvider(id)?.defaultBaseUrl ?? "",
      timeoutMs: opts.timeout,
      headerTimeoutMs: opts.headerTimeout,
    };
    if (opts.apiKey) inst.apiKey = opts.apiKey;
    return inst;
  });
}

function stripSelectedProvider(model: string, providerId: string): string {
  const slash = model.indexOf("/");
  if (slash === -1) return model;
  return model.slice(0, slash) === providerId ? model.slice(slash + 1) : model;
}

function envList(env: Record<string, string | undefined>, key: string): string[] {
  const raw = env[key]?.trim();
  return raw ? raw.split(",").map((s) => s.trim()).filter(Boolean) : [];
}

export function parseArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
  settings: RuntimeSettings = { onboarded: false },
): Config {
  const envTheme = isThemeMode(env.ATLASCODE_THEME) ? env.ATLASCODE_THEME : undefined;
  const selectedProvider =
    env.DEFAULT_PROVIDER?.trim() ||
    settings.provider ||
    (settings.model && settings.model.includes("/") ? settings.model.slice(0, settings.model.indexOf("/")) : undefined) ||
    "zelapi";
  const instances = buildBuiltinInstances(env, {}, providerInstancesFromSettings(settings.providers ?? {}));
  const selectedInstance =
    instances.find((i) => i.id === selectedProvider) ??
    instances.find((i) => i.id === "zelapi") ??
    instances[0];
  const modelRef =
    env.DEFAULT_MODEL?.trim() ||
    env.ATLASCODE_MODEL?.trim() ||
    env.ZELAPI_MODEL?.trim() ||
    settings.model ||
    selectedInstance?.defaultModel ||
    DEFAULT_MODEL;
  const config: Config = {
    baseUrl: (selectedInstance?.baseUrl || env.ZELAPI_BASE_URL || settings.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, ""),
    apiKey:
      (() => {
        const instKey = selectedInstance?.apiKey;
        const placeholder =
          builtinProvider(selectedInstance?.id ?? "")?.placeholderKey ??
          (selectedInstance?.id === "zelai" ? "zelapi" : undefined);
        const realInstKey = instKey && instKey !== placeholder ? instKey : undefined;
        return realInstKey || settings.apiKey || instKey || undefined;
      })(),
    model: stripSelectedProvider(modelRef, selectedProvider),
    cwd: resolve(env.ATLASCODE_CWD ?? process.cwd()),
    theme: envTheme ?? settings.theme ?? "dark",
    onboard: settings.onboarded !== true,
    mcpServers: settings.mcpServers ?? {},
    leader: settings.keybinds?.leader ?? "ctrl+x",
    agents: settings.agents ?? {},
    permission: settings.permission ?? {},
    autoCompact: settings.autoCompact ?? { enabled: false, threshold: 80_000 },
    smallModel: settings.roleModels?.small ? stripSelectedProvider(settings.roleModels.small, selectedProvider) : settings.smallModel ? bareModelId(settings.smallModel) : undefined,
    modelLabels: settings.modelLabels ?? {},
    provider: selectedInstance?.id ?? selectedProvider,
    providers: settings.providers ?? {},
    requestTimeout: settings.requestTimeout ?? selectedInstance?.timeoutMs,
    headerTimeout: settings.headerTimeout ?? selectedInstance?.headerTimeoutMs,
    plugins: settings.plugins ?? [],
    yolo: false,
    maxSteps: 24,
    print: false,
    serve: false,
    update: false,
    updateCheck: false,
    autoUpdate: settings.autoUpdate ?? false,
    host: "127.0.0.1",
    port: Number(env.ATLASCODE_SERVER_PORT) || 4096,
    listModels: false,
    fallbackChain: settings.fallbackChain ?? envList(env, "FALLBACK_PROVIDER"),
    roleModels: settings.roleModels ?? {},
    maxSubagentDepth: settings.maxSubagentDepth ?? (Number(env.ATLASCODE_MAX_SUBAGENT_DEPTH) || 3),
    maxConcurrentSubagents: settings.maxConcurrentSubagents ?? (Number(env.ATLASCODE_MAX_CONCURRENT_SUBAGENTS) || 3),
    approvalTimeoutMs: settings.approvalTimeoutMs ?? (Number(env.ATLASCODE_APPROVAL_TIMEOUT_MS) || 0),
    sandbox: (env.ATLASCODE_SANDBOX ?? settings.sandbox ?? "auto").toLowerCase(),
    doctor: false,
    repl: false,
    providersList: false,
  };
  if (config.sandbox !== "auto" && config.sandbox !== "restricted" && config.sandbox !== "bubblewrap" && config.sandbox !== "docker") {
    throw new Error(`--sandbox/ATLASCODE_SANDBOX must be auto|bubblewrap|docker|restricted, got ${config.sandbox}`);
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg.split("=")[0]) {
      case "-p":
      case "--print":
        config.print = true;
        break;
      case "--prompt":
        config.prompt = flagValue(argv, i);
        if (!arg.includes("=")) i++;
        config.print = true;
        break;
      case "-m":
      case "--model": {
        const value = flagValue(argv, i) ?? config.model;
        const slash = value.indexOf("/");
        const prefix = slash === -1 ? "" : value.slice(0, slash);
        const known = builtinProvider(prefix) || config.providers[prefix] || prefix === "zelai";
        if (slash !== -1 && known) {
          config.provider = prefix;
          config.model = value.slice(slash + 1);
          const inst = buildBuiltinInstances(env, {}, providerInstancesFromSettings(config.providers)).find((x) => x.id === prefix);
          if (inst?.baseUrl) config.baseUrl = inst.baseUrl.replace(/\/+$/, "");
          if (inst?.apiKey) config.apiKey = inst.apiKey;
        } else {
          config.model = value;
        }
        if (!arg.includes("=")) i++;
        break;
      }
      case "--base-url":
        config.baseUrl = flagValue(argv, i) ?? config.baseUrl;
        if (!arg.includes("=")) i++;
        break;
      case "--api-key":
        config.apiKey = flagValue(argv, i);
        if (!arg.includes("=")) i++;
        break;
      case "-C":
      case "--cwd":
        config.cwd = resolve(flagValue(argv, i) ?? config.cwd);
        if (!arg.includes("=")) i++;
        break;
      case "--yolo":
        config.yolo = true;
        break;
      case "--theme": {
        const value = flagValue(argv, i);
        if (!isThemeMode(value)) throw new Error(`--theme takes "dark" or "light", got ${value ?? "nothing"}`);
        config.theme = value;
        if (!arg.includes("=")) i++;
        break;
      }
      case "--check":
        config.updateCheck = true;
        break;
      case "--update": {
        const value = flagValue(argv, i);
        if (value !== "auto" && value !== "off" && value !== "check") {
          throw new Error(`--update takes "auto", "off" or "check", got ${value ?? "nothing"}`);
        }
        config.updateMode = value;
        if (value === "auto") config.autoUpdate = true;
        if (value === "off") config.autoUpdate = false;
        if (!arg.includes("=")) i++;
        break;
      }
      case "--onboard":
      case "--onboarding":
        config.onboard = true;
        break;
      case "--no-onboarding":
        config.onboard = false;
        break;
      case "--host":
        config.host = flagValue(argv, i) ?? config.host;
        if (!arg.includes("=")) i++;
        break;
      case "--port":
        config.port = Number(flagValue(argv, i)) || config.port;
        if (!arg.includes("=")) i++;
        break;
      case "--max-steps":
        config.maxSteps = Number(flagValue(argv, i)) || config.maxSteps;
        if (!arg.includes("=")) i++;
        break;
      case "--list-models":
        config.listModels = true;
        break;
      case "--provider": {
        const value = flagValue(argv, i) ?? config.provider;
        const inst = buildBuiltinInstances(env, {}, providerInstancesFromSettings(config.providers)).find((x) => x.id === value);
        if (!inst && !builtinProvider(value) && !config.providers[value]) throw new Error(`unknown provider: ${value}`);
        config.provider = value;
        if (inst?.baseUrl) config.baseUrl = inst.baseUrl.replace(/\/+$/, "");
        if (inst?.apiKey) config.apiKey = inst.apiKey;
        if (inst?.defaultModel && !argv.some((a) => a === "-m" || a === "--model" || a.startsWith("--model="))) config.model = inst.defaultModel;
        if (!arg.includes("=")) i++;
        break;
      }
      case "--fallback":
        config.fallbackChain = (flagValue(argv, i) ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        if (!arg.includes("=")) i++;
        break;
      case "--max-depth":
        config.maxSubagentDepth = Number(flagValue(argv, i)) || config.maxSubagentDepth;
        if (!arg.includes("=")) i++;
        break;
      case "--max-concurrent":
        config.maxConcurrentSubagents = Number(flagValue(argv, i)) || config.maxConcurrentSubagents;
        if (!arg.includes("=")) i++;
        break;
      case "--approval-timeout":
        config.approvalTimeoutMs = Number(flagValue(argv, i)) || 0;
        if (!arg.includes("=")) i++;
        break;
      case "--sandbox": {
        const value = (flagValue(argv, i) ?? "auto").toLowerCase();
        if (!["auto", "bubblewrap", "docker", "restricted"].includes(value)) throw new Error(`--sandbox takes auto|bubblewrap|docker|restricted, got ${value}`);
        config.sandbox = value;
        if (!arg.includes("=")) i++;
        break;
      }
      case "--doctor":
        config.doctor = true;
        break;
      case "--repl":
        config.repl = true;
        break;
      case "--providers":
        config.providersList = true;
        break;
      case "-h":
      case "--help":
        printHelp();
        process.exit(0);
        break;
      case "-v":
      case "--version":
        console.log(`${APP_NAME} ${APP_VERSION}`);
        process.exit(0);
        break;
      default:
        if (arg.startsWith("-")) {
          throw new Error(`unknown option: ${arg}`);
        }
        if (arg === "serve" && !config.serve && !config.print && config.prompt === undefined) {
          config.serve = true;
          break;
        }
        if (arg === "update" && !config.update && !config.serve && !config.print && config.prompt === undefined) {
          config.update = true;
          break;
        }
        if (arg === "doctor" && config.prompt === undefined && !config.print && !config.serve) {
          config.doctor = true;
          break;
        }
        if (arg === "providers" && config.prompt === undefined && !config.print && !config.serve) {
          config.providersList = true;
          break;
        }
        if (arg === "repl" && config.prompt === undefined && !config.print && !config.serve) {
          config.repl = true;
          break;
        }
        config.prompt = config.prompt ? `${config.prompt} ${arg}` : arg;
    }
  }

  config.baseUrl = config.baseUrl.replace(/\/+$/, "");
  return config;
}

export function printHelp(): void {
  console.log(`atlascode ${APP_VERSION} - a multi-provider terminal coding agent

Usage:
  atlascode                     interactive terminal UI
  atlascode -p "fix the bug"     one headless turn, then exit
  echo "review this" | atlascode -p
  atlascode repl                line-oriented interactive REPL (slash commands)
  atlascode serve               HTTP API + web dashboard (default 127.0.0.1:4096)
  atlascode doctor              environment/provider/sandbox health check
  atlascode providers           list configured providers (keys masked)
  atlascode --list-models       list models for the selected provider
  atlascode update [--check]    update this checkout from its git upstream

Options:
  -p, --print                 headless mode
      --prompt <text>         prompt to run (implies --print)
  -m, --model <id>            model id or provider/model ref (default: ${DEFAULT_MODEL})
      --provider <id>         provider id (openai|anthropic|gemini|deepseek|ollama|openrouter|router9|freeapi|zelapi|custom)
      --fallback <a,b,c>      fallback provider chain when the primary fails
      --base-url <url>        API base URL override for the selected provider
      --api-key <key>         API key for the selected provider
  -C, --cwd <dir>             working directory for the agent
      --yolo                  auto-approve every tool call
      --max-steps <n>         tool-loop step limit (default: 24)
      --max-depth <n>         sub-agent nesting depth limit (default: 3)
      --approval-timeout <ms> approval auto-reject timeout for serve mode (0 = wait)
      --sandbox <mode>        auto|bubblewrap|docker|restricted
      --host <addr>           bind address for serve (default: 127.0.0.1)
      --port <n>              port for serve (default: 4096)
      --theme <dark|light>    terminal palette
      --no-onboarding         skip the welcome/setup screen
      --onboard               force the welcome/setup screen
  -h, --help                  show this help
  -v, --version               show the version

Environment:
  OPENAI_API_KEY ANTHROPIC_API_KEY GEMINI_API_KEY DEEPSEEK_API_KEY
  OPENROUTER_API_KEY ROUTER9_API_KEY FREEAPI_API_KEY ZELAPI_API_KEY
  OLLAMA_BASE_URL     Ollama server (default http://127.0.0.1:11434)
  DEFAULT_PROVIDER    default provider id
  DEFAULT_MODEL       default model (provider/model or bare)
  FALLBACK_PROVIDER   comma-separated fallback providers
  CUSTOM_PROVIDER_*   custom OpenAI/Anthropic-compatible provider
  ATLASCODE_SERVER_TOKEN  bearer token required by serve when set
  ATLASCODE_HOME        config and session storage (default ~/.atlascode)`);
}
