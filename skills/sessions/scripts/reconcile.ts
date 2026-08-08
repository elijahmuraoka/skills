import { detectAgentInPane } from './agents/index.js';
import type { AgentSession, PsRow } from './agents/types.js';
import type { Registry, SessionEntry } from './core.js';
import type { TmuxPaneRow } from './tmux.js';

export function mergeDetectedAgentSession(
  prior: AgentSession | undefined,
  detected: AgentSession,
): AgentSession {
  const sameProcessIdentity = Boolean(
    prior &&
    prior.process_id != null &&
    prior.process_id === detected.process_id &&
    prior.process_started_at != null &&
    prior.process_started_at === detected.process_started_at,
  );
  const preserveConcretePrior = Boolean(
    prior &&
    prior.type === detected.type &&
    detected.id === 'pending' &&
    prior.id &&
    prior.id !== 'pending' &&
    sameProcessIdentity,
  );
  if (
    !prior ||
    prior.type !== detected.type ||
    (prior.id !== detected.id && !preserveConcretePrior)
  ) {
    return detected;
  }

  const preserveRuntimeFallback =
    detected.type !== 'claude' || sameProcessIdentity;
  return {
    ...prior,
    pane_id: detected.pane_id,
    detected_at: preserveRuntimeFallback
      ? prior.detected_at
      : detected.detected_at,
    process_id: detected.process_id ?? prior.process_id ?? null,
    process_started_at:
      detected.process_started_at ?? prior.process_started_at ?? null,
    bridge: preserveRuntimeFallback
      ? detected.bridge ?? prior.bridge ?? null
      : detected.bridge ?? null,
    cwd: preserveRuntimeFallback
      ? detected.cwd ?? prior.cwd
      : detected.cwd,
  };
}

/**
 * Reconcile agent_sessions[] for every session entry against live tmux + ps.
 *
 * Rules:
 *  - For each pane in tmux that maps to a registered session: run detection.
 *    If an agent is present, ensure agent_sessions[] has an entry keyed by
 *    (window_index, pane_index). Update fields if changed.
 *  - For each agent_sessions[] entry whose pane no longer exists in tmux:
 *    drop it.
 *  - Pure function: takes inputs, returns a new Registry. Caller writes it.
 */
export function reconcileAgentSessions(
  reg: Registry,
  panes: TmuxPaneRow[],
  ps: PsRow[],
  now_iso: string,
): Registry {
  // Group panes by session name for quick lookup.
  const panesByName = new Map<string, TmuxPaneRow[]>();
  const panesByIdentity = new Map<string, TmuxPaneRow[]>();
  for (const p of panes) {
    const arr = panesByName.get(p.session_name) ?? [];
    arr.push(p);
    panesByName.set(p.session_name, arr);
    if (p.server_id && p.session_id) {
      const key = `${p.server_id}\0${p.session_id}`;
      const identityRows = panesByIdentity.get(key) ?? [];
      identityRows.push(p);
      panesByIdentity.set(key, identityRows);
    }
  }

  const updatedSessions: Record<string, SessionEntry> = {};
  for (const [name, entry] of Object.entries(reg.sessions)) {
    const identityKey = entry.tmux_server_id && entry.tmux_session_id
      ? `${entry.tmux_server_id}\0${entry.tmux_session_id}`
      : null;
    const livePanes = identityKey
      ? panesByIdentity.get(identityKey) ?? []
      : panesByName.get(name) ?? [];
    const newAgents: AgentSession[] = [];

    for (const pane of livePanes) {
      const detected = detectAgentInPane({
        pane_id: pane.pane_id,
        window_index: pane.window_index,
        pane_index: pane.pane_index,
        pane_pid: pane.pane_pid,
        ps_lines: ps,
        now_iso,
      });
      if (!detected) continue;

      // Try to preserve detected_at from existing entry keyed by (w,p) so
      // reconciliations don't reset the timestamp on every list call.
      const prior = entry.agent_sessions.find(
        (a) => a.window_index === pane.window_index && a.pane_index === pane.pane_index,
      );
      newAgents.push(mergeDetectedAgentSession(prior, detected));
    }

    updatedSessions[name] = { ...entry, agent_sessions: newAgents };
  }

  return { ...reg, sessions: updatedSessions };
}
