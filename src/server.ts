// HTTP API server + web dashboard for atlascode.
//
// Security posture:
// - Binds to 127.0.0.1 by default. Binding a non-loopback host requires
//   ATLASCODE_SERVER_TOKEN (the server refuses to start unauthenticated there).
// - CORS is never wildcard in production: only loopback origins (when bound
//   locally) or exact origins listed in ATLASCODE_CORS_ORIGIN are reflected.
// - Tool execution goes through the permission engine + approval gateway, so
//   dashboard/API approvals genuinely gate execution (with audit logging).

import { ZelClient } from "./api/client.ts";
import type { ChatMessage, Usage } from "./api/types.ts";
import { agentCatalog } from "./agent/agents.ts";
import type { Tool } from "./agent/tools.ts";
import { runTurn, systemPrompt, type AgentEvent } from "./agent/loop.ts";
import { buildContextSummary } from "./context/engine.ts";
import { APP_NAME, APP_VERSION, providerInstancesFromSettings, type Config } from "./config.ts";
import { connectMcpServers, type McpRuntime } from "./mcp/index.ts";
import { ProviderManager, buildBuiltinInstances } from "./providers/registry.ts";
import type { ProviderInstanceConfig } from "./providers/types.ts";
import { PermissionEngine } from "./permissions/engine.ts";
import { ApprovalGateway } from "./approval/gateway.ts";
import { sandboxStatus } from "./sandbox/engine.ts";
import { SessionStore, type SessionStats } from "./session/store.ts";
import { loadSkills, matchSkills, matchedSkillsPrompt, skillIndexPrompt, type Skill } from "./skills/skills.ts";
import { DASHBOARD_HTML } from "./dashboard/html.ts";
import { saveApiKey } from "./settings.ts";
import { atlascodeHome } from "./settings.ts";
import { join } from "node:path";
import { mkdir, readFile } from "node:fs/promises";
import { extractZip, isZipFile } from "./utils/zip.ts";

export interface ServerDeps {
  manager?: ProviderManager;
  gateway?: ApprovalGateway;
  permissionEngine?: PermissionEngine;
  skills?: Skill[];
  mcp?: McpRuntime;
  pluginNames?: string[];
  store?: SessionStore;
}

interface TurnBody {
  prompt?: string;
  session_id?: string;
  model?: string;
  agent?: string;
  stream?: boolean;
  yolo?: boolean;
}

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function defaultManager(config: Config): ProviderManager {
  const override: ProviderInstanceConfig = {
    id: "zelapi",
    apiType: "openai",
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    defaultModel: config.model,
  };
  const instances = [
    ...providerInstancesFromSettings(config.providers ?? {}),
    override,
  ];
  return new ProviderManager({
    env: process.env,
    instances,
    defaultProvider: config.provider || "zelapi",
    defaultModel: config.model,
    fallbackChain: config.fallbackChain ?? [],
    onPersistKey: (id, key) => { if (key) return saveApiKey(key, process.env, id); },
  });
}

