// Session store backed by SQLite (WAL) with legacy JSON import.
//
// The public surface (create/save/load/list/remove + SessionRecord shape) is
// backwards compatible with the original JSON-file store: existing tests and
// the TUI keep working, while new capabilities (rename/archive/search,
// checkpoints, branching, export/import, tool/agent history, crash recovery)
// are layered on top. Legacy `<id>.json` files are imported into the database
// on first access and removed only after a successful import.

import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { ChatMessage } from "../api/types.ts";
import { openDatabase } from "../database/db.ts";
import { atlascodeHome } from "../settings.ts";

export interface SessionStats {
  input: number;
  output: number;
  cached: number;
  context: number;
}

export interface SessionRecord {
  id: string;
  title: string;
  model: string;
  cwd: string;
  createdAt: number;
  updatedAt: number;
  history: ChatMessage[];
  stats?: SessionStats;
  archived?: boolean;
  branch?: string;
  parentSessionId?: string;
}

export type SessionMeta = Omit<SessionRecord, "history"> & { messages: number };

export interface CheckpointRecord {
  id: string;
  sessionId: string;
  label: string;
  createdAt: number;
  messagesCount: number;
}

export interface RecoveryReport {
  interruptedTasks: { id: string; kind: string; status: string; detail?: string; updatedAt: number }[];
  sessions: number;
  message: string;
}

export function defaultSessionsDir(env: Record<string, string | undefined> = process.env): string {
  return join(atlascodeHome(env), "sessions");
}

function newId(now: number): string {
  const time = now.toString(36);
  const random = Math.random().toString(36).slice(2, 8);
  return `${time}-${random}`;
}

interface SessionRow {
  id: string; title: string; model: string; cwd: string;
  created_at: number; updated_at: number; archived: number;
  branch: string; parent_session_id: string | null; stats_json: string | null;
}

interface MessageRow {
  role: string; content: string | null; tool_calls_json: string | null;
  tool_call_id: string | null; name: string | null;
}

export class SessionStore {
  readonly dir: string;
  readonly dbPath: string;
  private db: Database | undefined;
  private legacyImported = false;

  constructor(dir: string = defaultSessionsDir()) {
    this.dir = dir;
    this.dbPath = /\.(db|sqlite|sqlite3)$/.test(dir) ? dir : join(dir, "sessions.db");
  }

  private database(): Database {
    if (!this.db) this.db = openDatabase(this.dbPath);
    return this.db;
  }

  hasStorage(): boolean {
    return existsSync(this.dbPath) || existsSync(this.dir);
  }

