import type { StreamCallbacks, StreamResult } from "../api/client.ts";
import { ApiError, type ChatMessage, type ChatRequest, type ToolCall, type Usage } from "../api/types.ts";
import type { PermissionAction } from "../settings.ts";
import {
  PermissionEngine,
  categoryForTool,
  targetForTool,
  type PermissionDecision,
} from "../permissions/engine.ts";
import { approvalScopeKey, decisionAllows, type ApprovalDecision, type ApprovalGateway } from "../approval/gateway.ts";
import type { AuditEntry } from "../approval/gateway.ts";
import { approxTokens, compactMessages } from "./compact.ts";
import {
  describeCall,
  executeTool,
  findTool,
  isReadOnlyTool,
  permissionCategory,
  toolDefinitions,
  type ToolResult,
} from "./tools.ts";

export interface ChatClient {
  streamChat(
    request: ChatRequest,
    callbacks?: StreamCallbacks,
    signal?: AbortSignal,
  ): Promise<StreamResult>;
}

export type AgentKind = string;

export type AgentEvent =
  | { type: "provider_fallback"; info: import("../api/client.ts").ProviderFallbackInfo }
  | { type: "approval_requested"; request: import("../approval/gateway.ts").ApprovalRequestInfo }
  | { type: "reasoning_delta"; text: string }
  | { type: "assistant_delta"; text: string }
  | { type: "assistant_done"; text: string; toolCalls: ToolCall[] }
  | { type: "tool_start"; call: ToolCall; description: string }
  | { type: "tool_approval"; call: ToolCall; approved: boolean }
  | { type: "tool_end"; call: ToolCall; ok: boolean; output: string }
  | { type: "usage"; usage: Usage }
  | { type: "retry"; attempt: number; maxAttempts: number; message: string; delayMs: number }
  | { type: "compacted"; before: number; after: number }
  | { type: "turn_done" }
  | { type: "aborted" }
  | { type: "error"; message: string };

export interface ApprovalRequest {
  call: ToolCall;
  description: string;
  /** Rich metadata populated by the permission engine (optional for legacy approvers). */
  category?: string;
  risk?: string;
  reason?: string;
  agent?: string;
  target?: string;
  command?: string;
  requestedAt?: number;
}

export type Approver = (request: ApprovalRequest) => Promise<boolean | ApprovalDecision>;

export interface TurnOptions {
  client: ChatClient;
  model: string;
  cwd: string;
  approver: Approver;
  onEvent: (event: AgentEvent) => void;
  signal?: AbortSignal;
  maxSteps?: number;

  agent?: AgentKind;

  depth?: number;

  tools?: Record<string, boolean>;

  permission?: Record<string, PermissionAction>;

  autoCompact?: { enabled: boolean; threshold: number };

  smallModel?: string;
  subagentNames?: string[];
  resolveSubagent?: (name: string) => Omit<SubAgentRequest, "name" | "task"> | undefined;
  /** Permission engine; when set it supersedes the legacy `permission` map. */
  permissionEngine?: PermissionEngine;
  /** Interactive gateway used for "ask" decisions (dashboard/API/CLI). */
  approvalGateway?: ApprovalGateway;
  /** Maximum sub-agent nesting depth (default 3, hard-capped at 8). */
  maxSubagentDepth?: number;
  /** Maximum concurrently running sub-agents (parallel spawner). */
  maxConcurrentSubagents?: number;
  /** Skills visible to the use_skill tool during this turn. */
  skills?: { name: string; description: string; body: string; references: string[]; scripts: string[]; dir: string }[];
  /** Audit sink for tool/approval events. */
  audit?: (entry: AuditEntry) => void;
  sessionId?: string;
}

/** Default nesting limit. Configurable per turn; never allows unbounded recursion. */
export const MAX_SUBAGENT_DEPTH = 3;
export const HARD_MAX_SUBAGENT_DEPTH = 8;

export function effectiveMaxDepth(options?: { maxSubagentDepth?: number }): number {
  const requested = options?.maxSubagentDepth ?? MAX_SUBAGENT_DEPTH;
  return Math.max(0, Math.min(HARD_MAX_SUBAGENT_DEPTH, Math.floor(requested)));
}

export const READ_ONLY_AGENTS = new Set(["plan", "explore", "explorer", "research", "researcher", "reviewer", "planner"]);
/** Tester may run code but must not modify the workspace. */
export const NO_EDIT_AGENTS = new Set(["tester"]);

export function isReadOnlyAgent(name: string | undefined): boolean {
  return Boolean(name && READ_ONLY_AGENTS.has(name));
}

