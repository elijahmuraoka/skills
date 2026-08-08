import { loadRegistry } from '../registry.ts';
import { checkDepth, currentDepth } from '../depth.ts';
import { truncateResponse } from '../truncate.ts';
import { runViaCli } from '../transports/cli.ts';
import { runViaTmux } from '../transports/tmux.ts';
import { tildeExpand } from '../subprocess.ts';
import { lookupTomojiSession } from '../tomoji_sessions.ts';
import { capturePane, hasSession, paneCommand } from '../tmux.ts';
import { resolveTarget } from '../session_resolver.ts';
import { makeError, exitCodeFor } from '../errors.ts';
import {
  getSession, insertSession, updateSessionUsed, setSessionState,
  listSessions as dbListSessions, insertUsage,
} from '../state.ts';
import type { PrimitiveResult } from '../types.ts';

export async function handleStart(args: { agent: string; name: string; message: string; timeout?: number; cwd?: string }): Promise<{ code: number; payload: PrimitiveResult }> {
  const reg = loadRegistry();
  const depthErr = checkDepth(reg.defaults.recursion_depth_limit);
  if (depthErr) return { code: exitCodeFor(depthErr.code), payload: { primitive: "start-session", status: "error", result: null, error: depthErr } };

  const agent = reg.agents[args.agent];
  if (!agent) {
    const err = makeError("UNKNOWN_AGENT");
    return { code: exitCodeFor(err.code), payload: { primitive: "start-session", status: "error", result: null, error: err } };
  }
  const existing = getSession(args.name);
  if (existing && existing.state === "active") {
    const err = makeError("SESSION_EXISTS", {
      message: `Session '${args.name}' already active for ${existing.agent}`,
      remediation: `agent-comms continue-session --name ${args.name} --message "..."`,
    });
    return { code: exitCodeFor(err.code), payload: { primitive: "start-session", status: "error", result: null, error: err } };
  }

  const timeoutMs = (args.timeout ?? agent.timeout_s) * 1000;
  // Resolve cwd once: explicit per-call > agent default > process.cwd().
  // We resolve up-front so the runViaCli call and the persisted state row
  // both reflect the same value (otherwise continue-session can land in a
  // different directory than start-session ran in, which breaks Claude's
  // cwd-scoped --resume).
  const cwd = tildeExpand(args.cwd ?? null) ?? tildeExpand(agent.cwd) ?? process.cwd();
  const normalized = await runViaCli({ agentName: args.agent, agent, message: args.message, timeoutMs, cwd });

  if (normalized.error) {
    insertUsage({ agent: args.agent, primitive: "start-session", status: "error", duration_ms: normalized.duration_ms, error_code: normalized.error.code, depth: currentDepth(), session_name: args.name });
    return { code: exitCodeFor(normalized.error.code), payload: { primitive: "start-session", status: "error", result: null, error: normalized.error } };
  }
  if (!normalized.session_id) {
    const err = makeError("NO_SESSION_ID");
    insertUsage({ agent: args.agent, primitive: "start-session", status: "error", duration_ms: normalized.duration_ms, error_code: err.code, depth: currentDepth(), session_name: args.name });
    return { code: exitCodeFor(err.code), payload: { primitive: "start-session", status: "error", result: null, error: err } };
  }

  const now = Date.now();
  insertSession({
    name: args.name, agent: args.agent, session_id: normalized.session_id,
    cwd, created_at: now, last_used_at: now,
    state: "active", depth: currentDepth(), parent_session: null,
  });

  const trunc = truncateResponse(normalized.text!, agent.max_response_bytes, args.agent);
  insertUsage({ agent: args.agent, primitive: "start-session", status: "ok", duration_ms: normalized.duration_ms, depth: currentDepth(), session_name: args.name });

  return {
    code: 0,
    payload: {
      primitive: "start-session",
      status: "ok",
      result: {
        name: args.name, session_id: normalized.session_id, agent: args.agent,
        // Escape any closing-tag sequences in the content so the boundary stays intact.
        text: `<agent-response agent="${args.agent}" untrusted="true">\n${trunc.text.replace(/<\/agent-response>/gi, "<\\/agent-response>")}\n</agent-response>`,
        model: normalized.model, duration_ms: normalized.duration_ms,
        truncated: trunc.truncated, full_response_path: trunc.full_response_path,
      },
      error: null,
    },
  };
}

