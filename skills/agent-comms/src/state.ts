import { Database, type SQLQueryBindings } from "bun:sqlite";
import { join } from "path";
import { homedir } from "os";
import { ensureStateDir } from "./registry.ts";

function getDbPath(): string {
  const stateDir = process.env.AGENT_COMMS_STATE_DIR ?? join(homedir(), ".agent-comms");
  return join(stateDir, "state.db");
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  name TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  session_id TEXT NOT NULL,
  cwd TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'active',
  depth INTEGER NOT NULL DEFAULT 0,
  parent_session TEXT,
  metadata_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_agent ON sessions(agent);
CREATE INDEX IF NOT EXISTS idx_sessions_state ON sessions(state);
CREATE INDEX IF NOT EXISTS idx_sessions_last_used ON sessions(last_used_at);

CREATE TABLE IF NOT EXISTS usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT NOT NULL,
  primitive TEXT NOT NULL,
  called_at INTEGER NOT NULL,
  duration_ms INTEGER,
  status TEXT NOT NULL,
  error_code TEXT,
  depth INTEGER NOT NULL DEFAULT 0,
  session_name TEXT
);
CREATE INDEX IF NOT EXISTS idx_usage_agent_date ON usage(agent, called_at);

CREATE TABLE IF NOT EXISTS health_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT NOT NULL,
  checked_at INTEGER NOT NULL,
  version TEXT,
  auth_ok INTEGER NOT NULL,
  contract_ok INTEGER,
  error_message TEXT
);
CREATE INDEX IF NOT EXISTS idx_health_agent_checked ON health_log(agent, checked_at);
`;

let _db: Database | null = null;
let _dbPath: string | null = null;

/**
 * Drop the cached DB handle. Call before deleting STATE_DIR (e.g. uninstall),
 * before tests swap AGENT_COMMS_STATE_DIR mid-process, or any other path-aware
 * teardown — otherwise subsequent `db()` calls hand back a closed handle
 * pointing at an unlinked file and produce cryptic errors.
 */
export function closeDb(): void {
  if (_db) {
    try { _db.close(); } catch { /* ignore */ }
  }
  _db = null;
  _dbPath = null;
}

export function db(): Database {
  const wantPath = getDbPath();
  // If the configured DB path changed (e.g. tests swapped AGENT_COMMS_STATE_DIR
  // after a previous module loaded a different one), drop the stale handle.
  if (_db && _dbPath !== wantPath) {
    try { _db.close(); } catch {}
    _db = null;
    _dbPath = null;
  }
  if (_db) return _db;
  ensureStateDir();
  _db = new Database(wantPath, { create: true });
  _db.exec(SCHEMA);
  _db.exec("PRAGMA journal_mode = WAL");
  _dbPath = wantPath;
  return _db;
}

export interface SessionRow {
  name: string; agent: string; session_id: string; cwd: string;
  created_at: number; last_used_at: number;
  state: "active" | "closed" | "failed";
  depth: number; parent_session: string | null; metadata_json: string | null;
}

export interface UsageRow {
  id: number; agent: string; primitive: string; called_at: number;
  duration_ms: number | null; status: "ok" | "error" | "timeout" | "partial";
  error_code: string | null; depth: number; session_name: string | null;
}

export interface HealthLogRow {
  id: number; agent: string; checked_at: number;
  version: string | null; auth_ok: number; contract_ok: number | null;
  error_message: string | null;
}

export function insertUsage(e: {
  agent: string; primitive: string; status: UsageRow["status"];
  duration_ms: number | null; error_code?: string | null; depth: number; session_name?: string | null;
}): void {
  try {
    db().run(
      `INSERT INTO usage (agent, primitive, called_at, duration_ms, status, error_code, depth, session_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [e.agent, e.primitive, Date.now(), e.duration_ms, e.status, e.error_code ?? null, e.depth, e.session_name ?? null],
    );
  } catch {}
}

export function insertHealthLog(e: {
  agent: string; version: string | null; auth_ok: boolean;
  contract_ok: boolean | null; error_message: string | null;
}): void {
  try {
    db().run(
      `INSERT INTO health_log (agent, checked_at, version, auth_ok, contract_ok, error_message)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [e.agent, Date.now(), e.version, e.auth_ok ? 1 : 0, e.contract_ok === null ? null : (e.contract_ok ? 1 : 0), e.error_message],
    );
  } catch {}
}

export function insertSession(row: Omit<SessionRow, "metadata_json"> & { metadata_json?: string | null }): void {
  db().run(
    `INSERT INTO sessions (name, agent, session_id, cwd, created_at, last_used_at, state, depth, parent_session, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [row.name, row.agent, row.session_id, row.cwd, row.created_at, row.last_used_at, row.state, row.depth, row.parent_session, row.metadata_json ?? null],
  );
}

export function getSession(name: string): SessionRow | null {
  return db().query("SELECT * FROM sessions WHERE name = ?").get(name) as SessionRow | null;
}

export function getSessionByExternalId(agent: string, sessionId: string): SessionRow | null {
  return db().query("SELECT * FROM sessions WHERE agent = ? AND session_id = ?").get(agent, sessionId) as SessionRow | null;
}

export function updateSessionUsed(name: string): void {
  db().run("UPDATE sessions SET last_used_at = ? WHERE name = ?", [Date.now(), name]);
}

export function setSessionState(name: string, state: SessionRow["state"]): void {
  db().run("UPDATE sessions SET state = ? WHERE name = ?", [state, name]);
}

export function renameSession(oldName: string, newName: string, metadataJson?: string | null): void {
  if (metadataJson !== undefined) {
    db().run("UPDATE sessions SET name = ?, metadata_json = ? WHERE name = ?", [newName, metadataJson, oldName]);
  } else {
    db().run("UPDATE sessions SET name = ? WHERE name = ?", [newName, oldName]);
  }
}

export function listSessions(opts: { agent?: string; all?: boolean; match?: string } = {}): SessionRow[] {
  let q = "SELECT * FROM sessions WHERE ";
  q += opts.all ? "1=1" : "state='active'";
  const params: unknown[] = [];
  if (opts.agent) { q += " AND agent=?"; params.push(opts.agent); }
  if (opts.match) {
    // Case-insensitive substring match across name + metadata_json (label, routing_key).
    q += " AND (LOWER(name) LIKE ? OR LOWER(IFNULL(metadata_json, '')) LIKE ?)";
    const needle = `%${opts.match.toLowerCase()}%`;
    params.push(needle, needle);
  }
  q += " ORDER BY last_used_at DESC";
  return db().query(q).all(...(params as SQLQueryBindings[])) as SessionRow[];
}

export function recentUsage(opts: { agent?: string; sinceMs?: number; errorsOnly?: boolean; limit?: number } = {}): UsageRow[] {
  let q = "SELECT * FROM usage WHERE 1=1";
  const params: unknown[] = [];
  if (opts.agent) { q += " AND agent=?"; params.push(opts.agent); }
  if (opts.sinceMs) { q += " AND called_at >= ?"; params.push(opts.sinceMs); }
  if (opts.errorsOnly) { q += " AND status='error'"; }
  q += " ORDER BY called_at DESC LIMIT ?";
  params.push(opts.limit ?? 20);
  return db().query(q).all(...(params as SQLQueryBindings[])) as UsageRow[];
}