export function systemPrompt(cwd: string, agent: AgentKind = "build", extraContext = ""): string {
  const plan =
    agent === "plan"
      ? `

You are in PLAN mode: do not create, edit, or delete files and do not run commands that change state. Investigate with read-only tools, then propose a concrete plan. The user switches back to build mode to carry it out.`
      : "";
  return `You are atlascode, a terminal coding agent working in the user's repository.

Workspace: ${cwd}

Guidelines:
- Inspect the relevant files before changing anything; prefer read_file and list_files over guessing.
- Make focused edits and keep unrelated code untouched.
- Run builds and tests with bash to verify your work when the project has them.
- Tool calls may be denied by the user; if so, explain and propose an alternative.
- Keep answers short and concrete. Mention anything you could not verify. Use project_analysis and relevant-file inspection before broad reads; prefer focused edits (edit_file/multiedit/apply_patch) over rewriting whole files; verify with diagnostics/run_tests.${plan}${extraContext ? `\n\nProject context:\n${extraContext}` : ""}`;
}

const SUBAGENT_ROLES: Record<string, string> = {
  plan: "You are a planner sub-agent: read-only. Investigate and report a concrete implementation plan; never modify the workspace.",
  planner: "You are a planner sub-agent: read-only. Produce a concrete, sequenced implementation plan with risks; never modify the workspace.",
  explore: "You are an explore sub-agent: read-only. Investigate the repository and report findings with file:line evidence; never modify the workspace.",
  explorer: "You are an explorer sub-agent: read-only. Map the relevant code paths and report findings with file:line evidence; never modify the workspace.",
  research: "You are a research sub-agent: read-only (webfetch allowed). Gather facts and report them with sources; never modify the workspace.",
  researcher: "You are a research sub-agent: read-only (webfetch allowed). Gather facts and report them with sources; never modify the workspace.",
  coder: "You are a coder sub-agent: implement exactly the job you were given with focused edits, then verify (diagnostics/tests) and report what changed.",
  debugger: "You are a debugger sub-agent: reproduce the failure, find the root cause, fix it minimally, and verify with tests.",
  tester: "You are a tester sub-agent: run diagnostics and the test suite, investigate failures, and report results. Do not edit files.",
  reviewer: "You are a reviewer sub-agent: read-only. Review the change/diff for correctness, security, and regressions; report findings by severity.",
  documentation: "You are a documentation sub-agent: write clear, accurate docs for the job you were given; keep edits scoped to documentation.",
  docs: "You are a documentation sub-agent: write clear, accurate docs for the job you were given; keep edits scoped to documentation.",
  general: "You are a general sub-agent: you may edit files and run commands, but stay strictly inside the job you were given.",
};

function subAgentPrompt(kind: AgentKind, cwd: string): string {
  const role = SUBAGENT_ROLES[kind] ?? "You are a sub-agent: complete the job you were given and report concisely to the parent agent.";
  return `${role}

You are a sub-agent of atlascode, working in: ${cwd}

Do the job completely, then reply with a concise final report for the parent agent. You cannot ask the user questions.`;
}

interface TaskArgs {
  description?: string;
  prompt?: string;
  subagent_type?: string;
}

export interface SubAgentRequest {
  name: string;
  /** Agent kind used for permissions/prompts (defaults to name). */
  agentKind?: string;
  task: string;
  systemPrompt: string;
  model?: string;
  tools?: Record<string, boolean>;
  permission?: Record<string, PermissionAction>;
}

export async function runSubAgent(
  request: SubAgentRequest,
  options: TurnOptions,
): Promise<ToolResult> {
  const depth = options.depth ?? 0;
  const limit = effectiveMaxDepth(options);
  if (depth >= limit) {
    return { ok: false, output: `sub-agents cannot spawn further sub-agents at depth ${depth} (max ${limit}); do the work yourself` };
  }
  const started = Date.now();
  const subHistory: ChatMessage[] = [{ role: "system", content: request.systemPrompt }];
  let final = "";
  let failed = false;

  await runTurn(subHistory, request.task, {
    ...options,
    model: request.model ?? options.model,
    agent: request.agentKind ?? request.name,
    tools: request.tools ?? options.tools,
    permission: { ...options.permission, ...request.permission },
    depth: depth + 1,
    onEvent: (event) => {
      switch (event.type) {
        case "assistant_done":
          if (event.text.trim()) final = event.text;
          break;
        case "tool_start":
          options.onEvent({ ...event, description: `[${request.name}] ${event.description}` });
          break;
        case "tool_end":
          options.onEvent(event);
          break;
        case "error":
          failed = true;
          options.onEvent(event);
          break;
        case "provider_fallback":
        case "approval_requested":
          options.onEvent(event);
          break;
        default:
          break;
      }
    },
  });
  options.audit?.({ at: Date.now(), kind: "agent_execution", agent: request.name, detail: request.task.slice(0, 200), outcome: failed ? "error" : "ok" });
  return { ok: !failed, output: final || "(sub-agent finished without a message)" };
}

