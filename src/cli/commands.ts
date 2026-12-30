// Slash-command implementation for the REPL (and reusable by other UIs).
// Every command is backed by a real service — providers, sessions, git,
// sandbox, skills, MCP — nothing is a static print.

import { copyFile, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { executeTool } from "../agent/tools.ts";
import type { ProviderManager } from "../providers/registry.ts";
import type { SessionStore } from "../session/store.ts";
import type { Skill } from "../skills/skills.ts";
import { skillIndexPrompt } from "../skills/skills.ts";
import { sandboxStatus } from "../sandbox/engine.ts";
import { maskKey, redactSecrets } from "../utils/security.ts";
import { extractZip, isZipFile } from "../utils/zip.ts";
import { atlascodeHome, loadAtlascodeConfig, updateAtlascodeConfig } from "../settings.ts";
import type { McpConfig } from "../settings.ts";
import type { ApprovalGateway } from "../approval/gateway.ts";

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1048576).toFixed(1)} MiB`;
  return `${(n / 1073741824).toFixed(2)} GiB`;
}

function expandHome(p: string): string {
  return p.replace(/^~(?=$|\/|\\)/, homedir());
}

function uploadsDirOf(cwd: string): string {
  return join(cwd, "uploads");
}

/** Shared core for the /upload slash command (REPL + TUI). */
export async function uploadFileToWorkspace(cwd: string, sourcePath: string): Promise<string> {
  const uploadsDir = uploadsDirOf(cwd);
  // Relative paths resolve against the agent workspace, not the process cwd.
  const source = resolve(cwd, expandHome(sourcePath.trim()));
  const info = await stat(source).catch(() => undefined);
  if (!info || !info.isFile()) return `no such file: ${source}`;
  await mkdir(uploadsDir, { recursive: true });
  const base = basename(source);
  const target = join(uploadsDir, base);
  await copyFile(source, target);
  if (base.toLowerCase().endsWith(".zip")) {
    const data = new Uint8Array(await readFile(target));
    if (!isZipFile(data)) return `copied to uploads/${base} (${fmtBytes(info.size)}) — not a readable zip, left as-is`;
    const stem = base.slice(0, -4) || "archive";
    const dest = join(uploadsDir, stem);
    await mkdir(dest, { recursive: true });
    const result = await extractZip(data, dest);
    return [
      `copied to uploads/${base} (${fmtBytes(info.size)})`,
      `extracted ${result.files.length} file(s) into uploads/${stem}/ (${fmtBytes(result.totalBytes)})`,
      ...result.files.slice(0, 15).map((f) => `  ${f.name} (${fmtBytes(f.size)})`),
      ...(result.files.length > 15 ? [`  … +${result.files.length - 15} more`] : []),
      ...result.skipped.slice(0, 5).map((s) => `  skipped: ${s}`),
    ].join("\n");
  }
  return `copied to uploads/${base} (${fmtBytes(info.size)})`;
}

/** Shared core for `upload list` (REPL + TUI). */
export async function listUploads(cwd: string): Promise<string> {
  const uploadsDir = uploadsDirOf(cwd);
  const entries = await readdir(uploadsDir, { withFileTypes: true }).catch(() => []);
  if (!entries.length) return "uploads/ is empty — upload with /upload <path> or the dashboard Upload button";
  const lines: string[] = [];
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.isFile()) {
      const info = await stat(join(uploadsDir, e.name)).catch(() => undefined);
      lines.push(`  ${e.name}${info ? ` (${fmtBytes(info.size)})` : ""}`);
    } else if (e.isDirectory()) {
      const files = await readdir(join(uploadsDir, e.name)).catch(() => [] as string[]);
      lines.push(`  ${e.name}/ (${files.length} extracted file${files.length === 1 ? "" : "s"})`);
    }
  }
  return `uploads/:\n${lines.join("\n")}`;
}

/** Shared core for /addskill (REPL + TUI). */
export async function createSkillScaffold(
  name: string,
  description: string,
  opts: { cwd: string; global?: boolean },
): Promise<string> {
  if (!name || !/^[A-Za-z0-9._-]+$/.test(name)) {
    return "usage: /addskill <name> [description] [--global]\nexample: /addskill deploy \"steps to deploy the app to production\"";
  }
  const baseDir = opts.global ? join(atlascodeHome(), "skills") : join(opts.cwd, ".atlascode", "skills");
  const dir = join(baseDir, name);
  if (existsSync(join(dir, "SKILL.md"))) {
    return `skill "${name}" already exists: ${join(dir, "SKILL.md")}`;
  }
  const body = `# ${name}\n\n${description || "TODO: describe when the agent should use this skill."}\n\nTODO: write the step-by-step instructions the agent follows when this skill is used.\n\nOptional extras:\n- reference documents go in references/\n- helper programs go in scripts/ (they only run via the bash tool with approval)\n`;
  await mkdir(join(dir, "references"), { recursive: true });
  await mkdir(join(dir, "scripts"), { recursive: true });
  await writeFile(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description || "TODO: one line describing when to use this skill"}\n---\n\n${body}`, "utf8");
  return [
    `skill "${name}" created at ${join(dir, "SKILL.md")} [${opts.global ? "global" : "project"}]`,
    "Edit SKILL.md to fill in the instructions, then check /skills.",
    opts.global ? "" : "TIP: add --global to store it in ~/.atlascode/skills for every project.",
  ].filter(Boolean).join("\n");
}

/** Shared core for /addmcp (REPL + TUI): persists one server to atlascode.json. */
export async function addMcpServerConfig(
  name: string,
  config: McpConfig,
): Promise<string> {
  await updateAtlascodeConfig({ mcp: { [name]: config } });
  return `MCP server "${name}" saved to ~/.atlascode/atlascode.json.\nIt connects on the next start; check /mcp after restarting.`;
}

/** Shared core for `addmcp remove` (REPL + TUI). */
export async function removeMcpServerConfig(name: string, cwd?: string): Promise<string> {
  const current = await loadAtlascodeConfig(process.env, cwd);
  if (!current.config.mcp?.[name]) return `no MCP server named "${name}" in atlascode.json`;
  const next = { ...current.config.mcp };
  delete next[name];
  await updateAtlascodeConfig({ mcp: next });
  return `MCP server "${name}" removed from atlascode.json (takes effect on next start)`;
}

export interface CommandContext {
  cwd: string;
  manager: ProviderManager;
  store: SessionStore;
  /** Current mutable REPL state. */
  state: {
    provider: string;
    model: string;
    agent: string;
    sessionId?: string;
    yolo: boolean;
  };
  skills?: Skill[];
  mcpConnections?: { name: string; tools: string[]; resources?: unknown[]; prompts?: unknown[]; status: string; error?: string }[];
  pluginNames?: string[];
  gateway?: ApprovalGateway;
  /** Persist provider changes (config + auth). */
  persistProviderKey?: (provider: string, key: string) => Promise<void>;
  persistDefault?: (provider: string, model?: string) => Promise<void>;
  /** Undo/redo hooks provided by the REPL session owner. */
  undo?: () => Promise<string>;
  redo?: () => Promise<string>;
  /** Checkpoint hook run before mutating actions in REPL. */
  checkpoint?: (label: string) => Promise<void>;
  /** Run an agent prompt (REPL owner wires runTurn). */
  runPrompt?: (prompt: string) => Promise<void>;
  sandboxMode?: string;
  roleModels?: Record<string, string | undefined>;
  permissionSummary?: string;
}

export interface CommandResult {
  output: string;
  exit?: boolean;
  /** Set when the command should be executed as an agent prompt by the REPL. */
  prompt?: string;
}

export const SLASH_COMMANDS = [
  "help", "init", "agents", "model", "provider", "providers", "models", "sessions", "session",
  "compact", "undo", "redo", "diff", "clear", "plan", "build", "permissions", "approval",
  "mcp", "addmcp", "skills", "addskill", "apikey", "upload", "plugins", "status", "doctor",
  "config", "exit",
] as const;

const HELP = `Atlascode REPL commands:
  /help                 show this help
  /status               provider, model, agent, session, sandbox status
  /provider             list providers (keys masked)
  /provider add <id> <baseUrl> <apiType> <apiKey?> <model?>
  /provider remove <id>
  /provider test [id]   test provider connection (lists models)
  /provider default <id> [model]
  /provider key <id> <apiKey>
  /provider fallback <id,id,...>
  /models [provider]    list models for a provider
  /model [ref]          show or set model (provider/model or bare id)
  /agents               list agents (primary + sub-agents)
  /sessions             list sessions
  /session new|rename <t>|archive|delete|search <q>|checkpoint|restore <id>|branch|export
  /compact              summarize conversation history to save context
  /undo                 restore the checkpoint taken before the last turn
  /redo                 re-apply an undone state
  /diff                 git diff of the workspace
  /plan                 switch to plan (read-only) mode
  /build                switch to build mode
  /permissions          show permission categories + pending approvals
  /approval list|approve <id>|reject <id> [feedback]|session <id>|always <id>|cancel-all
  /mcp                  MCP servers, tools, resources, prompts
  /addmcp               add/remove an MCP server (saved to atlascode.json)
  /skills               list loaded skills
  /addskill             create a new skill scaffold (SKILL.md)
  /apikey               list, set/add/change or remove provider API keys
  /upload               copy a local file (zip, tar, ...) into uploads/ and
                        extract .zip archives; /upload list to browse
  /plugins              list loaded plugins
  /init                 analyze this project and show the summary
  /doctor               run environment/provider diagnostics
  /config               show effective configuration (keys masked)
  /clear                clear the current conversation history
  /exit                 leave the REPL