  /** Import legacy JSON session files once. Corrupt files are skipped (never fatal). */
  private async importLegacy(): Promise<void> {
    if (this.legacyImported) return;
    this.legacyImported = true;
    if (!existsSync(this.dir)) return;
    let names: string[];
    try { names = await readdir(this.dir); } catch { return; }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -".json".length);
      try {
        const existing = this.database().query(`SELECT id FROM sessions WHERE id = ?`).get(id);
        if (existing) continue;
        const parsed = JSON.parse(await readFile(join(this.dir, name), "utf8")) as SessionRecord;
        if (typeof parsed.id !== "string" || !Array.isArray(parsed.history)) continue;
        this.upsert(parsed);
      } catch {
        // Corrupt legacy file: leave it in place, keep serving other sessions.
        continue;
      }
    }
  }

  private upsert(session: SessionRecord): void {
    const db = this.database();
    const now = Date.now();
    const tx = db.transaction(() => {
      db.query(
        `INSERT INTO sessions (id, title, model, cwd, created_at, updated_at, archived, branch, parent_session_id, stats_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET title=excluded.title, model=excluded.model, cwd=excluded.cwd,
           updated_at=excluded.updated_at, archived=excluded.archived, branch=excluded.branch,
           parent_session_id=excluded.parent_session_id, stats_json=excluded.stats_json`,
      ).run(
        session.id, session.title ?? "", session.model ?? "", session.cwd ?? "",
        session.createdAt ?? now, session.updatedAt ?? now,
        session.archived ? 1 : 0, session.branch ?? "main", session.parentSessionId ?? null,
        session.stats ? JSON.stringify(session.stats) : null,
      );
      db.query(`DELETE FROM messages WHERE session_id = ?`).run(session.id);
      const insert = db.query(
        `INSERT INTO messages (session_id, seq, role, content, tool_calls_json, tool_call_id, name, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      session.history.forEach((m, i) => {
        insert.run(session.id, i, m.role, m.content ?? null, m.tool_calls ? JSON.stringify(m.tool_calls) : null, m.tool_call_id ?? null, m.name ?? null, now);
      });
    });
    tx();
  }

  private rowToRecord(row: SessionRow, history: ChatMessage[]): SessionRecord {
    return {
      id: row.id,
      title: row.title,
      model: row.model,
      cwd: row.cwd,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      history,
      stats: row.stats_json ? (JSON.parse(row.stats_json) as SessionStats) : undefined,
      archived: row.archived === 1,
      branch: row.branch,
      parentSessionId: row.parent_session_id ?? undefined,
    };
  }

  create(options: { model: string; cwd: string; history?: ChatMessage[] }): SessionRecord {
    const now = Date.now();
    return {
      id: newId(now),
      title: "",
      model: options.model,
      cwd: options.cwd,
      createdAt: now,
      updatedAt: now,
      history: options.history ?? [],
    };
  }

  async save(session: SessionRecord): Promise<void> {
    session.updatedAt = Date.now();
    await mkdir(this.dir, { recursive: true });
    await this.importLegacy();
    this.upsert(session);
  }

  async load(id: string): Promise<SessionRecord | undefined> {
    if (!this.hasStorage()) return undefined;
    await this.importLegacy();
    const db = this.database();
    const row = db.query(`SELECT * FROM sessions WHERE id = ?`).get(id) as SessionRow | null;
    if (!row) return undefined;
    const rows = db.query(`SELECT role, content, tool_calls_json, tool_call_id, name FROM messages WHERE session_id = ? ORDER BY seq ASC`).all(id) as MessageRow[];
    const history: ChatMessage[] = rows.map((r) => ({
      role: r.role as ChatMessage["role"],
      content: r.content,
      ...(r.tool_calls_json ? { tool_calls: JSON.parse(r.tool_calls_json) } : {}),
      ...(r.tool_call_id ? { tool_call_id: r.tool_call_id } : {}),
      ...(r.name ? { name: r.name } : {}),
    }));
    return this.rowToRecord(row, history);
  }

  async list(options: { includeArchived?: boolean } = {}): Promise<SessionMeta[]> {
    if (!this.hasStorage()) return [];
    await this.importLegacy();
    const db = this.database();
    const where = options.includeArchived ? "" : "WHERE archived = 0";
    const rows = db.query(
      `SELECT s.*, (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS messages FROM sessions s ${where} ORDER BY s.updated_at DESC`,
    ).all() as (SessionRow & { messages: number })[];
    return rows.map(({ messages, ...row }) => {
      const { history: _h, ...meta } = this.rowToRecord(row, []);
      return { ...meta, messages };
    });
  }

  async remove(id: string): Promise<void> {
    if (this.hasStorage()) {
      await this.importLegacy();
      this.database().query(`DELETE FROM sessions WHERE id = ?`).run(id);
    }
    await rm(join(this.dir, `${id}.json`), { force: true }).catch(() => undefined);
  }

  async rename(id: string, title: string): Promise<boolean> {
    const session = await this.load(id);
    if (!session) return false;
    session.title = title;
    await this.save(session);
    return true;
  }

  async archive(id: string, archived = true): Promise<boolean> {
    if (!this.hasStorage()) return false;
    await this.importLegacy();
    const result = this.database().query(`UPDATE sessions SET archived = ?, updated_at = ? WHERE id = ?`).run(archived ? 1 : 0, Date.now(), id);
    return result.changes > 0;
  }

  async search(query: string): Promise<SessionMeta[]> {
    if (!this.hasStorage()) return [];
    await this.importLegacy();
    const db = this.database();
    const like = `%${query}%`;
    const rows = db.query(
      `SELECT s.*, (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS messages
       FROM sessions s
       WHERE s.title LIKE ? OR s.model LIKE ? OR EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id AND m.content LIKE ?)
       ORDER BY s.updated_at DESC LIMIT 100`,
    ).all(like, like, like) as (SessionRow & { messages: number })[];
    return rows.map(({ messages, ...row }) => {
      const { history: _h, ...meta } = this.rowToRecord(row, []);
      return { ...meta, messages };
    });
  }

  // ---- Checkpoints -------------------------------------------------------

  async createCheckpoint(sessionId: string, label = ""): Promise<CheckpointRecord | undefined> {
    const session = await this.load(sessionId);
    if (!session) return undefined;
    const id = randomUUID();
    const createdAt = Date.now();
    this.database().query(
      `INSERT INTO checkpoints (id, session_id, label, created_at, messages_count, snapshot_json) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, sessionId, label, createdAt, session.history.length, JSON.stringify(session.history));
    return { id, sessionId, label, createdAt, messagesCount: session.history.length };
  }

  async listCheckpoints(sessionId: string): Promise<CheckpointRecord[]> {
    if (!this.hasStorage()) return [];
    await this.importLegacy();
    const rows = this.database().query(
      `SELECT id, session_id, label, created_at, messages_count FROM checkpoints WHERE session_id = ? ORDER BY created_at DESC`,
    ).all(sessionId) as { id: string; session_id: string; label: string; created_at: number; messages_count: number }[];
    return rows.map((r) => ({ id: r.id, sessionId: r.session_id, label: r.label, createdAt: r.created_at, messagesCount: r.messages_count }));
  }

  async restoreCheckpoint(sessionId: string, checkpointId: string): Promise<boolean> {
    if (!this.hasStorage()) return false;
    await this.importLegacy();
    const row = this.database().query(`SELECT snapshot_json FROM checkpoints WHERE id = ? AND session_id = ?`).get(checkpointId, sessionId) as { snapshot_json: string } | null;
    if (!row) return false;
    const session = await this.load(sessionId);
    if (!session) return false;
    session.history = JSON.parse(row.snapshot_json) as ChatMessage[];
    await this.save(session);
    return true;
  }

  // ---- Branching -----------------------------------------------------------

  async branchSession(sourceId: string, title?: string): Promise<SessionRecord | undefined> {
    const source = await this.load(sourceId);
    if (!source) return undefined;
    const now = Date.now();
    const branched: SessionRecord = {
      ...source,
      id: newId(now),
      title: title ?? (source.title ? `${source.title} (branch)` : "branch"),
      createdAt: now,
      updatedAt: now,
      parentSessionId: sourceId,
      branch: `branch-${newId(now)}`,
      history: structuredClone(source.history),
      stats: source.stats ? { ...source.stats } : undefined,
      archived: false,
    };
    await this.save(branched);
    return branched;
  }

  async compareBranches(aId: string, bId: string): Promise<{ a: SessionMeta | undefined; b: SessionMeta | undefined; aMessages: number; bMessages: number; divergedAt: number }> {
    const [a, b] = await Promise.all([this.load(aId), this.load(bId)]);
    let divergedAt = -1;
    if (a && b) {
      const len = Math.min(a.history.length, b.history.length);
      for (let i = 0; i < len; i++) {
        if (JSON.stringify(a.history[i]) !== JSON.stringify(b.history[i])) { divergedAt = i; break; }
      }
      if (divergedAt === -1 && a.history.length !== b.history.length) divergedAt = len;
    }
    const meta = (s: SessionRecord | undefined) => s ? { ...s, history: undefined, messages: s.history.length } as unknown as SessionMeta : undefined;
    return { a: meta(a), b: meta(b), aMessages: a?.history.length ?? 0, bMessages: b?.history.length ?? 0, divergedAt };
  }

  // ---- Export / import ------------------------------------------------------

  async exportSession(id: string): Promise<string | undefined> {
    const session = await this.load(id);
    if (!session) return undefined;
    return JSON.stringify({ exportedAt: new Date().toISOString(), session }, null, 2);
  }

  async importSession(json: string): Promise<SessionRecord | undefined> {
    let parsed: { session?: SessionRecord } & SessionRecord;
    try { parsed = JSON.parse(json); } catch { return undefined; }
    const session = (parsed.session ?? parsed) as SessionRecord;
    if (typeof session?.id !== "string" || !Array.isArray(session.history)) return undefined;
    await this.save(session);
    return session;
  }

  // ---- History / audit / tasks ----------------------------------------------

  recordToolExecution(sessionId: string | undefined, tool: string, ok: boolean, output: string): void {
    if (!this.hasStorage()) return;
    try {
      this.database().query(`INSERT INTO tool_executions (session_id, tool, ok, output_preview, created_at) VALUES (?, ?, ?, ?, ?)`)
        .run(sessionId ?? null, tool, ok ? 1 : 0, output.slice(0, 500), Date.now());
    } catch { /* history is best-effort */ }
  }

  recordAgentExecution(sessionId: string | undefined, agent: string, task: string, ok: boolean, durationMs?: number): void {
    if (!this.hasStorage()) return;
    try {
      this.database().query(`INSERT INTO agent_executions (session_id, agent, task_preview, ok, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(sessionId ?? null, agent, task.slice(0, 500), ok ? 1 : 0, durationMs ?? null, Date.now());
    } catch { /* best-effort */ }
  }

  audit(entry: { kind: string; tool?: string; category?: string; risk?: string; agent?: string; target?: string; outcome?: string; detail?: string }): void {
    if (!this.hasStorage()) return;
    try {
      this.database().query(`INSERT INTO audit_log (at, kind, tool, category, risk, agent, target, outcome, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(Date.now(), entry.kind, entry.tool ?? null, entry.category ?? null, entry.risk ?? null, entry.agent ?? null, entry.target ?? null, entry.outcome ?? null, entry.detail?.slice(0, 1000) ?? null);
    } catch { /* best-effort */ }
  }

  markTask(sessionId: string | undefined, kind: string, status: string, detail = ""): string {
    const id = randomUUID();
    if (!this.hasStorage()) return id;
    try {
      this.database().query(`INSERT INTO tasks (id, session_id, kind, status, detail, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(id, sessionId ?? null, kind, status, detail, Date.now(), Date.now());
    } catch { /* best-effort */ }
    return id;
  }

  updateTask(id: string, status: string, detail = ""): void {
    if (!this.hasStorage()) return;
    try {
      this.database().query(`UPDATE tasks SET status = ?, detail = ?, updated_at = ? WHERE id = ?`).run(status, detail, Date.now(), id);
    } catch { /* best-effort */ }
  }

  /**
   * Crash recovery: tasks still marked "running" belonged to a process that
   * died mid-flight. They are marked "interrupted" (never silently replayed —
   * non-idempotent operations must not auto-repeat) and reported to the user.
   */
  async recover(): Promise<RecoveryReport> {
    if (!this.hasStorage()) return { interruptedTasks: [], sessions: 0, message: "no session database found; nothing to recover" };
    await this.importLegacy();
    const db = this.database();
    const rows = db.query(`SELECT id, kind, status, detail, updated_at FROM tasks WHERE status = 'running'`).all() as { id: string; kind: string; status: string; detail: string | null; updated_at: number }[];
    for (const row of rows) db.query(`UPDATE tasks SET status = 'interrupted', updated_at = ? WHERE id = ?`).run(Date.now(), row.id);
    const count = (db.query(`SELECT COUNT(*) AS n FROM sessions`).get() as { n: number }).n;
    return {
      interruptedTasks: rows.map((r) => ({ id: r.id, kind: r.kind, status: "interrupted", detail: r.detail ?? undefined, updatedAt: r.updated_at })),
      sessions: count,
      message: rows.length
        ? `${rows.length} interrupted task(s) found from a previous run; they were NOT replayed automatically. Review the affected sessions before continuing.`
        : `recovery check complete: ${count} session(s) intact, no interrupted tasks`,
    };
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
    this.legacyImported = false;
  }
}

export function timeAgo(timestamp: number, now: number = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}
