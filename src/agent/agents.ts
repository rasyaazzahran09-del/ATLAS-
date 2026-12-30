import type { AgentConfig, PermissionConfig } from "../settings.ts";
import { systemPrompt } from "./loop.ts";

export interface AgentSpec {
  name: string;
  description: string;
  mode: "primary" | "subagent" | "all";
  prompt?: string;
  model?: string;
  tools?: Record<string, boolean>;
  permission?: PermissionConfig;
}

/** Read-only tool set shared by inspection-oriented agents. */
const READ_TOOLS: Record<string, boolean> = {
  read_file: true, list_files: true, glob: true, grep: true, project_analysis: true,
  git_status: true, git_diff: true, git_log: true, use_skill: true,
};

const TESTER_TOOLS: Record<string, boolean> = {
  ...READ_TOOLS, bash: true, run_tests: true, diagnostics: true, task: false,
};

const ROLE_PROMPTS: Record<string, string> = {
  planner: "You are atlascode's planner. Explore read-only, then produce a concrete implementation plan: goals, files, steps, risks, verification. Do not modify anything.",
  coder: "You are atlascode's coder. Implement the assigned change with focused edits (edit_file/multiedit/apply_patch), then verify with diagnostics/run_tests and report.",
  researcher: "You are atlascode's researcher. Gather facts from the repo and (when allowed) the web; report evidence with sources. Read-only.",
  explorer: "You are atlascode's explorer. Map the relevant code paths and report findings with file:line evidence. Read-only.",
  debugger: "You are atlascode's debugger. Reproduce, localize the root cause, fix minimally, and verify with tests.",
  tester: "You are atlascode's tester. Run diagnostics and tests, investigate failures, and report pass/fail evidence. Do not edit files.",
  reviewer: "You are atlascode's reviewer. Inspect diffs/code for correctness, security and regressions; report findings by severity. Read-only.",
  documentation: "You are atlascode's documentation agent. Write accurate, concise documentation scoped to the assignment.",
};

const DEFAULT_AGENTS: AgentSpec[] = [
  { name: "build", description: "full toolset: edit, run, test", mode: "primary" },
  { name: "plan", description: "read-only: inspect and propose a plan", mode: "primary" },
  { name: "general", description: "sub-agent with all tools", mode: "subagent" },
  { name: "explore", description: "read-only sub-agent", mode: "subagent", tools: { ...READ_TOOLS }, prompt: ROLE_PROMPTS.explorer },
  { name: "planner", description: "read-only planning sub-agent", mode: "subagent", tools: { ...READ_TOOLS, task: true }, prompt: ROLE_PROMPTS.planner },
  { name: "coder", description: "implementation sub-agent (focused edits + verify)", mode: "subagent", prompt: ROLE_PROMPTS.coder },
  { name: "researcher", description: "read-only research sub-agent (repo + web)", mode: "subagent", tools: { ...READ_TOOLS, webfetch: true }, prompt: ROLE_PROMPTS.researcher },
  { name: "explorer", description: "read-only codebase exploration sub-agent", mode: "subagent", tools: { ...READ_TOOLS }, prompt: ROLE_PROMPTS.explorer },
  { name: "debugger", description: "reproduce-fix-verify sub-agent", mode: "subagent", prompt: ROLE_PROMPTS.debugger, permission: { delete: "deny" } },
  { name: "tester", description: "runs diagnostics/tests, never edits", mode: "subagent", tools: { ...TESTER_TOOLS }, prompt: ROLE_PROMPTS.tester },
  { name: "reviewer", description: "read-only diff/code reviewer", mode: "subagent", tools: { ...READ_TOOLS, task: false }, prompt: ROLE_PROMPTS.reviewer },
  { name: "documentation", description: "documentation sub-agent", mode: "subagent", prompt: ROLE_PROMPTS.documentation },
];

export function agentCatalog(configured: Record<string, AgentConfig> = {}): AgentSpec[] {
  const catalog = new Map<string, AgentSpec>(DEFAULT_AGENTS.map((agent) => [agent.name, { ...agent, tools: agent.tools ? { ...agent.tools } : undefined }]));
  for (const [name, config] of Object.entries(configured)) {
    const base = catalog.get(name);
    catalog.set(name, {
      name,
      description: config.description ?? base?.description ?? `custom agent ${name}`,
      mode: config.mode ?? base?.mode ?? "all",
      prompt: config.prompt ?? base?.prompt,
      model: config.model ?? base?.model,
      tools: config.tools ?? base?.tools,
      permission: config.permission ?? base?.permission,
    });
  }
  return [...catalog.values()];
}

export function primaryAgents(catalog: AgentSpec[]): AgentSpec[] {
  return catalog.filter((agent) => agent.mode !== "subagent");
}

export function agentSpec(catalog: AgentSpec[], name: string): AgentSpec | undefined {
  return catalog.find((agent) => agent.name === name);
}

export function agentSystemPrompt(spec: AgentSpec | undefined, cwd: string): string {
  if (spec?.prompt) return `${spec.prompt}\n\nWorkspace: ${cwd}`;
  return systemPrompt(cwd, spec?.name === "plan" ? "plan" : "build");
}