export function openApiSpec(): Record<string, unknown> {
  const json = (description: string) => ({ description, content: { "application/json": {} } });
  return {
    openapi: "3.1.0",
    info: { title: "Atlascode API", version: APP_VERSION, description: "Multi-provider coding agent HTTP API. Authenticate with Authorization: Bearer $ATLASCODE_SERVER_TOKEN when a token is configured (required for non-loopback binds)." },
    paths: {
      "/health": { get: { summary: "Liveness + version", responses: { "200": json("status") } } },
      "/api/status": { get: { summary: "Aggregated overview (providers, sessions, sandbox, pending approvals)", responses: { "200": json("status") } } },
      "/api/turn": { post: { summary: "Run one agent turn (SSE when stream=true). Approvals arrive as approval_requested events and are answered via /api/approvals/{id}/respond.", requestBody: { content: { "application/json": { schema: { type: "object", required: ["prompt"], properties: { prompt: { type: "string" }, session_id: { type: "string" }, model: { type: "string" }, agent: { type: "string" }, stream: { type: "boolean" }, yolo: { type: "boolean" } } } } } }, responses: { "200": json("result or SSE stream") } } },
      "/api/upload": { post: { summary: "Upload files (multipart/form-data, field \"file\", repeatable). .zip archives are extracted into uploads/<name>/ unless ?extract=0.", responses: { "200": json("files") } } },
      "/api/sessions": { get: { summary: "List sessions", responses: { "200": json("sessions") } } },
      "/api/sessions/search": { get: { summary: "Search sessions (?q=)", responses: { "200": json("sessions") } } },
      "/api/sessions/{id}": { get: { summary: "Load session", responses: { "200": json("session"), "404": json("error") } }, delete: { summary: "Delete session", responses: { "200": json("ok") } } },
      "/api/sessions/{id}/rename": { post: { summary: "Rename session {title}", responses: { "200": json("ok") } } },
      "/api/sessions/{id}/archive": { post: { summary: "Archive/unarchive {archived}", responses: { "200": json("ok") } } },
      "/api/sessions/{id}/checkpoint": { post: { summary: "Create checkpoint {label}", responses: { "200": json("checkpoint") } } },
      "/api/sessions/{id}/checkpoints": { get: { summary: "List checkpoints", responses: { "200": json("checkpoints") } } },
      "/api/sessions/{id}/restore": { post: { summary: "Restore checkpoint {checkpoint_id}", responses: { "200": json("ok") } } },
      "/api/sessions/{id}/branch": { post: { summary: "Branch session {title}", responses: { "200": json("session") } } },
      "/api/sessions/{id}/export": { get: { summary: "Export session JSON", responses: { "200": json("export") } } },
      "/api/providers": { get: { summary: "List providers (keys masked)", responses: { "200": json("providers") } }, post: { summary: "Add/update provider {id,baseUrl,apiType,apiKey,model}", responses: { "200": json("provider") } } },
      "/api/providers/{id}/test": { post: { summary: "Test provider connection (lists models)", responses: { "200": json("result") } } },
      "/api/providers/{id}/key": { post: { summary: "Set provider API key {apiKey}", responses: { "200": json("ok") } } },
      "/api/providers/default": { post: { summary: "Set default provider/model {provider,model}", responses: { "200": json("ok") } } },
      "/api/models": { get: { summary: "List models (?provider=)", responses: { "200": json("models") } } },
      "/api/agents": { get: { summary: "Agent catalogue", responses: { "200": json("agents") } } },
      "/api/skills": { get: { summary: "Loaded skills", responses: { "200": json("skills") } } },
      "/api/mcp": { get: { summary: "MCP connections (tools/resources/prompts)", responses: { "200": json("connections") } } },
      "/api/plugins": { get: { summary: "Loaded plugin names", responses: { "200": json("plugins") } } },
      "/api/tools": { get: { summary: "Registered tools with categories", responses: { "200": json("tools") } } },
      "/api/permissions": { get: { summary: "Permission summary + pending approvals", responses: { "200": json("permissions") } } },
      "/api/approvals": { get: { summary: "Pending approval requests", responses: { "200": json("approvals") } } },
      "/api/approvals/{id}/respond": { post: { summary: "Respond {outcome, feedback?}", responses: { "200": json("ok") } } },
      "/api/sandbox": { get: { summary: "Sandbox backend status", responses: { "200": json("sandbox") } } },
      "/api/audit": { get: { summary: "Recent audit entries (?limit=)", responses: { "200": json("entries") } } },
      "/api/events": { get: { summary: "SSE stream of agent/approval events", responses: { "200": json("event stream") } } },
      "/api/doctor": { get: { summary: "Diagnostics (env created? providers test with ?test=1)", responses: { "200": json("report") } } },
      "/openapi.json": { get: { summary: "This OpenAPI document", responses: { "200": json("openapi") } } },
    },
  };
}

