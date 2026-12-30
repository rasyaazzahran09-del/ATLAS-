// Interactive approval gateway.
//
// Replaces the old boolean approver with a decision workflow: every request
// carries tool, target, command, risk, requesting agent and timestamp, and the
// user can approve once, approve for the session, always allow via a persisted
// rule, reject, reject with feedback, or cancel the task. The gateway backs
// the CLI approver, the HTTP API, the dashboard, and the audit log — all
// surfaces resolve the same pending promises, so buttons really do gate
// tool execution.

import { randomUUID } from "node:crypto";
import type { PermissionCategory, RiskLevel } from "../permissions/engine.ts";

export type ApprovalOutcome =
  | "approve_once"
  | "approve_session"
  | "always_allow"
  | "reject"
  | "reject_with_feedback"
  | "cancel";

export interface ApprovalDecision {
  outcome: ApprovalOutcome;
  feedback?: string;
}

export interface ApprovalRequestInfo {
  id: string;
  tool: string;
  description: string;
  category: PermissionCategory | string;
  risk: RiskLevel;
  reason: string;
  target?: string;
  command?: string;
  agent?: string;
  cwd?: string;
  requestedAt: number;
  status: "pending" | "approved" | "rejected" | "cancelled" | "timed_out";
  decision?: ApprovalDecision;
  decidedAt?: number;
}

export type ApprovalListener = (event: ApprovalGatewayEvent) => void;

export type ApprovalGatewayEvent =
  | { type: "approval_requested"; request: ApprovalRequestInfo }
  | { type: "approval_decided"; request: ApprovalRequestInfo }
  | { type: "audit"; entry: AuditEntry };

export interface AuditEntry {
  at: number;
  kind: string;
  tool?: string;
  category?: string;
  risk?: string;
  agent?: string;
  target?: string;
  outcome?: string;
  detail?: string;
}

export interface ApprovalGatewayOptions {
  /** Milliseconds before a pending request auto-rejects. 0 = wait forever. */
  timeoutMs?: number;
  /** Called when the user picks "always allow" so the rule can be persisted. */
  onAlwaysAllow?: (request: ApprovalRequestInfo) => Promise<void> | void;
  /** Audit sink (database, file, server log...). */
  onAudit?: (entry: AuditEntry) => void;
}

interface Pending {
  info: ApprovalRequestInfo;
  resolve: (decision: ApprovalDecision) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export function approvalScopeKey(info: Pick<ApprovalRequestInfo, "category" | "target" | "tool">): string {
  const target = info.target ?? "";
  // Scope session approvals narrowly for files, by verb for shell commands.
  const narrowed = info.category === "bash"
    ? target.trim().split(/\s+/).slice(0, 2).join(" ")
    : target;
  return `${info.category}:${narrowed || info.tool}`;
}

export class ApprovalGateway {
  private readonly pending = new Map<string, Pending>();
  private readonly sessionApprovals = new Set<string>();
  private readonly listeners = new Set<ApprovalListener>();
  private readonly timeoutMs: number;
  private readonly onAlwaysAllow?: ApprovalGatewayOptions["onAlwaysAllow"];
  private readonly onAudit?: ApprovalGatewayOptions["onAudit"];

  constructor(options: ApprovalGatewayOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 0;
    this.onAlwaysAllow = options.onAlwaysAllow;
    this.onAudit = options.onAudit;
  }