/**
 * Run several sub-agents with a concurrency cap (resource limits: memory/API
 * quota). Results preserve request order regardless of completion order.
 */
export async function runSubAgentsParallel(
  requests: SubAgentRequest[],
  options: TurnOptions,
): Promise<ToolResult[]> {
  const limit = Math.max(1, Math.min(8, options.maxConcurrentSubagents ?? 3));
  const results: ToolResult[] = new Array(requests.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, requests.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= requests.length) return;
      results[index] = await runSubAgent(requests[index]!, options);
    }
  });
  await Promise.all(workers);
  return results;
}

async function runTask(rawArgs: string, options: TurnOptions): Promise<ToolResult> {
  let args: TaskArgs;
  try {
    args = JSON.parse(rawArgs.trim() || "{}") as TaskArgs;
  } catch {
    return { ok: false, output: "invalid task arguments: expected a JSON object" };
  }
  if (typeof args.prompt !== "string" || !args.prompt.trim()) {
    return { ok: false, output: "the task tool needs a prompt" };
  }
  const kind: AgentKind = args.subagent_type ?? (options.agent === "plan" ? "plan" : "general");
  const name = args.description?.trim() || args.subagent_type || "sub-agent";
  const custom = args.subagent_type ? options.resolveSubagent?.(args.subagent_type) : undefined;
  return runSubAgent(
    {
      name,
      agentKind: kind,
      task: args.prompt,
      systemPrompt: custom?.systemPrompt ?? subAgentPrompt(kind, options.cwd),
      model: custom?.model,
      tools: custom?.tools,
      permission: custom?.permission,
    },
    options,
  );
}

