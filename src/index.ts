#!/usr/bin/env bun
import { createInterface } from "node:readline/promises";
import type { ChatMessage } from "./api/types.ts";
import { compactMessages } from "./agent/compact.ts";
import { runTurn, systemPrompt, type AgentEvent } from "./agent/loop.ts";
import { setFallbackSkills } from "./agent/tools.ts";
import { parseArgs, providerInstancesFromSettings, type Config } from "./config.ts";
import { connectMcpServers } from "./mcp/index.ts";
import { ProviderManager } from "./providers/registry.ts";
import type { ProviderInstanceConfig } from "./providers/types.ts";
import { PermissionEngine, type PermissionRule } from "./permissions/engine.ts";
import { ApprovalGateway } from "./approval/gateway.ts";
import { SessionStore } from "./session/store.ts";
import {
  loadAtlascodeConfig,
  saveApiKey,
  toRuntimeSettings,
  updateAtlascodeConfig,
  atlascodeHome,
  type PermissionRuleConfig,
} from "./settings.ts";
import { loadPlugins, registerPluginTools } from "./plugin/load.ts";
import { loadSkills, matchSkills, matchedSkillsPrompt, skillIndexPrompt } from "./skills/skills.ts";
import { buildContextSummary } from "./context/engine.ts";
import { executeSlashCommand } from "./cli/commands.ts";
import { runDoctor, formatDoctorReport } from "./core/doctor.ts";

const loaded = await loadAtlascodeConfig(process.env, process.cwd());
const settings = toRuntimeSettings(loaded);
const config = parseArgs(Bun.argv.slice(2), process.env, settings);

const authKeys: Record<string, string> = {};
for (const [id, entry] of Object.entries(loaded.auth ?? {})) {
  if (entry?.key) authKeys[id] = entry.key;
}

function buildManager(): ProviderManager {
  const instances: ProviderInstanceConfig[] = [
    ...providerInstancesFromSettings(settings.providers ?? {}),
    {
      id: "zelapi",
      apiType: "openai",
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      defaultModel: config.model,
    },
  ];
  return new ProviderManager({
    env: process.env,
    authKeys,
    instances,
    defaultProvider: config.provider || "zelapi",
    defaultModel: config.model,
    fallbackChain: config.fallbackChain ?? [],
    onPersistKey: (id, key) => {
      if (key) return saveApiKey(key, process.env, id);
    },
  });
}

const manager = buildManager();
const modelRef = `${config.provider}/${config.model}`;

const permissionRules: PermissionRuleConfig[] = [...(settings.permissionRules ?? [])];
const engine = new PermissionEngine({
  config: { ...(config.permission ?? {}) },
  rules: permissionRules as PermissionRule[],
});

const store = new SessionStore();
const skills = await loadSkills({ cwd: config.cwd, disabled: settings.disabledSkills ?? [] }).catch(() => []);
setFallbackSkills(skills.map((s) => ({ name: s.name, description: s.description, body: s.body, references: s.references, scripts: s.scripts, dir: s.dir })));

async function persistAlwaysAllow(info: { tool: string; category: string; target?: string }): Promise<void> {
  const rule: PermissionRuleConfig = {
    tool: info.tool,
    category: info.category,
    targetPattern: info.target,
    action: "allow",
    description: `always-allow ${info.tool} from approval gateway`,
  };
  permissionRules.push(rule);
  const { loadAtlascodeConfig: reload } = await import("./settings.ts");
  const current = await reload(process.env, process.cwd());
  const existing = (current.config.permissionRules as PermissionRuleConfig[] | undefined) ?? [];
  await updateAtlascodeConfig({ permissionRules: [...existing, rule] }).catch(() => undefined);
}

function makeGateway(timeoutMs: number): ApprovalGateway {
  return new ApprovalGateway({
    timeoutMs,
    onAlwaysAllow: (info) => persistAlwaysAllow({ tool: info.tool, category: String(info.category), target: info.target }),
    onAudit: (entry) => store.audit(entry),
  });
}

