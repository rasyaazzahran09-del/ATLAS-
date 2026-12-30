// Permission engine + shell command policy.
//
// The agent loop consults this engine before every tool call. It classifies
// targets and shell commands, applies user-configured rules, and falls back to
// conservative defaults (reads allowed, writes/deletes/network ask-first,
// blocked commands denied outright, secret files denied by default).

import { isSensitivePath } from "../utils/security.ts";

export type PermissionAction = "allow" | "ask" | "deny";
export type RiskLevel = "low" | "medium" | "high" | "critical";
export type CommandLevel = "safe" | "restricted" | "dangerous" | "blocked";

export type PermissionCategory =
  | "read"
  | "edit"
  | "delete"
  | "bash"
  | "network"
  | "git"
  | "mcp"
  | "task"
  | "sensitive"
  | "install";

export interface PermissionRule {
  /** Match a tool name (exact) or "*" . */
  tool?: string;
  /** Match a permission category. */
  category?: PermissionCategory | string;
  /** Glob matched against the target path or command text. */
  targetPattern?: string;
  action: PermissionAction;
  description?: string;
}

export interface PermissionDecision {
  action: PermissionAction;
  category: PermissionCategory;
  risk: RiskLevel;
  reason: string;
  target?: string;
  commandLevel?: CommandLevel;
}

export interface EvaluateInput {
  toolName: string;
  /** Parsed JSON arguments when available. */
  args?: Record<string, unknown>;
  cwd: string;
  agent?: string;
  mode?: string;
  readOnly?: boolean;
}