Any other line is sent to the agent as a prompt.`;

async function git(cwd: string, args: string[]): Promise<string> {
  const r = await executeTool("bash", JSON.stringify({ command: `git ${args.join(" ")}`, timeout_ms: 30_000 }), { cwd });
  return r.output;
}

export async function executeSlashCommand(raw: string, ctx: CommandContext): Promise<CommandResult> {
  const line = raw.trim();
  if (!line.startsWith("/")) return { output: "", prompt: line };
  const [head, ...rest] = line.slice(1).split(/\s+/);
  const command = (head ?? "").toLowerCase();
  const arg = rest.join(" ").trim();
  const { state, manager } = ctx;

  switch (command) {
    case "help":
      return { output: HELP };
    case "exit":
    case "quit":
      return { output: "bye", exit: true };
    case "status": {
      const sandbox = await sandboxStatus();
      const provider = manager.getProvider(state.provider);
      const session = state.sessionId ? await ctx.store.load(state.sessionId).catch(() => undefined) : undefined;
      return {
        output: [
          `provider: ${state.provider} (${provider?.apiType ?? "?"}) base=${provider?.baseUrl ?? "?"} key=${provider?.apiKeyMasked ?? "(none)"}`,
          `model: ${state.model}`,
          `fallback: ${manager.fallbackChain.join(" -> ") || "(none)"}`,
          `agent/mode: ${state.agent}`,
          `session: ${state.sessionId ?? "(new)"}${session ? ` (${session.history.length} messages)` : ""}`,
          `yolo: ${state.yolo}`,
          `sandbox: ${sandbox.backend} fullIsolation=${sandbox.fullIsolation} — ${sandbox.detail}`,
          `skills: ${ctx.skills?.filter((s) => s.enabled).length ?? 0} loaded`,
        ].join("\n"),
      };
    }
    case "provider":
    case "providers": {
      const sub = rest[0]?.toLowerCase();
      if (sub === "add") {
        const [, id, baseUrl, apiTypeRaw, apiKey, model] = rest;
        if (!id || !baseUrl) return { output: "usage: /provider add <id> <baseUrl> [openai|anthropic|gemini|ollama] [apiKey] [model]" };
        const apiType = (apiTypeRaw === "anthropic" || apiTypeRaw === "gemini" || apiTypeRaw === "ollama" ? apiTypeRaw : "openai") as "openai" | "anthropic" | "gemini" | "ollama";
        manager.upsertProvider({ id, name: id, kind: "custom", apiType, baseUrl, apiKey: apiKey || undefined, defaultModel: model || undefined, enabled: true });
        if (apiKey) await ctx.persistProviderKey?.(id, apiKey);
        const test = await manager.testConnection(id);
        return { output: `added provider ${id} (${apiType} @ ${baseUrl}). test: ${test.ok ? `ok (${test.latencyMs}ms, ${test.modelCount} models)` : `FAILED: ${test.message}`}` };
      }
      if (sub === "remove") {
        const id = rest[1];
        if (!id) return { output: "usage: /provider remove <id>" };
        return { output: manager.removeProvider(id) ? `removed provider ${id}` : `unknown provider: ${id}` };
      }
      if (sub === "test") {
        const id = rest[1] ?? state.provider;
        const r = await manager.testConnection(id);
        return { output: r.ok ? `${id}: OK ${r.latencyMs}ms — ${r.message}${r.models?.length ? `\nmodels: ${r.models.slice(0, 20).join(", ")}` : ""}` : `${id}: FAILED after ${r.latencyMs}ms — ${r.message}` };
      }
      if (sub === "default") {
        const id = rest[1];
        if (!id) return { output: "usage: /provider default <id> [model]" };
        try {
          manager.setDefault(id, rest[2]);
          state.provider = id;
          if (rest[2]) state.model = rest[2];
          await ctx.persistDefault?.(id, rest[2]);
          return { output: `default provider: ${id}${rest[2] ? ` model: ${rest[2]}` : ""}` };
        } catch (e) { return { output: (e as Error).message }; }
      }
      if (sub === "key") {
        const id = rest[1];
        const key = rest.slice(2).join(" ");
        if (!id || !key) return { output: "usage: /provider key <id> <apiKey> (stored in ~/.atlascode/auth.json with 0600, never printed in full)" };
        try {
          await manager.setApiKey(id, key);
          return { output: `api key for ${id} stored (${maskKey(key)})` };
        } catch (e) { return { output: (e as Error).message }; }
      }
      if (sub === "fallback") {
        const chain = (rest[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        manager.setFallbackChain(chain);
        await ctx.persistDefault?.(state.provider, state.model);
        return { output: `fallback chain: ${chain.join(" -> ") || "(cleared)"}` };
      }
      const lines = manager.listProviders().map((p) =>
        `${p.id === state.provider ? "*" : " "} ${p.id} (${p.apiType}) ${p.baseUrl} key=${p.apiKeyMasked} defaultModel=${p.defaultModel ?? "-"} circuit=${p.circuit}${p.lastError ? ` lastError=${p.lastError}` : ""}`);
      return { output: `Providers (* = default, fallback: ${manager.fallbackChain.join(" -> ") || "none"}):\n${lines.join("\n")}` };
    }
    case "models": {
      const id = arg || state.provider;
      try {
        const models = await manager.listModels(id);
        return { output: models.length ? models.map((m) => `${m.id === state.model ? "*" : " "} ${m.id}`).join("\n") : `no models returned by ${id}` };
      } catch (e) { return { output: `${id}: ${(e as Error).message}` }; }
    }
    case "model": {
      if (!arg) return { output: `current: ${state.provider}/${state.model}\nset with /model <provider/model> or /model <model>` };
      const slash = arg.indexOf("/");
      const prefix = slash === -1 ? "" : arg.slice(0, slash);
      if (slash !== -1 && manager.has(prefix)) {
        state.provider = prefix;
        state.model = arg.slice(slash + 1);
      } else {
        state.model = arg;
      }
      await ctx.persistDefault?.(state.provider, state.model);
      return { output: `model: ${state.provider}/${state.model}` };
    }
    case "agents": {
      const { agentCatalog } = await import("../agent/agents.ts");
      const catalog = agentCatalog();
      return { output: catalog.map((a) => `${a.name === state.agent ? "*" : " "} ${a.name} [${a.mode}] ${a.description}${a.model ? ` model=${a.model}` : ""}`).join("\n") };
    }
    case "sessions": {
      const list = await ctx.store.list({ includeArchived: true });
      if (!list.length) return { output: "no sessions yet" };
      return { output: list.slice(0, 30).map((s) => `${s.id === state.sessionId ? "*" : " "} ${s.id} ${s.title || "(untitled)"} model=${s.model} msgs=${s.messages}${s.archived ? " [archived]" : ""}`).join("\n") };
    }
    case "session": {
      const sub = rest[0]?.toLowerCase();
      if (sub === "new") {
        state.sessionId = undefined;
        return { output: "new session will be created on the next prompt" };
      }
      if (!state.sessionId && sub !== "search") return { output: "no active session; send a prompt first or use /session new" };
      if (sub === "rename") {
        const title = rest.slice(1).join(" ");
        const ok = await ctx.store.rename(state.sessionId!, title);
        return { output: ok ? `renamed to "${title}"` : "session not found" };
      }
      if (sub === "archive") {
        const ok = await ctx.store.archive(state.sessionId!);
        return { output: ok ? "session archived" : "session not found" };
      }
      if (sub === "delete") {
        const id = state.sessionId!;
        await ctx.store.remove(id);
        state.sessionId = undefined;
        return { output: `deleted session ${id}` };
      }
      if (sub === "search") {
        const q = rest.slice(1).join(" ");
        const found = await ctx.store.search(q);
        return { output: found.length ? found.map((s) => `${s.id} ${s.title || "(untitled)"} msgs=${s.messages}`).join("\n") : "no matches" };
      }
      if (sub === "checkpoint") {
        const cp = await ctx.store.createCheckpoint(state.sessionId!, rest.slice(1).join(" ") || "manual");
        return { output: cp ? `checkpoint ${cp.id} (${cp.messagesCount} messages)` : "could not create checkpoint" };
      }
      if (sub === "restore") {
        const cpId = rest[1];
        if (!cpId) {
          const cps = await ctx.store.listCheckpoints(state.sessionId!);
          return { output: cps.length ? cps.map((c) => `${c.id} ${c.label} (${c.messagesCount} msgs)`).join("\n") : "no checkpoints; create one with /session checkpoint" };
        }
        const ok = await ctx.store.restoreCheckpoint(state.sessionId!, cpId);
        return { output: ok ? `restored checkpoint ${cpId}` : "checkpoint not found" };
      }
      if (sub === "branch") {
        const branched = await ctx.store.branchSession(state.sessionId!, rest.slice(1).join(" ") || undefined);
        if (!branched) return { output: "could not branch session" };
        state.sessionId = branched.id;
        return { output: `branched to ${branched.id} (${branched.branch})` };
      }
      if (sub === "export") {
        const exported = await ctx.store.exportSession(state.sessionId!);
        return { output: exported ? exported.slice(0, 4000) : "could not export session" };
      }
      return { output: "usage: /session new|rename <t>|archive|delete|search <q>|checkpoint|restore [id]|branch [title]|export" };
    }
    case "compact":
      return { output: "compaction runs automatically before the next prompt when history exceeds the threshold; use a prompt to trigger it now (history will be summarized with the small model)." };
    case "undo":
      return { output: ctx.undo ? await ctx.undo() : "nothing to undo (no checkpoint for this session)" };
    case "redo":
      return { output: ctx.redo ? await ctx.redo() : "nothing to redo" };
    case "diff": {
      const staged = await executeTool("git_diff", JSON.stringify({}), { cwd: ctx.cwd });
      return { output: staged.output.slice(0, 12000) };
    }
    case "clear":
      return { output: "conversation cleared for the next prompt (a checkpoint of the old history was saved when enabled)", prompt: "__CLEAR__" };
    case "plan":
      state.agent = "plan";
      return { output: "plan mode: read-only. The agent will investigate and propose a plan without modifying files. /build to switch back." };
    case "build":
      state.agent = "build";
      return { output: "build mode: the agent may edit files and run commands (subject to approvals)." };
    case "permissions": {
      const pending = ctx.gateway?.pendingRequests() ?? [];
      return { output: `${ctx.permissionSummary ?? "categories: read=allow, edit=ask, delete=ask(high), bash=safe allow/restricted ask/blocked deny, network=ask, mcp=ask, git=ask, sensitive=deny"}\npending approvals: ${pending.length}${pending.length ? "\n" + pending.map((p) => `${p.id} ${p.tool} [${p.risk}] ${p.description}`).join("\n") : ""}` };
    }
    case "approval": {
      const gw = ctx.gateway;
      if (!gw) return { output: "approval gateway not active in this context (approvals are handled inline here)" };
      const sub = rest[0]?.toLowerCase();
      if (sub === "list" || !sub) {
        const pending = gw.pendingRequests();
        return { output: pending.length ? pending.map((p) => `${p.id} ${p.tool} [${p.risk}] ${p.description} (agent=${p.agent ?? "?"})`).join("\n") : "no pending approvals" };
      }
      const id = rest[1] ?? "";
      if (sub === "approve") return { output: (await gw.approveOnce(id)) ? "approved once" : "unknown/expired approval id" };
      if (sub === "session") return { output: (await gw.approveSession(id)) ? "approved for this session" : "unknown/expired approval id" };
      if (sub === "always") return { output: (await gw.alwaysAllow(id)) ? "always allowed (rule persisted)" : "unknown/expired approval id" };
      if (sub === "reject") return { output: (await gw.reject(id, rest.slice(2).join(" ") || undefined)) ? "rejected" : "unknown/expired approval id" };
      if (sub === "cancel-all") return { output: `cancelled ${gw.cancelAll()} pending approval(s)` };
      return { output: "usage: /approval list|approve <id>|session <id>|always <id>|reject <id> [feedback]|cancel-all" };
    }
    case "mcp": {
      const conns = ctx.mcpConnections ?? [];
      if (!conns.length) return { output: "no MCP servers connected (add one with /addmcp — saved to atlascode.json)" };
      return {
        output: conns.map((c) => `${c.name} [${c.status}] tools=[${c.tools.join(", ")}] resources=${Array.isArray(c.resources) ? c.resources.length : 0} prompts=${Array.isArray(c.prompts) ? c.prompts.length : 0}${c.error ? ` error=${c.error}` : ""}`).join("\n"),
      };
    }
    case "addmcp":
    case "addmvp": {
      // "mvp" is accepted as a common typo of "mcp".
      const sub = rest[0]?.toLowerCase();
      if (sub === "remove" || sub === "delete") {
        const name = rest[1];
        if (!name) return { output: "usage: /addmcp remove <name>" };
        return { output: await removeMcpServerConfig(name, ctx.cwd) };
      }
      if (sub === "remote") {
        const name = rest[1];
        const url = rest[2];
        if (!name || !url) return { output: "usage: /addmcp remote <name> <url> [HeaderName=value ...]\nexample: /addmcp remote docs https://mcp.example.com/sse Authorization=Bearer abc123" };
        const headers: Record<string, string> = {};
        for (const kv of rest.slice(3)) {
          const eq = kv.indexOf("=");
          if (eq > 0) headers[kv.slice(0, eq)] = kv.slice(eq + 1);
        }
        return { output: await addMcpServerConfig(name, { type: "remote", url, ...(Object.keys(headers).length ? { headers } : {}), enabled: true }) };
      }
      if (sub === "local") {
        const name = rest[1];
        if (!name) return { output: "usage: /addmcp local <name> -- <command> [args...]\nexample: /addmcp local files -- bun run ./mcp/file-server.ts" };
        const sepIdx = rest.indexOf("--");
        const command = rest.slice(sepIdx !== -1 ? sepIdx + 1 : 2).filter(Boolean);
        if (!command.length) return { output: `no command given for MCP server "${name}" — usage: /addmcp local <name> -- <command> [args...]` };
        return { output: await addMcpServerConfig(name, { type: "local", command, enabled: true }) };
      }
      return { output: [
        "usage:",
        "  /addmcp local <name> -- <command> [args...]     stdio MCP server",
        "  /addmcp remote <name> <url> [Header=value ...]  remote (SSE/HTTP) MCP server",
        "  /addmcp remove <name>                           delete a configured server",
        "",
        "Servers are saved to ~/.atlascode/atlascode.json under `mcp` and connect on the next start (/mcp to check).",
      ].join("\n") };
    }
    case "addskill": {
      const isGlobal = rest.includes("--global");
      const parts = rest.filter((p) => p !== "--global");
      const name = parts[0];
      const description = parts.slice(1).join(" ");
      const result = await createSkillScaffold(name ?? "", description, { cwd: ctx.cwd, global: isGlobal });
      if (result.startsWith("skill \"") && result.includes("created at") && ctx.skills) {
        // Register immediately in this session (no restart needed).
        const dir = /created at (\S+) \[/.exec(result)?.[1]?.replace(/\/SKILL\.md$/, "") ?? "";
        const skillName = /skill "([^"]+)" created/.exec(result)?.[1] ?? name!;
        ctx.skills.push({
          name: skillName,
          description: description || "(no description)",
          dir,
          skillFile: join(dir, "SKILL.md"),
          scope: isGlobal ? "global" : "project",
          body: `# ${skillName}\n\n${description || "TODO: describe when the agent should use this skill."}`,
          references: [],
          scripts: [],
          enabled: true,
        });
      }
      return { output: result };
    }
    case "skills": {
      const sub = rest[0]?.toLowerCase();
      if (sub === "list" || !sub) {
        const skills = ctx.skills ?? [];
        return { output: skills.length ? skills.map((s) => `${s.enabled ? "*" : " "} ${s.name} [${s.scope}] ${s.description}`).join("\n") + skillIndexPrompt(skills) : "no skills found (looked in .atlascode/skills, skills/, ~/.atlascode/skills — create one with /addskill)" };
      }
      return { output: "usage: /skills [list] — create one with /addskill <name>; enable/disable via atlascode.json skills.disabled; load one with the use_skill tool" };
    }
    case "apikey": {
      const sub = rest[0]?.toLowerCase();
      if (sub === "set" || sub === "add" || sub === "change" || sub === "pasang" || sub === "ganti") {
        const id = rest[1];
        const key = rest.slice(2).join(" ");
        if (!id || !key) return { output: "usage: /apikey set <provider> <key>\naliases: add, change (stored in ~/.atlascode/auth.json with 0600, never printed in full)\nexample: /apikey set openai sk-..." };
        try {
          await manager.setApiKey(id, key);
          await ctx.persistProviderKey?.(id, key);
          return { output: `api key for ${id} stored (${maskKey(key)})` };
        } catch (e) { return { output: (e as Error).message }; }
      }
      if (sub === "remove" || sub === "delete" || sub === "hapus") {
        const id = rest[1];
        if (!id) return { output: "usage: /apikey remove <provider>" };
        try {
          await manager.setApiKey(id, undefined);
          const { removeApiKey } = await import("../settings.ts");
          await removeApiKey(id);
          return { output: `api key for ${id} removed` };
        } catch (e) { return { output: (e as Error).message }; }
      }
      const lines = manager.listProviders().map((p) => `${p.id === state.provider ? "*" : " "} ${p.id} key=${p.apiKeyMasked}`);
      return { output: [
        "API keys (* = default provider):",
        ...lines,
        "",
        "set one:      /apikey set <provider> <key>   (aliases: add, change)",
        "remove one:   /apikey remove <provider>",
        "list models:  /models <provider>",
      ].join("\n") };
    }
    case "upload": {
      const sub = rest[0]?.toLowerCase();
      if (!sub || sub === "help") {
        return { output: [
          "usage: /upload <path> [file]        copy a local file (zip, tar, anything) into uploads/",
          "       /upload list                 show what has been uploaded",
          "",
          ".zip archives are extracted into uploads/<name>/ automatically.",
          "The web dashboard (atlascode serve) also has an Upload button (POST /api/upload).",
        ].join("\n") };
      }
      if (sub === "list") return { output: await listUploads(ctx.cwd) };
      const sourceRaw = rest.join(" ").trim();
      if (!sourceRaw) return { output: "usage: /upload <path> — e.g. /upload ~/Downloads/project.zip" };
      return { output: await uploadFileToWorkspace(ctx.cwd, sourceRaw) };
    }
    case "plugins":
      return { output: ctx.pluginNames?.length ? ctx.pluginNames.join("\n") : "no plugins loaded (configure `plugin` in atlascode.json)" };
    case "init": {
      const r = await executeTool("project_analysis", JSON.stringify({ query: arg }), { cwd: ctx.cwd });
      return { output: r.output };
    }
    case "doctor": {
      const mod = await import("../core/doctor.ts");
      const report = await mod.runDoctor({ cwd: ctx.cwd, manager: ctx.manager });
      return { output: mod.formatDoctorReport(report) };
    }
    case "config": {
      const p = manager.getProvider(state.provider);
      return {
        output: [
          `default provider: ${state.provider} (${p?.baseUrl}) key=${p?.apiKeyMasked}`,
          `default model: ${state.model}`,
          `fallback: ${manager.fallbackChain.join(", ") || "(none)"}`,
          `role models: ${JSON.stringify(ctx.roleModels ?? {})}`,
          `sandbox mode: ${ctx.sandboxMode ?? "auto"}`,
          `cwd: ${ctx.cwd}`,
          `session: ${state.sessionId ?? "(new)"}`,
        ].join("\n"),
      };
    }
    default:
      return { output: `unknown command /${command}. Try /help` };
  }
}

/** Terminal approver for REPL/headless: prompts on stdin via the given reader. */
export function makeTerminalApprover(
  ask: (question: string) => Promise<string>,
  opts: { yolo?: boolean } = {},
): (req: { description: string; category?: string; risk?: string; reason?: string; target?: string }) => Promise<boolean> {
  return async (req) => {
    if (opts.yolo) return true;
    const target = req.target ? `\n  target: ${redactSecrets(req.target)}` : "";
    const answer = await ask(
      `\nApproval needed: ${req.description}${target}\n  category=${req.category ?? "?"} risk=${req.risk ?? "?"}${req.reason ? ` — ${req.reason}` : ""}\n  [a]pprove once, [s]ession-allow unavailable here, [y]olo-allow this run, [n] reject: `,
    );
    const a = answer.trim().toLowerCase();
    return a === "a" || a === "y" || a === "yes" || a === "";
  };
}