export async function handleContinue(args: { name: string; message: string; timeout?: number }): Promise<{ code: number; payload: PrimitiveResult }> {
  const reg = loadRegistry();
  const depthErr = checkDepth(reg.defaults.recursion_depth_limit);
  if (depthErr) return { code: exitCodeFor(depthErr.code), payload: { primitive: "continue-session", status: "error", result: null, error: depthErr } };

  // Resolver order: tmux-paste against a live REPL with a matching adapter
  // > cli-resume against a dormant agent-comms session row. Errors out if
  // neither matches.
  const socket = process.env.AGENT_COMMS_TMUX_SOCKET || undefined;
  const forcePaste = process.env.AGENT_COMMS_FORCE_PASTE === "1";
  const resolved = resolveTarget(args.name, { agent: undefined }, {
    lookupTomoji: lookupTomojiSession,
    hasTmuxSession: (n) => hasSession(n, { socket }),
    paneCommand: forcePaste ? () => "claude" : (n) => paneCommand(n, { socket }),
    paneSample: (n) => capturePane(n, { socket }),
    getAgentCommsSession: getSession,
  });

  if (resolved.route === "tmux-paste") {
    const agentName = resolved.adapter.name;
    const agentCfg = reg.agents[agentName];
    const timeoutMs = (args.timeout ?? agentCfg?.timeout_s ?? reg.defaults.timeout_s) * 1000;
    const r = await runViaTmux({
      tmuxName: resolved.tmuxName,
      message: args.message,
      timeoutMs,
      adapter: resolved.adapter,
      socket,
    });
    if (r.error) {
      insertUsage({ agent: agentName, primitive: "continue-session", status: "error", duration_ms: r.duration_ms, error_code: r.error.code, depth: currentDepth(), session_name: args.name });
      return { code: exitCodeFor(r.error.code), payload: { primitive: "continue-session", status: "error", result: null, error: r.error } };
    }
    const maxBytes = agentCfg?.max_response_bytes ?? reg.defaults.max_response_bytes;
    const trunc = truncateResponse(r.text!, maxBytes, agentName);
    insertUsage({ agent: agentName, primitive: "continue-session", status: "ok", duration_ms: r.duration_ms, depth: currentDepth(), session_name: args.name });
    return {
      code: 0,
      payload: {
        primitive: "continue-session",
        status: "ok",
        result: {
          name: args.name, session_id: null, agent: agentName,
          text: `<agent-response agent="${agentName}" untrusted="true">\n${trunc.text.replace(/<\/agent-response>/gi, "<\\/agent-response>")}\n</agent-response>`,
          model: r.model, duration_ms: r.duration_ms,
          truncated: trunc.truncated, full_response_path: trunc.full_response_path,
          transport: "tmux",
        },
        error: null,
      },
    };
  }

  if (resolved.route !== "cli-resume") {
    const err = makeError("SESSION_NOT_FOUND", { message: `No active session '${args.name}'` });
    return { code: exitCodeFor(err.code), payload: { primitive: "continue-session", status: "error", result: null, error: err } };
  }

  const row = resolved.agentCommsRow;
  const agent = reg.agents[row.agent];
  if (!agent) {
    const err = makeError("UNKNOWN_AGENT", { message: `Agent '${row.agent}' no longer in registry` });
    return { code: exitCodeFor(err.code), payload: { primitive: "continue-session", status: "error", result: null, error: err } };
  }

  const timeoutMs = (args.timeout ?? agent.timeout_s) * 1000;
  // Pass the session's stored cwd to the transport — required for cwd-scoped
  // resume mechanisms like Claude's `--resume`, which resolves session_id
  // by looking under ~/.claude/projects/<slug-of-cwd>/.
  const normalized = await runViaCli({
    agentName: row.agent, agent, message: args.message,
    sessionId: row.session_id, timeoutMs,
    cwd: row.cwd,
  });

  if (normalized.error) {
    if (normalized.error.code === "SESSION_NOT_FOUND" || normalized.error.code === "NO_SESSION_ID") {
      setSessionState(args.name, "failed");
    }
    insertUsage({ agent: row.agent, primitive: "continue-session", status: "error", duration_ms: normalized.duration_ms, error_code: normalized.error.code, depth: currentDepth(), session_name: args.name });
    return { code: exitCodeFor(normalized.error.code), payload: { primitive: "continue-session", status: "error", result: null, error: normalized.error } };
  }

  updateSessionUsed(args.name);
  const trunc = truncateResponse(normalized.text!, agent.max_response_bytes, row.agent);
  insertUsage({ agent: row.agent, primitive: "continue-session", status: "ok", duration_ms: normalized.duration_ms, depth: currentDepth(), session_name: args.name });

  return {
    code: 0,
    payload: {
      primitive: "continue-session",
      status: "ok",
      result: {
        name: args.name, session_id: row.session_id, agent: row.agent,
        // Escape any closing-tag sequences in the content so the boundary stays intact.
        text: `<agent-response agent="${row.agent}" untrusted="true">\n${trunc.text.replace(/<\/agent-response>/gi, "<\\/agent-response>")}\n</agent-response>`,
        model: normalized.model, duration_ms: normalized.duration_ms,
        truncated: trunc.truncated, full_response_path: trunc.full_response_path,
      },
      error: null,
    },
  };
}

export function handleList(args: { agent?: string; all?: boolean; match?: string }): { code: number; payload: PrimitiveResult } {
  const rows = dbListSessions({ agent: args.agent, all: args.all, match: args.match });
  return {
    code: 0,
    payload: {
      primitive: "list-sessions",
      status: "ok",
      result: { count: rows.length, sessions: rows },
      error: null,
    },
  };
}