/** Bridge gateway requests to a terminal prompt (REPL/headless TTY). */
function bridgeGatewayToTerminal(gateway: ApprovalGateway, rl: ReturnType<typeof createInterface>, input: NodeJS.ReadableStream): void {
  gateway.subscribe(async (event) => {
    if (event.type !== "approval_requested") return;
    const r = event.request;
    process.stdout.write(
      `\nApproval needed: ${r.tool} — ${r.description}\n  category=${r.category} risk=${r.risk} agent=${r.agent ?? "?"}${r.target ? `\n  target: ${r.target}` : ""}\n  reason: ${r.reason}\n`,
    );
    void input; // rl owns stdin
    const answer = await rl.question("  [1] once  [2] session  [3] always  [4] reject  [5] reject+feedback  [6] cancel task: ");
    const choice = answer.trim();
    if (choice === "2") await gateway.approveSession(r.id);
    else if (choice === "3") await gateway.alwaysAllow(r.id);
    else if (choice === "4") await gateway.reject(r.id);
    else if (choice === "5") {
      const feedback = await rl.question("  feedback for the agent: ");
      await gateway.reject(r.id, feedback || undefined);
    } else if (choice === "6") await gateway.cancel(r.id);
    else await gateway.approveOnce(r.id);
  });
}

async function readStdinText(): Promise<string | undefined> {
  if (process.stdin.isTTY) return undefined;
  const text = await Bun.stdin.text();
  return text.trim() ? text : undefined;
}

async function listModels(): Promise<void> {
  const models = await manager.listModels(config.provider);
  for (const model of models) {
    console.log(`${model.id}${model.requires_api_key === true ? "  (key required)" : ""}`);
  }
}

function printEvent(event: AgentEvent, failed: { value: boolean }): void {
  switch (event.type) {
    case "assistant_delta":
      process.stdout.write(event.text);
      break;
    case "tool_start":
      process.stderr.write(`\n⏺ ${event.description}\n`);
      break;
    case "tool_end": {
      const lines = event.output.trimEnd().split("\n").slice(0, 6);
      process.stderr.write(`${lines.map((line) => `  ${line}`).join("\n")}\n`);
      break;
    }
    case "provider_fallback":
      process.stderr.write(
        `\n[provider] ${event.info.fromProvider} -> ${event.info.toProvider ?? "(none)"}: ${event.info.reason}${event.info.skipped ? " (skipped)" : ""}\n`,
      );
      break;
    case "retry":
      process.stderr.write(`\nretrying in ${Math.round(event.delayMs / 1000)}s (${event.attempt}/${event.maxAttempts}): ${event.message}\n`);
      break;
    case "error":
      failed.value = true;
      process.stderr.write(`\nerror: ${event.message}\n`);
      break;
    case "aborted":
      process.stderr.write("\ninterrupted\n");
      break;
    default:
      break;
  }
}

async function buildSystem(agent: string, prompt: string): Promise<string> {
  const summary = await buildContextSummary(config.cwd, prompt).catch(() => "");
  const matched = matchSkills(skills, prompt);
  const extra = `${summary ? `\n${summary}` : ""}${skillIndexPrompt(skills)}${matchedSkillsPrompt(matched)}`;
  return systemPrompt(config.cwd, agent === "plan" ? "plan" : "build", extra);
}

async function headless(cfg: Config): Promise<void> {
  const prompt = cfg.prompt ?? (await readStdinText());
  if (!prompt) {
    console.error("atlascode: no prompt (pass one as an argument or pipe it on stdin)");
    process.exit(2);
  }
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  let gateway: ApprovalGateway | undefined;
  let rl: ReturnType<typeof createInterface> | undefined;
  if (interactive && !cfg.yolo) {
    gateway = makeGateway(cfg.approvalTimeoutMs || 0);
    rl = createInterface({ input: process.stdin, output: process.stderr });
    bridgeGatewayToTerminal(gateway, rl, process.stdin);
  }
  const history: ChatMessage[] = [{ role: "system", content: await buildSystem("build", prompt) }];
  const failed = { value: false };
  const mcp = await connectMcpServers(cfg.mcpServers, (_level, message) => {
    process.stderr.write(`${message}\n`);
  });
  try {
    await runTurn(history, prompt, {
      client: manager,
      model: modelRef,
      cwd: cfg.cwd,
      approver: cfg.yolo ? async () => true : async () => false,
      permissionEngine: engine,
      approvalGateway: gateway,
      skills: skills.map((s) => ({ name: s.name, description: s.description, body: s.body, references: s.references, scripts: s.scripts, dir: s.dir })),
      maxSubagentDepth: cfg.maxSubagentDepth,
      maxConcurrentSubagents: cfg.maxConcurrentSubagents,
      autoCompact: cfg.autoCompact,
      smallModel: cfg.smallModel,
      audit: (e) => store.audit(e),
      onEvent: (e) => printEvent(e, failed),
      maxSteps: cfg.maxSteps,
    });
  } finally {
    mcp.close();
    rl?.close();
  }
  process.stdout.write("\n");
  if (failed.value) process.exitCode = 1;
}