const BLOCKED_PATTERNS: { re: RegExp; reason: string }[] = [
  { re: /\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive\b[^|;&]*--force)\s+(?:\/|\/\*|~|\$HOME|\.\s|["']?\/(["']?\s*(?:$|[|;&])))/, reason: "recursive force-delete of a root/home directory" },
  { re: /\brm\s+-[a-z]*rf[a-z]*\s+\/(?:\s|$)/, reason: "rm -rf /" },
  { re: /\bmkfs(\.\w+)?\b/, reason: "filesystem creation (mkfs)" },
  { re: /\bdd\b[^|;&]*\bof=\/dev\//, reason: "dd writing to a device" },
  { re: />\s*\/dev\/sd[a-z]/, reason: "redirection to a raw disk device" },
  { re: /\b(shutdown|reboot|halt|poweroff|init\s+[06])\b/, reason: "system power control" },
  { re: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}/, reason: "fork bomb" },
  { re: />\s*\/etc\/(passwd|shadow|sudoers)\b/, reason: "overwriting system credential files" },
  { re: /\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(bash|sh|zsh)\b/, reason: "piping a remote script into a shell" },
];

const DANGEROUS_PATTERNS: { re: RegExp; reason: string }[] = [
  { re: /\brm\s+-[a-z]*r/, reason: "recursive delete" },
  { re: /\bsudo\b/, reason: "elevated privileges (sudo)" },
  { re: /\bchmod\s+(-R|--recursive|\S+\s+777)\b/, reason: "permission change" },
  { re: /\bchown\b/, reason: "ownership change" },
  { re: /\bkill(all)?\s+(-9|--signal)?\s*-?\d/, reason: "killing processes" },
  { re: /\bgit\s+reset\s+--hard\b/, reason: "destructive git reset" },
  { re: /\bgit\s+push\b[^|;&]*(--force|-f\b)/, reason: "force push" },
  { re: /\bgit\s+clean\s+-[a-z]*f/, reason: "git clean -f deletes untracked files" },
  { re: />\s*\/etc\//, reason: "writing under /etc" },
  { re: /\beval\b/, reason: "eval" },
  { re: /\b(su|doas)\s+-\b/, reason: "switching user" },
  { re: /\bnpm\s+publish\b|\bgh\s+repo\s+delete\b/, reason: "publishing / destructive remote operation" },
];

const SAFE_PREFIXES = [
  "ls", "pwd", "echo", "cat", "head", "tail", "wc", "which", "type", "env",
  "git status", "git log", "git diff", "git show", "git branch --list", "git rev-parse",
  "rg", "grep", "find", "fd", "bun --version", "node --version", "bunx tsc --version",
  "tsc --version", "true", "false", "date", "whoami", "hostname", "uname",
];

const RESTRICTED_PATTERNS: { re: RegExp; reason: string; category?: PermissionCategory }[] = [
  { re: /\b(bun|npm|pnpm|yarn)\s+(install|add)\b/, reason: "installing dependencies", category: "install" },
  { re: /\bpip3?\s+install\b/, reason: "installing dependencies", category: "install" },
  { re: /\bapt(-get)?\s+(install|update)\b/, reason: "system package installation", category: "install" },
  { re: /\b(curl|wget)\b/, reason: "network access from shell", category: "network" },
  { re: /\bgit\s+(commit|push|pull|checkout|switch|merge|rebase|stash|tag)\b/, reason: "git state change", category: "git" },
  { re: /\b(bun|npm|pnpm|yarn|node|python3?|go|cargo|make)\b[^|;&]*\b(test|build|run|dev|check)\b/, reason: "executing project code (build/test/run)" },
  { re: /\b(bun\s+test|npm\s+test|pytest|go\s+test|cargo\s+test)\b/, reason: "running the test suite" },
  { re: /\b(mv|mkdir|touch|cp|install|tee)\b/, reason: "filesystem mutation from shell" },
  { re: /\bchmod\b|\bchown\b/, reason: "permission change" },
  { re: /\bgpg\b|\bssh\b|\bscp\b|\brsync\b/, reason: "crypto/remote operation", category: "network" },
];

export interface CommandClassification {
  level: CommandLevel;
  reason: string;
  category: PermissionCategory;
}

export function classifyCommand(command: string): CommandClassification {
  const cmd = command.trim();
  for (const p of BLOCKED_PATTERNS) {
    if (p.re.test(cmd)) return { level: "blocked", reason: p.reason, category: "bash" };
  }
  for (const p of DANGEROUS_PATTERNS) {
    if (p.re.test(cmd)) return { level: "dangerous", reason: p.reason, category: "bash" };
  }
  // Sensitive targets referenced inside the command string.
  if (/(^|[\s"'])\.?\.env(\s|$|["'])/.test(cmd) || /\/\.ssh\//.test(cmd) || /\bid_(rsa|ed25519)\b/.test(cmd)) {
    return { level: "dangerous", reason: "command touches a sensitive/credential path", category: "sensitive" };
  }
  if (isSafeCommand(cmd)) return { level: "safe", reason: "read-only inspection command", category: "read" };
  for (const p of RESTRICTED_PATTERNS) {
    if (p.re.test(cmd)) return { level: "restricted", reason: p.reason, category: p.category ?? "bash" };
  }
  return { level: "restricted", reason: "unclassified shell command", category: "bash" };
}

function isSafeCommand(cmd: string): boolean {
  // Compound commands are only safe when every segment is a safe prefix and
  // there is no redirection/command substitution.
  if (/[<>`]|\$\(|&&|\|\||;/.test(cmd)) {
    const segments = cmd.split(/&&|\|\||;/).map((s) => s.trim()).filter(Boolean);
    if (segments.length === 0) return false;
    if (/>/.test(cmd) || /`|\$\(/.test(cmd)) return false;
    return segments.every((s) => isSafeCommand(s));
  }
  return SAFE_PREFIXES.some((prefix) => cmd === prefix || cmd.startsWith(`${prefix} `) || cmd.startsWith(`${prefix}\t`));
}

export function categoryForTool(toolName: string, args?: Record<string, unknown>): PermissionCategory {
  if (toolName === "bash" || toolName === "terminal") {
    const command = typeof args?.command === "string" ? args.command : "";
    return classifyCommand(command).category;
  }
  if (toolName === "delete_file") return "delete";
  if (toolName === "write_file" || toolName === "edit_file" || toolName === "multiedit" || toolName === "apply_patch" || toolName === "create_directory") return "edit";
  if (toolName === "webfetch" || toolName === "web_fetch") return "network";
  if (toolName === "task") return "task";
  if (toolName.startsWith("git_")) return toolName === "git_status" || toolName === "git_diff" || toolName === "git_log" ? "read" : "git";
  if (toolName.includes("__")) return "mcp";
  if (toolName === "run_tests" || toolName === "diagnostics") return "bash";
  return "read";
}

export function targetForTool(toolName: string, args?: Record<string, unknown>): string | undefined {
  if (!args) return undefined;
  if (typeof args.path === "string") return args.path;
  if (typeof args.pattern === "string" && toolName === "glob") return args.pattern;
  if (toolName === "bash" && typeof args.command === "string") return args.command;
  if (toolName === "webfetch" && typeof args.url === "string") return args.url;
  if (toolName === "task" && typeof args.description === "string") return args.description;
  return undefined;
}

export function riskFor(category: PermissionCategory, level?: CommandLevel, sensitive?: boolean): RiskLevel {
  if (sensitive) return "critical";
  if (level === "blocked" || level === "dangerous") return "critical";
  if (category === "delete") return "high";
  if (level === "restricted") return "medium";
  if (category === "bash" || category === "install" || category === "network" || category === "mcp" || category === "git") return "medium";
  if (category === "edit") return "medium";
  if (category === "task") return "low";
  return "low";
}

export interface PermissionEngineOptions {
  /** Category -> action (legacy atlascode.json `permission` map + new categories). */
  config?: Record<string, PermissionAction>;
  rules?: PermissionRule[];
}

export class PermissionEngine {
  private readonly config: Record<string, PermissionAction>;
  private readonly rules: PermissionRule[];

  constructor(options: PermissionEngineOptions = {}) {
    this.config = options.config ?? {};
    this.rules = options.rules ?? [];
  }

  evaluate(input: EvaluateInput): PermissionDecision {
    const { toolName, args, readOnly } = input;
    const category = categoryForTool(toolName, args);
    const target = targetForTool(toolName, args);
    const cmdLevel = toolName === "bash" || toolName === "terminal"
      ? classifyCommand(typeof args?.command === "string" ? args.command : "")
      : undefined;

    const sensitive = Boolean(target && isSensitivePath(target)) ||
      Boolean(cmdLevel && cmdLevel.category === "sensitive");

    const decision = (action: PermissionAction, reason: string, cat: PermissionCategory = category): PermissionDecision => ({
      action,
      category: cat,
      risk: riskFor(cat, cmdLevel?.level, sensitive),
      reason,
      target,
      commandLevel: cmdLevel?.level,
    });

    // 0. Plan mode is read-only (also enforced by the loop for legacy callers).
    if (input.mode === "plan" && !readOnly && toolName !== "task") {
      return decision("deny", "plan mode is read-only: describe the change instead of making it");
    }

    // 1. Explicit user rules (first match wins). They may override the
    //    sensitive-path default only when written deliberately.
    for (const rule of this.rules) {
      if (rule.tool && rule.tool !== "*" && rule.tool !== toolName) continue;
      if (rule.category && rule.category !== category && rule.category !== "sensitive") continue;
      if (rule.targetPattern && target) {
        if (!new Bun.Glob(rule.targetPattern).match(target) && !new Bun.Glob(rule.targetPattern).match(`/${target}`)) continue;
      }
      return decision(rule.action, rule.description ? `rule: ${rule.description}` : `matched configured rule for ${toolName}`);
    }

    // 2. Sensitive paths are denied by default; {"sensitive":"allow"} opts in.
    if (sensitive) {
      const configured = this.config["sensitive"] ?? this.config["read"];
      if (configured === "allow") return decision("allow", "sensitive path allowed by explicit configuration", "sensitive");
      return decision("deny", "sensitive/credential path is denied by default", "sensitive");
    }

    // 3. Blocked shell commands are denied regardless of approvals.
    if (cmdLevel?.level === "blocked") {
      return decision("deny", `blocked command: ${cmdLevel.reason}`);
    }

    // 4. Configured category action (supports legacy keys edit/read/bash/...).
    const configured =
      this.config[category] ??
      (category === "edit" ? this.config["write"] : undefined) ??
      this.config[toolName];
    // Read-only inspection commands stay frictionless even when the broad
    // bash category is "ask" (an explicit deny still wins).
    if (cmdLevel?.level === "safe" && configured !== "deny") {
      return decision("allow", "safe read-only command");
    }
    if (configured === "allow" || configured === "deny" || configured === "ask") {
      return decision(configured, `configured ${category} permission is "${configured}"`);
    }

    // 5. Defaults.
    if (cmdLevel) {
      if (cmdLevel.level === "safe") return decision("allow", "safe read-only command");
      return decision("ask", `${cmdLevel.reason} — ${cmdLevel.level} command requires approval`);
    }
    if (category === "read") return decision("allow", "read access is allowed by default");
    if (category === "delete") return decision("ask", "deleting files requires approval");
    if (category === "network") return decision("ask", "network access requires approval");
    if (category === "mcp") return decision("ask", "MCP tools are treated as untrusted until approved");
    if (category === "task") return decision("ask", "spawning a sub-agent requires approval");
    return decision("ask", `${category} operations require approval`);
  }
}