  subscribe(listener: ApprovalListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: ApprovalGatewayEvent): void {
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* listeners must not break the agent */ }
    }
  }

  audit(entry: AuditEntry): void {
    try { this.onAudit?.(entry); } catch { /* audit sink failure must not crash the loop */ }
    this.emit({ type: "audit", entry });
  }

  pendingRequests(): ApprovalRequestInfo[] {
    return [...this.pending.values()].map((p) => p.info);
  }

  sessionApprovalCount(): number {
    return this.sessionApprovals.size;
  }

  clearSessionApprovals(): void {
    this.sessionApprovals.clear();
  }

  /**
   * Core blocking call used by the agent loop. Resolves immediately when a
   * matching session approval exists; otherwise waits for a UI decision.
   */
  async request(input: Omit<ApprovalRequestInfo, "id" | "requestedAt" | "status">): Promise<ApprovalDecision> {
    const scope = approvalScopeKey(input);
    this.audit({
      at: Date.now(), kind: "approval_requested", tool: input.tool,
      category: String(input.category), risk: input.risk, agent: input.agent,
      target: input.target, detail: input.reason,
    });
    if (this.sessionApprovals.has(scope)) {
      this.audit({ at: Date.now(), kind: "approval_auto_session", tool: input.tool, category: String(input.category), target: input.target, outcome: "approve_session" });
      return { outcome: "approve_session" };
    }
    const info: ApprovalRequestInfo = {
      ...input,
      id: randomUUID(),
      requestedAt: Date.now(),
      status: "pending",
    };
    return new Promise<ApprovalDecision>((resolve) => {
      const pending: Pending = { info, resolve };
      if (this.timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          this.settle(info.id, { outcome: "reject", feedback: "approval timed out" }, "timed_out");
        }, this.timeoutMs);
        pending.timer.unref?.();
      }
      this.pending.set(info.id, pending);
      this.emit({ type: "approval_requested", request: { ...info } });
    });
  }

  private settle(id: string, decision: ApprovalDecision, status: ApprovalRequestInfo["status"]): boolean {
    const pending = this.pending.get(id);
    if (!pending) return false;
    this.pending.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    pending.info.status = status;
    pending.info.decision = decision;
    pending.info.decidedAt = Date.now();
    this.audit({
      at: Date.now(), kind: "approval_decided", tool: pending.info.tool,
      category: String(pending.info.category), risk: pending.info.risk,
      agent: pending.info.agent, target: pending.info.target, outcome: decision.outcome,
      detail: decision.feedback,
    });
    this.emit({ type: "approval_decided", request: { ...pending.info } });
    pending.resolve(decision);
    return true;
  }

  /** Respond to a pending request from CLI / dashboard / API. */
  async respond(id: string, decision: ApprovalDecision): Promise<boolean> {
    const pending = this.pending.get(id);
    if (!pending) return false;
    if (decision.outcome === "approve_session" || decision.outcome === "always_allow") {
      this.sessionApprovals.add(approvalScopeKey(pending.info));
    }
    if (decision.outcome === "always_allow") {
      try { await this.onAlwaysAllow?.({ ...pending.info }); } catch { /* persistence is best-effort */ }
    }
    const status: ApprovalRequestInfo["status"] =
      decision.outcome === "approve_once" || decision.outcome === "approve_session" || decision.outcome === "always_allow"
        ? "approved"
        : decision.outcome === "cancel"
          ? "cancelled"
          : "rejected";
    return this.settle(id, decision, status);
  }

  approveOnce(id: string): Promise<boolean> { return this.respond(id, { outcome: "approve_once" }); }
  approveSession(id: string): Promise<boolean> { return this.respond(id, { outcome: "approve_session" }); }
  alwaysAllow(id: string): Promise<boolean> { return this.respond(id, { outcome: "always_allow" }); }
  reject(id: string, feedback?: string): Promise<boolean> {
    return this.respond(id, feedback ? { outcome: "reject_with_feedback", feedback } : { outcome: "reject" });
  }
  cancel(id: string): Promise<boolean> { return this.respond(id, { outcome: "cancel" }); }

  /** Cancel every pending request (emergency stop / task cancellation). */
  cancelAll(reason = "cancelled by user"): number {
    let count = 0;
    for (const id of [...this.pending.keys()]) {
      if (this.settle(id, { outcome: "cancel", feedback: reason }, "cancelled")) count++;
    }
    return count;
  }
}

export function decisionAllows(decision: ApprovalDecision): boolean {
  return decision.outcome === "approve_once" || decision.outcome === "approve_session" || decision.outcome === "always_allow";
}