async function repl(cfg: Config, pluginNames: string[] = []): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "atlascode> " });
  const gateway = makeGateway(cfg.approvalTimeoutMs || 0);
  bridgeGatewayToTerminal(gateway, rl, process.stdin);
  const mcp = await connectMcpServers(cfg.mcpServers, (_level, message) => {
    process.stderr.write(`${message}\n`);
  });
  const recovery = await store.recover().catch(() => undefined);
  if (recovery && recovery.interruptedTasks.length) {
    process.stdout.write(`Recovery: ${recovery.message}\n`);
  }
  const state = {
    provider: cfg.provider,
    model: cfg.model,
    agent: "build",
    sessionId: undefined as string | undefined,
    yolo: cfg.yolo,
  };
  let history: ChatMessage[] = [];
  let lastCheckpointId: string | undefined;
  let redoCheckpointId: string | undefined;

  const ensureSession = async (firstPrompt: string) => {
    if (state.sessionId) {
      const existing = await store.load(state.sessionId);
      if (existing) {
        history = existing.history.length ? existing.history : [{ role: "system", content: await buildSystem(state.agent, firstPrompt) }];
        return existing;
      }
    }
    const created = store.create({ model: `${state.provider}/${state.model}`, cwd: cfg.cwd });
    state.sessionId = created.id;
    history = [{ role: "system", content: await buildSystem(state.agent, firstPrompt) }];
    created.history = history;
    await store.save(created);
    return created;
  };

  const refreshSystem = async (prompt: string) => {
    const sys = await buildSystem(state.agent, prompt);
    if (history[0]?.role === "system") history[0] = { role: "system", content: sys };
    else history.unshift({ role: "system", content: sys });
  };

  const runAgentPrompt = async (prompt: string): Promise<void> => {
    const session = await ensureSession(prompt);
    await refreshSystem(prompt);
    // Pre-turn checkpoint powers /undo; snapshot current state for /redo.
    const pre = await store.createCheckpoint(session.id, "pre-turn").catch(() => undefined);
    lastCheckpointId = pre?.id;
    redoCheckpointId = undefined;
    const taskId = store.markTask(session.id, "repl-turn", "running", prompt.slice(0, 200));
    const failed = { value: false };
    try {
      await runTurn(history, prompt, {
        client: manager,
        model: `${state.provider}/${state.model}`,
        agent: state.agent,
        cwd: cfg.cwd,
        approver: cfg.yolo ? async () => true : async () => false,
        permissionEngine: engine,
        approvalGateway: cfg.yolo ? undefined : gateway,
        skills: skills.map((s) => ({ name: s.name, description: s.description, body: s.body, references: s.references, scripts: s.scripts, dir: s.dir })),
        maxSubagentDepth: cfg.maxSubagentDepth,
        maxConcurrentSubagents: cfg.maxConcurrentSubagents,
        autoCompact: cfg.autoCompact,
        smallModel: cfg.smallModel ?? cfg.roleModels.small,
        subagentNames: ["general", "explore", "planner", "coder", "researcher", "explorer", "debugger", "tester", "reviewer", "documentation"],
        audit: (e) => store.audit(e),
        sessionId: session.id,
        onEvent: (e) => printEvent(e, failed),
        maxSteps: cfg.maxSteps,
      });
      store.updateTask(taskId, failed.value ? "failed" : "completed");
    } catch (e) {
      store.updateTask(taskId, "failed", (e as Error).message);
      process.stderr.write(`\nerror: ${(e as Error).message}\n`);
    }
    session.history = history;
    session.model = `${state.provider}/${state.model}`;
    await store.save(session).catch(() => undefined);
    process.stdout.write("\n");
  };

  process.stdout.write("atlascode REPL — type /help for commands, /exit to leave.\n");
  rl.prompt();
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) { rl.prompt(); continue; }
    try {
      if (trimmed === "/compact") {
        if (history.length < 3) {
          process.stdout.write("nothing to compact yet\n");
        } else {
          const result = await compactMessages(manager, cfg.smallModel ?? cfg.roleModels.small ?? `${state.provider}/${state.model}`, history);
          process.stdout.write(result ? `compacted (${result.before} -> ${result.after} approx tokens)\n` : "compaction produced no summary\n");
        }
        rl.prompt();
        continue;
      }
      if (trimmed.startsWith("/")) {
        const result = await executeSlashCommand(trimmed, {
          cwd: cfg.cwd,
          manager,
          store,
          state,
          skills,
          gateway,
          mcpConnections: mcp.connections,
          pluginNames,
          sandboxMode: cfg.sandbox,
          roleModels: cfg.roleModels,
          permissionSummary: `permission categories from atlascode.json: ${JSON.stringify(cfg.permission ?? {})}; defaults: read=allow edit=ask delete=ask bash=safe-allow/blocked-deny sensitive=deny mcp=ask network=ask`,
          persistProviderKey: async (id, key) => { await saveApiKey(key, process.env, id); },
          persistDefault: async (provider, model) => {
            await updateAtlascodeConfig({ model: model ? `${provider}/${model}` : provider }).catch(() => undefined);
          },
          undo: async () => {
            if (!state.sessionId || !lastCheckpointId) return "nothing to undo (no pre-turn checkpoint yet)";
            const redo = await store.createCheckpoint(state.sessionId, "redo-point").catch(() => undefined);
            redoCheckpointId = redo?.id;
            const ok = await store.restoreCheckpoint(state.sessionId, lastCheckpointId);
            if (!ok) return "undo failed: checkpoint missing";
            const restored = await store.load(state.sessionId);
            if (restored) history = restored.history;
            lastCheckpointId = undefined;
            return "undone: restored the checkpoint taken before the last turn";
          },
          redo: async () => {
            if (!state.sessionId || !redoCheckpointId) return "nothing to redo";
            const ok = await store.restoreCheckpoint(state.sessionId, redoCheckpointId);
            if (!ok) return "redo failed: checkpoint missing";
            const restored = await store.load(state.sessionId);
            if (restored) history = restored.history;
            redoCheckpointId = undefined;
            return "redone";
          },
        });
        if (result.prompt === "__CLEAR__") {
          history = [{ role: "system", content: await buildSystem(state.agent, "") }];
          if (state.sessionId) {
            const s = await store.load(state.sessionId).catch(() => undefined);
            if (s) { s.history = history; await store.save(s); }
          }
          process.stdout.write("conversation cleared\n");
        } else {
          if (result.output) process.stdout.write(`${result.output}\n`);
          if (result.prompt && result.prompt !== "__CLEAR__") await runAgentPrompt(result.prompt);
        }
        if (result.exit) break;
      } else {
        await runAgentPrompt(trimmed);
      }
    } catch (e) {
      process.stderr.write(`error: ${(e as Error).message}\n`);
    }
    rl.prompt();
  }
  mcp.close();
  rl.close();
}

