import { loadRegistry } from '../registry.js';
import { tildeExpand } from '../subprocess.js';
import { getSession, getSessionByExternalId, insertSession, listSessions, renameSession } from '../state.js';
import { discoverOpenclawSessions, type AdoptCandidate } from '../adopters/openclaw.js';
import { discoverClaudeSessions } from '../adopters/claude.js';
import { discoverCodexSessions } from '../adopters/codex.js';
import { discoverCursorSessions } from '../adopters/cursor.js';
import { discoverHermesSessions } from '../adopters/hermes.js';
import type { PrimitiveResult } from '../types.js';

interface AdoptResult {
  agent: string;
  found: number;
  adopted: number;
  renamed: number;
  skipped_already_known: number;
  skipped_name_collision: number;
  sessions: Array<{ name: string; session_id: string; label: string | null; renamed_from?: string }>;
}

/**
 * adopt-sessions: pull existing native sessions from each supported agent's
 * own session store into agent-comms's state.db so continue-session can
 * reach them by name.
 *
 * Supports: openclaw (sessions.json), claude (~/.claude/sessions/<pid>.json),
 * codex (~/.codex/session_index.jsonl), cursor (~/.cursor/chats/.../store.db),
 * hermes (~/.hermes/state.db).
 */
export async function handleAdoptSessions(args: { agent?: string; openclawAgent?: string }): Promise<{ code: number; payload: PrimitiveResult }> {
  const reg = loadRegistry();
  const filter = args.agent;
  const results: AdoptResult[] = [];

  // Collect names already in state.db so we don't collide. EXCLUDE rows we
  // adopted ourselves — those are eligible for in-place rename, so treating
  // their current names as "taken" would force makeName to append a suffix
  // unnecessarily (we'd rename `oc-tg-1028-upgrades` → `oc-tg-1028-upgrades-f3b07fc8`
  // even though the bare name is "ours" to claim).
  const taken = new Set<string>();
  for (const row of listSessions({ all: true })) {
    let isOurs = false;
    try {
      const m = row.metadata_json ? JSON.parse(row.metadata_json) : {};
      isOurs = m?.source === "adopted";
    } catch { /* malformed → treat as user-created (safer) */ }
    if (!isOurs) taken.add(row.name);
  }

  if (!filter || filter === "openclaw") {
    const ocReg = reg.agents.openclaw;
    if (ocReg) {
      // Omitting openclawAgent walks all slugs under ~/.openclaw/agents/
      // (main + agent-a + agent-b + ...). Caller can pin to one slug if they
      // want isolation.
      const candidates = discoverOpenclawSessions({
        openclawAgent: args.openclawAgent,
        takenNames: taken,
      });
      const r = adoptInto("openclaw", ocReg.cwd, candidates);
      results.push(r);
    }
  }

  if (!filter || filter === "claude") {
    const claudeReg = reg.agents.claude;
    if (claudeReg) {
      const candidates = discoverClaudeSessions({ takenNames: taken });
      const r = adoptInto("claude", claudeReg.cwd, candidates);
      results.push(r);
    }
  }

  if (!filter || filter === "codex") {
    const codexReg = reg.agents.codex;
    if (codexReg) {
      const candidates = discoverCodexSessions({ takenNames: taken });
      const r = adoptInto("codex", codexReg.cwd, candidates);
      results.push(r);
    }
  }

  if (!filter || filter === "cursor") {
    const cursorReg = reg.agents.cursor;
    if (cursorReg) {
      const candidates = discoverCursorSessions({ takenNames: taken });
      const r = adoptInto("cursor", cursorReg.cwd, candidates);
      results.push(r);
    }
  }

  if (!filter || filter === "hermes") {
    const hermesReg = reg.agents.hermes;
    if (hermesReg) {
      const candidates = discoverHermesSessions({ takenNames: taken });
      const r = adoptInto("hermes", hermesReg.cwd, candidates);
      results.push(r);
    }
  }

  return {
    code: 0,
    payload: {
      primitive: "adopt-sessions",
      status: "ok",
      result: { agents: results, total_adopted: results.reduce((sum, r) => sum + r.adopted, 0) },
      error: null,
    },
  };
}

function adoptInto(agentName: string, agentCwd: string | null | undefined, candidates: AdoptCandidate[]): AdoptResult {
  const defaultCwd = tildeExpand(agentCwd ?? null) ?? process.cwd();
  const now = Date.now();
  let adopted = 0;
  let renamed = 0;
  let skippedKnown = 0;
  let skippedCollision = 0;
  const sessions: AdoptResult["sessions"] = [];

  for (const c of candidates) {
    const meta = JSON.stringify({
      label: c.label,
      routing_key: (c as AdoptCandidate & { routing_key?: string }).routing_key ?? null,
      source: "adopted",
      adopted_at: now,
    });

    const existing = getSessionByExternalId(agentName, c.session_id);
    if (existing) {
      // Already adopted. If we adopted it ourselves AND the routing-key-derived
      // name now produces something different, rename to keep navigation fresh.
      // Never touch user-created sessions.
      let isOurs = false;
      try {
        const m = existing.metadata_json ? JSON.parse(existing.metadata_json) : {};
        isOurs = m?.source === "adopted";
      } catch { /* malformed metadata — treat as not ours */ }

      if (isOurs && existing.name !== c.name && !getSession(c.name)) {
        renameSession(existing.name, c.name, meta);
        renamed++;
        sessions.push({ name: c.name, session_id: c.session_id, label: c.label, renamed_from: existing.name });
      } else {
        skippedKnown++;
      }
      continue;
    }

    if (getSession(c.name)) {
      skippedCollision++;
      continue;
    }

    // Per-candidate cwd override (e.g. Claude needs cwd matched to project
    // slug for --resume to find the session); fall back to agent default.
    const sessionCwd = c.cwd ? (tildeExpand(c.cwd) ?? c.cwd) : defaultCwd;
    insertSession({
      name: c.name,
      agent: agentName,
      session_id: c.session_id,
      cwd: sessionCwd,
      created_at: c.last_used_at,
      last_used_at: c.last_used_at,
      state: "active",
      depth: 0,
      parent_session: null,
      metadata_json: meta,
    });
    adopted++;
    sessions.push({ name: c.name, session_id: c.session_id, label: c.label });
  }

  return {
    agent: agentName,
    found: candidates.length,
    adopted,
    renamed,
    skipped_already_known: skippedKnown,
    skipped_name_collision: skippedCollision,
    sessions,
  };
}