export async function runServer(config: Config, deps: ServerDeps = {}): Promise<ReturnType<typeof Bun.serve>> {
  const token = process.env.ATLASCODE_SERVER_TOKEN;
  const loopback = isLoopbackHost(config.host);
  if (!loopback && !token) {
    throw new Error(
      `refusing to bind ${config.host} without authentication: set ATLASCODE_SERVER_TOKEN, or bind 127.0.0.1 and tunnel/proxy to it`,
    );
  }

  const manager = deps.manager ?? defaultManager(config);
  const store = deps.store ?? new SessionStore(join(atlascodeHome(process.env), "sessions"));
  const skills = deps.skills ?? (await loadSkills({ cwd: config.cwd }).catch(() => [] as Skill[]));
  const engine = deps.permissionEngine ?? new PermissionEngine({ config: config.permission ?? {} });
  const gateway = deps.gateway ?? new ApprovalGateway({
    timeoutMs: config.approvalTimeoutMs || 300_000,
    onAudit: (entry) => store.audit(entry),
    onAlwaysAllow: (info) => {
      store.audit({ kind: "permission_always_allow", tool: info.tool, category: String(info.category), target: info.target, detail: "rule captured from dashboard/API approval" });
    },
  });
  const auditRecent: { at: number; kind: string; tool?: string; outcome?: string; detail?: string }[] = [];
  gateway.subscribe((event) => {
    broadcast(event.type === "audit" ? event.entry : event);
    if (event.type === "audit") auditRecent.push(event.entry);
  });

  const catalog = agentCatalog(config.agents ?? {});
  const mcp = deps.mcp ?? (await connectMcpServers(config.mcpServers ?? {}, (level, message) => {
    console[level === "info" ? "log" : "error"](message);
  }));
  const pluginNames = deps.pluginNames ?? [];

  const busy = new Set<string>();
  const sseClients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const wsClients = new Set<{ send: (data: string) => void }>();
  const encoder = new TextEncoder();

  function broadcast(data: unknown): void {
    const line = `data: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try { client.enqueue(encoder.encode(line)); } catch { sseClients.delete(client); }
    }
    for (const ws of wsClients) {
      try { ws.send(JSON.stringify(data)); } catch { wsClients.delete(ws); }
    }
  }

  const corsOrigin = (request: Request): string | undefined => {
    const origin = request.headers.get("origin");
    if (!origin) return undefined;
    const configured = (process.env.ATLASCODE_CORS_ORIGIN ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (configured.includes(origin)) return origin;
    if (loopback) {
      try {
        const u = new URL(origin);
        if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return origin;
      } catch { /* ignore */ }
    }
    return undefined;
  };

  const corsHeaders = (request: Request): Record<string, string> => {
    const headers: Record<string, string> = {
      "access-control-allow-headers": "content-type, authorization",
      "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
      vary: "Origin",
    };
    const allowed = corsOrigin(request);
    if (allowed) headers["access-control-allow-origin"] = allowed;
    return headers;
  };

  const json = (request: Request, data: unknown, status = 200): Response =>
    Response.json(data, { status, headers: corsHeaders(request) });

  const noteUsage = (stats: SessionStats, usage: Usage): void => {
    const prompt = usage.prompt_tokens ?? 0;
    const completion = usage.completion_tokens ?? 0;
    stats.input += prompt;
    stats.output += completion;
    stats.cached += usage.prompt_tokens_details?.cached_tokens ?? 0;
    stats.context = prompt + completion;
  };

  const handleTurn = async (request: Request): Promise<Response> => {
    let body: TurnBody;
    try {
      body = (await request.json()) as TurnBody;
    } catch {
      return json(request, { error: "invalid JSON body" }, 400);
    }
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) return json(request, { error: "prompt is required" }, 400);

    const agent = typeof body.agent === "string" && body.agent ? body.agent : "build";
    const modelRef = typeof body.model === "string" && body.model ? body.model : `${config.provider}/${config.model}`;
    const resolved = manager.resolve(modelRef);
    const model = `${resolved.provider}/${resolved.model}`;
    const yolo = body.yolo === true || config.yolo;
    const session =
      typeof body.session_id === "string"
        ? await store.load(body.session_id)
        : store.create({ model, cwd: config.cwd });
    if (!session) return json(request, { error: `session not found: ${body.session_id}` }, 404);
    if (busy.has(session.id)) return json(request, { error: "session is busy" }, 409);
    busy.add(session.id);

    // Automatic checkpoint before the turn mutates anything + crash-recovery task.
    await store.createCheckpoint(session.id, "pre-turn").catch(() => undefined);
    const taskId = store.markTask(session.id, "turn", "running", prompt.slice(0, 200));

    const matched = matchSkills(skills, prompt);
    let history: ChatMessage[];
    if (session.history.length > 0) {
      history = session.history;
    } else {
      const summary = await buildContextSummary(session.cwd || config.cwd, prompt).catch(() => "");
      const extra = `${summary ? `\n${summary}` : ""}${skillIndexPrompt(skills)}${matchedSkillsPrompt(matched)}`;
      history = [{ role: "system", content: systemPrompt(session.cwd || config.cwd, agent, extra) }];
    }
    const stats: SessionStats = session.stats ? { ...session.stats } : { input: 0, output: 0, cached: 0, context: 0 };
    const spec = catalog.find((a) => a.name === agent);

    const finish = async (): Promise<void> => {
      session.history = history;
      session.model = model;
      session.stats = stats;
      await store.save(session).catch(() => undefined);
      store.updateTask(taskId, "completed");
      busy.delete(session.id);
    };

    const turnOptions = (onEvent: (e: AgentEvent) => void) => ({
      client: manager,
      model,
      cwd: session.cwd || config.cwd,
      agent,
      approver: yolo ? (async () => true) : (async () => false),
      permissionEngine: engine,
      ...(yolo ? {} : { approvalGateway: gateway }),
      tools: spec?.tools,
      permission: spec?.permission ?? config.permission,
      smallModel: config.smallModel,
      autoCompact: config.autoCompact,
      maxSteps: config.maxSteps,
      maxSubagentDepth: config.maxSubagentDepth,
      maxConcurrentSubagents: config.maxConcurrentSubagents,
      skills: skills.map((s) => ({ name: s.name, description: s.description, body: s.body, references: s.references, scripts: s.scripts, dir: s.dir })),
      subagentNames: catalog.filter((a) => a.mode !== "primary").map((a) => a.name),
      resolveSubagent: (name: string) => {
        const s = catalog.find((a) => a.name === name);
        if (!s) return undefined;
        const roleModel = s.model ?? (name === "planner" || name === "plan" ? config.roleModels.plan : name === "debugger" ? config.roleModels.debug : config.roleModels.subagent);
        return {
          systemPrompt: s.prompt ?? systemPrompt(config.cwd, name),
          model: roleModel,
          tools: s.tools,
          permission: s.permission as never,
        };
      },
      sessionId: session.id,
      audit: (entry: { kind: string; tool?: string; category?: string; risk?: string; agent?: string; target?: string; outcome?: string; detail?: string }) => store.audit(entry),
      onEvent,
    });

    const noteEvent = (event: AgentEvent): void => {
      if (event.type === "usage") noteUsage(stats, event.usage);
      if (event.type === "tool_end") store.recordToolExecution(session.id, event.call.function.name, event.ok, event.output);
      broadcast(event);
    };

    try {
      if (body.stream === true) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const send = (event: unknown): void => {
              try { controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)); } catch { /* closed */ }
            };
            send({ type: "start", session_id: session.id });
            void (async () => {
              try {
                await runTurn(history, prompt, turnOptions((event) => { noteEvent(event); send(event); }));
                await finish();
                send({ type: "done", session_id: session.id });
              } catch (error) {
                store.updateTask(taskId, "failed", (error as Error).message);
                busy.delete(session.id);
                send({ type: "error", message: (error as Error).message });
              } finally {
                try {
                  controller.enqueue(encoder.encode("data: [DONE]\n\n"));
                  controller.close();
                } catch { /* closed */ }
              }
            })();
          },
        });
        return new Response(stream, {
          headers: { ...corsHeaders(request), "content-type": "text/event-stream", "cache-control": "no-cache" },
        });
      }

      let text = "";
      let failure: string | undefined;
      const toolCalls: { tool: string; ok: boolean; output: string }[] = [];
      await runTurn(history, prompt, turnOptions((event) => {
        noteEvent(event);
        if (event.type === "assistant_done" && event.text) text = event.text;
        if (event.type === "tool_end") toolCalls.push({ tool: event.call.function.name, ok: event.ok, output: event.output });
        if (event.type === "error") failure = event.message;
      }));
      await finish();
      return json(request, { session_id: session.id, text, tool_calls: toolCalls, ...(failure ? { error: failure } : {}) }, failure ? 502 : 200);
    } catch (error) {
      store.updateTask(taskId, "failed", (error as Error).message);
      busy.delete(session.id);
      return json(request, { error: (error as Error).message }, 500);
    }
  };

  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    idleTimeout: 0,
    websocket: {
      open(ws) { wsClients.add(ws as unknown as { send: (d: string) => void }); },
      close(ws) { wsClients.delete(ws as unknown as { send: (d: string) => void }); },
      message() { /* server-to-client event stream only */ },
    },
    async fetch(request, srv) {
      const url = new URL(request.url);
      if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders(request) });
      if (token && request.headers.get("authorization") !== `Bearer ${token}`) {
        return json(request, { error: "unauthorized" }, 401);
      }
      if (request.method === "GET" && url.pathname === "/health") {
        return json(request, { ok: true, name: APP_NAME, version: APP_VERSION });
      }
      if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/dashboard")) {
        return new Response(DASHBOARD_HTML, { headers: { "content-type": "text/html; charset=utf-8", ...corsHeaders(request) } });
      }
      if (request.method === "GET" && url.pathname === "/openapi.json") {
        return json(request, openApiSpec());
      }
      if (request.method === "GET" && url.pathname === "/ws/events") {
        if (srv.upgrade(request)) return undefined;
        return json(request, { error: "websocket upgrade required" }, 426);
      }
      if (!url.pathname.startsWith("/api/")) return json(request, { error: "not found" }, 404);

      const route = url.pathname;

      if (request.method === "GET" && route === "/api/status") {
        const sessions = await store.list().catch(() => []);
        return json(request, {
          ok: true, name: APP_NAME, version: APP_VERSION,
          provider: manager.defaultProvider, model: manager.defaultModel ?? config.model,
          fallback: manager.fallbackChain,
          sessions: sessions.length,
          providers: manager.listProviders().length,
          pendingApprovals: gateway.pendingRequests().length,
          agent: "build",
          sandbox: await sandboxStatus(),
        });
      }
      if (request.method === "GET" && route === "/api/agents") return json(request, catalog);
      if (request.method === "GET" && route === "/api/skills") {
        return json(request, skills.map((s) => ({ name: s.name, description: s.description, scope: s.scope, references: s.references, scripts: s.scripts, enabled: s.enabled })));
      }
      if (request.method === "GET" && route === "/api/plugins") return json(request, pluginNames);
      if (request.method === "GET" && route === "/api/mcp") return json(request, mcp.connections);
      if (request.method === "GET" && route === "/api/tools") {
        const { allTools } = await import("./agent/tools.ts");
        const tools: Tool[] = allTools();
        return json(request, tools.map((t) => ({ name: t.name, readOnly: t.readOnly, description: t.definition.function.description })));
      }
      if (request.method === "GET" && route === "/api/sandbox") return json(request, await sandboxStatus(true));
      if (request.method === "GET" && route === "/api/permissions") {
        return json(request, {
          config: config.permission ?? {},
          pendingApprovals: gateway.pendingRequests(),
          sessionApprovals: gateway.sessionApprovalCount(),
        });
      }
      if (request.method === "GET" && route === "/api/approvals") return json(request, gateway.pendingRequests());
      const approvalMatch = /^\/api\/approvals\/([^/]+)\/respond$/.exec(route);
      if (approvalMatch && request.method === "POST") {
        const id = decodeURIComponent(approvalMatch[1]!);
        const body = (await request.json().catch(() => ({}))) as { outcome?: string; feedback?: string };
        const allowed = ["approve_once", "approve_session", "always_allow", "reject", "reject_with_feedback", "cancel"];
        if (!body.outcome || !allowed.includes(body.outcome)) return json(request, { error: `outcome must be one of ${allowed.join(", ")}` }, 400);
        const ok = await gateway.respond(id, { outcome: body.outcome as never, feedback: body.feedback });
        return ok ? json(request, { ok: true }) : json(request, { error: "approval not found or already decided" }, 404);
      }
      if (request.method === "GET" && route === "/api/audit") {
        const limit = Math.min(500, Number(url.searchParams.get("limit")) || 100);
        return json(request, auditRecent.slice(-limit));
      }
      if (request.method === "GET" && route === "/api/doctor") {
        const { runDoctor } = await import("./core/doctor.ts");
        const report = await runDoctor({ cwd: config.cwd, manager, testProviders: url.searchParams.get("test") === "1" });
        return json(request, report);
      }
      if (request.method === "GET" && route === "/api/events") {
        let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controllerRef = controller;
            sseClients.add(controller);
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "subscribed" })}\n\n`));
          },
          cancel() { if (controllerRef) sseClients.delete(controllerRef); },
        });
        return new Response(stream, { headers: { ...corsHeaders(request), "content-type": "text/event-stream", "cache-control": "no-cache" } });
      }

      // Providers
      if (route === "/api/providers") {
        if (request.method === "GET") return json(request, manager.listProviders());
        if (request.method === "POST") {
          const body = (await request.json().catch(() => ({}))) as { id?: string; baseUrl?: string; apiType?: string; apiKey?: string; model?: string; headers?: Record<string, string> };
          if (!body.id || !body.baseUrl) return json(request, { error: "id and baseUrl are required" }, 400);
          const apiType = body.apiType === "anthropic" || body.apiType === "gemini" || body.apiType === "ollama" ? body.apiType : "openai";
          manager.upsertProvider({ id: body.id, name: body.id, kind: "custom", apiType, baseUrl: body.baseUrl, apiKey: body.apiKey || undefined, defaultModel: body.model || undefined, headers: body.headers, enabled: true });
          if (body.apiKey) await saveApiKey(body.apiKey, process.env, body.id).catch(() => undefined);
          return json(request, manager.getProvider(body.id));
        }
        return json(request, { error: "method not allowed" }, 405);
      }
      if (route === "/api/providers/default" && request.method === "POST") {
        const body = (await request.json().catch(() => ({}))) as { provider?: string; model?: string };
        if (!body.provider) return json(request, { error: "provider is required" }, 400);
        try {
          manager.setDefault(body.provider, body.model);
          return json(request, { ok: true, provider: manager.defaultProvider, model: manager.defaultModel });
        } catch (e) { return json(request, { error: (e as Error).message }, 400); }
      }
      const providerTest = /^\/api\/providers\/([^/]+)\/test$/.exec(route);
      if (providerTest && request.method === "POST") {
        return json(request, await manager.testConnection(decodeURIComponent(providerTest[1]!)));
      }
      const providerKey = /^\/api\/providers\/([^/]+)\/key$/.exec(route);
      if (providerKey && request.method === "POST") {
        const body = (await request.json().catch(() => ({}))) as { apiKey?: string };
        try {
          await manager.setApiKey(decodeURIComponent(providerKey[1]!), body.apiKey || undefined);
          return json(request, { ok: true });
        } catch (e) { return json(request, { error: (e as Error).message }, 400); }
      }
      const providerDelete = /^\/api\/providers\/([^/]+)$/.exec(route);
      if (providerDelete && request.method === "DELETE") {
        return json(request, { ok: manager.removeProvider(decodeURIComponent(providerDelete[1]!)) });
      }
      if (request.method === "GET" && route === "/api/models") {
        try {
          return json(request, await manager.listModels(url.searchParams.get("provider") || undefined));
        } catch (error) {
          return json(request, { error: (error as Error).message }, 502);
        }
      }

      // Sessions
      if (request.method === "GET" && route === "/api/sessions/search") {
        return json(request, await store.search(url.searchParams.get("q") ?? ""));
      }
      if (request.method === "GET" && route === "/api/sessions") return json(request, await store.list());
      const sessionMatch = /^\/api\/sessions\/([^/]+)(?:\/(rename|archive|checkpoint|checkpoints|restore|branch|export))?$/.exec(route);
      if (sessionMatch) {
        const id = decodeURIComponent(sessionMatch[1]!);
        const action = sessionMatch[2];
        if (!action) {
          if (request.method === "GET") {
            const session = await store.load(id);
            return session ? json(request, session) : json(request, { error: "not found" }, 404);
          }
          if (request.method === "DELETE") {
            await store.remove(id);
            return json(request, { ok: true });
          }
          return json(request, { error: "method not allowed" }, 405);
        }
        if (action === "rename" && request.method === "POST") {
          const body = (await request.json().catch(() => ({}))) as { title?: string };
          return json(request, { ok: await store.rename(id, body.title ?? "") });
        }
        if (action === "archive" && request.method === "POST") {
          const body = (await request.json().catch(() => ({}))) as { archived?: boolean };
          return json(request, { ok: await store.archive(id, body.archived !== false) });
        }
        if (action === "checkpoint" && request.method === "POST") {
          const body = (await request.json().catch(() => ({}))) as { label?: string };
          const cp = await store.createCheckpoint(id, body.label ?? "api");
          return cp ? json(request, cp) : json(request, { error: "session not found" }, 404);
        }
        if (action === "checkpoints" && request.method === "GET") return json(request, await store.listCheckpoints(id));
        if (action === "restore" && request.method === "POST") {
          const body = (await request.json().catch(() => ({}))) as { checkpoint_id?: string };
          if (!body.checkpoint_id) return json(request, { error: "checkpoint_id is required" }, 400);
          return json(request, { ok: await store.restoreCheckpoint(id, body.checkpoint_id) });
        }
        if (action === "branch" && request.method === "POST") {
          const body = (await request.json().catch(() => ({}))) as { title?: string };
          const branched = await store.branchSession(id, body.title);
          return branched ? json(request, branched) : json(request, { error: "session not found" }, 404);
        }
        if (action === "export" && request.method === "GET") {
          const exported = await store.exportSession(id);
          return exported ? json(request, JSON.parse(exported)) : json(request, { error: "not found" }, 404);
        }
        return json(request, { error: "method not allowed" }, 405);
      }

      if (request.method === "POST" && route === "/api/turn") return handleTurn(request);
      if (request.method === "POST" && route === "/api/upload") {
        const form = await request.formData().catch(() => undefined);
        if (!form) return json(request, { error: 'expected multipart/form-data with a "file" field' }, 400);
        const extract = url.searchParams.get("extract") !== "0";
        const uploadsDir = join(config.cwd, "uploads");
        await mkdir(uploadsDir, { recursive: true });
        const results: { name: string; saved: string; size: number; extracted?: string[]; skipped?: string[] }[] = [];
        for (const value of form.getAll("file")) {
          if (typeof value === "string") continue;
          const safeName = value.name.replace(/[^A-Za-z0-9._ -]/g, "_").replace(/^\.+/, "").trim();
          if (!safeName) continue;
          const target = join(uploadsDir, safeName);
          await Bun.write(target, value);
          const entry: { name: string; saved: string; size: number; extracted?: string[]; skipped?: string[] } = {
            name: safeName,
            saved: `uploads/${safeName}`,
            size: value.size,
          };
          if (extract && safeName.toLowerCase().endsWith(".zip")) {
            try {
              const data = new Uint8Array(await readFile(target));
              if (isZipFile(data)) {
                const stem = safeName.slice(0, -4) || "archive";
                const dest = join(uploadsDir, stem);
                await mkdir(dest, { recursive: true });
                const result = await extractZip(data, dest);
                entry.extracted = result.files.map((f) => `uploads/${stem}/${f.name}`);
                if (result.skipped.length) entry.skipped = result.skipped;
              }
            } catch (error) {
              entry.skipped = [`zip extraction failed: ${(error as Error).message}`];
            }
          }
          results.push(entry);
          store.audit({ kind: "upload", tool: "upload", target: entry.saved, detail: `${value.size} bytes${entry.extracted?.length ? `, ${entry.extracted.length} extracted` : ""}` });
        }
        if (!results.length) return json(request, { error: "no file field found in the upload" }, 400);
        broadcast({ type: "upload", files: results });
        return json(request, { ok: true, files: results });
      }
      return json(request, { error: "not found" }, 404);
    },
  });

  const stop = (): void => {
    mcp.close();
    try { server.stop(true); } catch { /* already stopped */ }
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  console.log(`atlascode serve listening on http://${config.host}:${server.port} (dashboard at http://${config.host}:${server.port}/)`);
  return server;
}

// Re-exported for tests/callers that constructed a raw ZelClient previously.
export { ZelClient, buildBuiltinInstances };