const autoUpdate = async (): Promise<void> => {
  if (!config.autoUpdate) return;
  const { update } = await import("./update.ts");
  const result = await update(false);
  if (!result.message.startsWith("already up to date")) console.error(result.message);
};

const loadPluginTools = async (): Promise<string[]> => {
  const plugins = await loadPlugins(config.plugins, atlascodeHome(), (_level, message) => {
    console.error(message);
  });
  registerPluginTools(plugins);
  return plugins.map((p) => p.plugin.name);
};

if (config.doctor) {
  const report = await runDoctor({ cwd: config.cwd, manager, testProviders: true });
  console.log(formatDoctorReport(report));
} else if (config.providersList) {
  for (const p of manager.listProviders()) {
    console.log(`${p.id === config.provider ? "*" : " "} ${p.id} (${p.apiType}) ${p.baseUrl} key=${p.apiKeyMasked} model=${p.defaultModel ?? "-"}`);
  }
  console.log(`fallback: ${config.fallbackChain.join(" -> ") || "(none)"}`);
} else if (config.updateMode) {
  if (config.updateMode !== "check") {
    await updateAtlascodeConfig({ update: { auto: config.updateMode === "auto" } });
    console.log(`auto-update ${config.updateMode === "auto" ? "enabled" : "disabled"}`);
  }
  if (config.updateMode !== "off") {
    const { update } = await import("./update.ts");
    console.log((await update(config.updateMode === "check")).message);
  }
} else if (config.update) {
  const { update } = await import("./update.ts");
  const result = await update(config.updateCheck);
  console.log(result.message);
  if (!result.updated && !result.message.startsWith("already up to date")) process.exitCode = 1;
} else if (config.serve) {
  const pluginNames = await loadPluginTools();
  await autoUpdate();
  const { runServer } = await import("./server.ts");
  const gateway = makeGateway(config.approvalTimeoutMs || 300_000);
  await runServer(config, { manager, gateway, permissionEngine: engine, skills, store, pluginNames });
} else if (config.listModels) {
  await listModels();
} else if (config.repl) {
  const pluginNames = await loadPluginTools();
  await autoUpdate();
  await repl(config, pluginNames);
} else if (config.print) {
  await loadPluginTools();
  await autoUpdate();
  await headless(config);
} else if (!process.stdout.isTTY) {
  console.error("atlascode: the terminal UI needs a TTY; use -p for headless mode or `atlascode repl`");
  process.exit(1);
} else {
  const { runTui } = await import("./ui/app.ts");
  await runTui(config);
}