export async function runTurn(
  history: ChatMessage[],
  input: string,
  options: TurnOptions,
): Promise<void> {
  const { client, model, cwd, approver, onEvent, signal } = options;
  const maxSteps = options.maxSteps ?? 24;
  const mode = options.agent ?? "build";

  if (options.autoCompact?.enabled && approxTokens(history) >= options.autoCompact.threshold) {
    try {
      const compacted = await compactMessages(client, options.smallModel ?? model, history, signal);
      if (compacted) {
        onEvent({ type: "compacted", before: compacted.before, after: compacted.after });
      }
    } catch {
    }
  }
  history.push({ role: "user", content: input });

  let offerTools = true;

  for (let step = 0; step < maxSteps; step++) {
    if (signal?.aborted) {
      onEvent({ type: "aborted" });
      return;
    }
    let result: StreamResult;
    try {
      result = await client.streamChat(
        {
          model,
          messages: history,
          tools: offerTools
            ? toolDefinitions(isReadOnlyAgent(mode) ? "plan" : mode, options.tools, options.subagentNames)
            : undefined,
          tool_choice: offerTools ? "auto" : undefined,
        },
        {
          onContent: (text) => onEvent({ type: "assistant_delta", text }),
          onReasoning: (text) => onEvent({ type: "reasoning_delta", text }),
          onRetry: (attempt, maxAttempts, message, delayMs) =>
            onEvent({ type: "retry", attempt, maxAttempts, message, delayMs }),
          onProviderFallback: (info) => onEvent({ type: "provider_fallback", info }),
        },
        signal,
      );
    } catch (error) {
      if (signal?.aborted || (error as Error).name === "AbortError") {
        onEvent({ type: "aborted" });
        return;
      }
      if (offerTools && error instanceof ApiError && error.status === 400 && /tool/i.test(error.message)) {
        offerTools = false;
        step--;
        continue;
      }
      onEvent({ type: "error", message: (error as Error).message });
      return;
    }

    if (result.usage) onEvent({ type: "usage", usage: result.usage });

    history.push({
      role: "assistant",
      content: result.content.length > 0 ? result.content : null,
      tool_calls: result.toolCalls.length > 0 ? result.toolCalls : undefined,
    });
    onEvent({ type: "assistant_done", text: result.content, toolCalls: result.toolCalls });

    if (result.toolCalls.length === 0) {
      onEvent({ type: "turn_done" });
      return;
    }

    for (const call of result.toolCalls) {
      const name = call.function.name;
      const description = describeCall(name, call.function.arguments);
      onEvent({ type: "tool_start", call, description });

      const tool = findTool(name);
      if (options.tools?.[name] === false) {
        const output = `the "${name}" tool is disabled for this agent`;
        history.push({ role: "tool", tool_call_id: call.id, content: output });
        onEvent({ type: "tool_end", call, ok: false, output });
        continue;
      }

      // --- Permission evaluation (engine when configured, legacy map otherwise) ---
      let parsedArgs: Record<string, unknown> | undefined;
      try {
        const parsed = call.function.arguments.trim() ? JSON.parse(call.function.arguments) : {};
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) parsedArgs = parsed as Record<string, unknown>;
      } catch { /* executeTool will report invalid arguments */ }

      const readOnlyAgent = isReadOnlyAgent(mode);
      const category = parsedArgs ? categoryForTool(name, parsedArgs) : permissionCategory(name);
      const target = parsedArgs ? targetForTool(name, parsedArgs) : undefined;
      let decision: PermissionDecision;
      if (readOnlyAgent && !tool?.readOnly && name !== "task") {
        decision = { action: "deny", category: category as never, risk: "medium", reason: `${mode} is a read-only agent` };
      } else if (NO_EDIT_AGENTS.has(mode) && (category === "edit" || category === "delete")) {
        decision = { action: "deny", category: category as never, risk: "high", reason: `${mode} agents may run checks but must not modify files` };
      } else if (options.permissionEngine) {
        decision = options.permissionEngine.evaluate({
          toolName: name,
          args: parsedArgs,
          cwd,
          agent: mode,
          mode: readOnlyAgent ? "plan" : "build",
          readOnly: tool?.readOnly ?? false,
        });
      } else {
        const legacyAction: PermissionAction = (options.permission?.[category] ?? options.permission?.[permissionCategory(name)] ?? (tool?.readOnly ? "allow" : "ask")) as PermissionAction;
        decision = { action: legacyAction, category: category as never, risk: readOnlyAgent ? "low" : "medium", reason: `configured ${category} permission` };
      }

      if (decision.action === "deny") {
        const output = decision.reason.includes("read-only")
          ? "plan mode is read-only: describe the change you would make instead of making it"
          : options.permissionEngine
            ? `denied by permission policy: ${decision.reason}`
            : `the "${permissionCategory(name)}" permission is denied by configuration`;
        history.push({ role: "tool", tool_call_id: call.id, content: output });
        onEvent({ type: "tool_end", call, ok: false, output });
        options.audit?.({ at: Date.now(), kind: "tool_denied", tool: name, category: String(decision.category), risk: decision.risk, agent: mode, target, outcome: "deny", detail: decision.reason });
        continue;
      }

      let approved = true;
      let denyFeedback: string | undefined;
      if (decision.action === "ask") {
        const richRequest: ApprovalRequest = {
          call,
          description,
          category: String(decision.category),
          risk: decision.risk,
          reason: decision.reason,
          agent: mode,
          target,
          command: name === "bash" && parsedArgs && typeof parsedArgs.command === "string" ? parsedArgs.command : undefined,
          requestedAt: Date.now(),
        };
        if (options.approvalGateway) {
          const gatewayDecision = await options.approvalGateway.request({
            tool: name,
            description,
            category: decision.category,
            risk: decision.risk,
            reason: decision.reason,
            target,
            command: richRequest.command,
            agent: mode,
            cwd,
          });
          approved = decisionAllows(gatewayDecision);
          denyFeedback = gatewayDecision.feedback;
          if (gatewayDecision.outcome === "cancel") {
            const output = `task cancelled by user${denyFeedback ? `: ${denyFeedback}` : ""}`;
            history.push({ role: "tool", tool_call_id: call.id, content: output });
            onEvent({ type: "tool_end", call, ok: false, output });
            onEvent({ type: "aborted" });
            return;
          }
        } else {
          const answer = await approver(richRequest);
          approved = typeof answer === "boolean" ? answer : decisionAllows(answer);
          denyFeedback = typeof answer === "boolean" ? undefined : answer.feedback;
        }
        onEvent({ type: "tool_approval", call, approved });
      }
      if (!approved) {
        const output = denyFeedback
          ? `The user denied this tool call with feedback: ${denyFeedback}. Ask how to proceed instead.`
          : "The user denied this tool call. Ask how to proceed instead.";
        history.push({ role: "tool", tool_call_id: call.id, content: output });
        onEvent({ type: "tool_end", call, ok: false, output: "denied by user" });
        options.audit?.({ at: Date.now(), kind: "tool_denied", tool: name, category: String(decision.category), risk: decision.risk, agent: mode, target, outcome: "reject", detail: denyFeedback });
        continue;
      }

      const toolResult =
        name === "task"
          ? await runTask(call.function.arguments, options)
          : await executeTool(name, call.function.arguments, { cwd, signal, skills: options.skills, sessionId: options.sessionId });
      history.push({ role: "tool", tool_call_id: call.id, content: toolResult.output });
      onEvent({ type: "tool_end", call, ok: toolResult.ok, output: toolResult.output });
      options.audit?.({ at: Date.now(), kind: "tool_executed", tool: name, category: String(decision.category), risk: decision.risk, agent: mode, target, outcome: toolResult.ok ? "ok" : "error", detail: toolResult.output.slice(0, 200) });
    }
  }

  onEvent({
    type: "error",
    message: `stopped after ${maxSteps} steps without a final answer`,
  });
}
