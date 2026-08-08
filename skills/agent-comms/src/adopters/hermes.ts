import { existsSync } from "fs";
import { join } from "path";
import { Database } from "bun:sqlite";
import type { AdoptCandidate } from "./openclaw.js";

function home(): string {
  return process.env.HOME ?? "";
}

function stateDbPath(): string {
  return process.env.HERMES_HOME ? join(process.env.HERMES_HOME, "state.db") : join(home(), ".hermes", "state.db");
}

function slug(s: string, maxLen = 30): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, maxLen);
}

function makeName(sessionId: string, title: string | null, takenNames: Set<string>): string {
  const titleSlug = title ? slug(title, 30) : "";
  const base = titleSlug ? `hm-${titleSlug}` : `hm-${sessionId.slice(0, 8)}`;
  if (!takenNames.has(base)) return base;
  return `${base}-${sessionId.slice(0, 8)}`;
}

interface HermesSessionRow {
  id: string;
  title: string | null;
  source: string | null;
  started_at: number | null;
}

/**
 * Hermes stores resumable CLI/gateway conversations in ~/.hermes/state.db.
 * The `sessions.id` column is accepted by `hermes chat --resume <id>`, so the
 * adopter can make existing native Hermes sessions reachable through
 * `agent-comms continue-session --name ...` just like Claude/Codex/Cursor.
 */
export function discoverHermesSessions(opts: { takenNames?: Set<string> } = {}): AdoptCandidate[] {
  const dbPath = stateDbPath();
  if (!existsSync(dbPath)) return [];

  const taken = opts.takenNames ?? new Set<string>();
  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    const rows = db.query(
      `SELECT id, title, source, started_at
       FROM sessions
       WHERE id IS NOT NULL AND id != ''
       ORDER BY COALESCE(started_at, 0) DESC`,
    ).all() as HermesSessionRow[];

    const out: AdoptCandidate[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const sessionId = typeof row.id === "string" ? row.id : "";
      if (!sessionId || seen.has(sessionId)) continue;
      seen.add(sessionId);
      const title = typeof row.title === "string" && row.title.trim() ? row.title.trim() : null;
      const source = typeof row.source === "string" && row.source.trim() ? row.source.trim() : null;
      const name = makeName(sessionId, title, taken);
      taken.add(name);
      out.push({
        name,
        session_id: sessionId,
        last_used_at: typeof row.started_at === "number" ? row.started_at * 1000 : Date.now(),
        label: title ?? source,
        routing_key: `hermes:session:${sessionId}`,
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}
