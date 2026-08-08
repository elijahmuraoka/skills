import { loadRegistry } from '../registry.ts';
import { checkDepth, currentDepth } from '../depth.ts';
import { truncateResponse } from '../truncate.ts';
import { runViaCli } from '../transports/cli.ts';
import { runViaTmux } from '../transports/tmux.ts';
import { tryViaMcp } from '../transports/mcp.ts';
import { makeError, exitCodeFor } from '../errors.ts';
import { insertUsage, getSession } from '../state.ts';
import { lookupTomojiSession } from '../tomoji_sessions.ts';
import { capturePane, hasSession, paneCommand } from '../tmux.ts';
import { resolveTarget } from '../session_resolver.ts';
import type { PrimitiveResult, NormalizedResponse, Registry } from '../types.ts';

export interface SendArgs {
  agent?: string;
  name?: string;
  message: string;
  timeout?: number;
  retryOnTimeout?: boolean;
}

function wrap(agentName: string, text: string): string {
  return `<agent-response agent="${agentName}" untrusted="true">\n${text.replace(/<\/agent-response>/gi, "<\\/agent-response>")}\n</agent-response>`;
}

export async function handleSend(args: SendArgs): Promise<{ code: number; payload: PrimitiveResult }> {
  const reg = loadRegistry();
  const depthErr = checkDepth(reg.defaults.recursion_depth_limit);
  if (depthErr) return { code: exitCodeFor(depthErr.code), payload: { primitive: "send", status: "error", result: null, error: depthErr } };

  if (args.name) return await sendByName(args, reg);
  return await sendEphemeral(args, reg);
}

async function sendByName(args: SendArgs, reg: Registry): Promise<{ code: number; payload: PrimitiveResult }> {
  const socket = process.env.AGENT_COMMS_TMUX_SOCKET || undefined;
  const forcePaste = process.env.AGENT_COMMS_FORCE_PASTE === "1";

  const resolved = resolveTarget(args.name!, { agent: args.agent }, {
    lookupTomoji: lookupTomojiSession,
    hasTmuxSession: (n) => hasSession(n, { socket }),
    // Test hatch: AGENT_COMMS_FORCE_PASTE pretends the pane runs claude so
    // pickAdapter resolves to the claude adapter; the integration suite uses
    // this to route paste against a stand-in pane (e.g., cat).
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
    return finalize("send", agentName, r, agentCfg?.max_response_bytes ?? reg.defaults.max_response_bytes);
  }

  if (resolved.route === "cli-resume") {
    const row = resolved.agentCommsRow;
    const agentCfg = reg.agents[row.agent];
    if (!agentCfg) {
      const err = makeError("UNKNOWN_AGENT", { message: `Agent '${row.agent}' no longer in registry` });
      return { code: exitCodeFor(err.code), payload: { primitive: "send", status: "error", result: null, error: err } };
    }
    const timeoutMs = (args.timeout ?? agentCfg.timeout_s) * 1000;
    const r = await runViaCli({ agentName: row.agent, agent: agentCfg, message: args.message, sessionId: row.session_id, timeoutMs, cwd: row.cwd });
    return finalize("send", row.agent, r, agentCfg.max_response_bytes);
  }

  if (resolved.route === "ephemeral") {
    return await sendEphemeral({ ...args, agent: resolved.agent }, reg);
  }

  // route === "none": no live session, no agent-comms row, no --agent fallback
  const err = makeError("SESSION_NOT_FOUND", {
    message: `No live tmux session, no agent-comms session row, and no --agent fallback for '${args.name}'`,
  });
  return { code: exitCodeFor(err.code), payload: { primitive: "send", status: "error", result: null, error: err } };
}

async function sendEphemeral(args: SendArgs, reg: Registry): Promise<{ code: number; payload: PrimitiveResult }> {
  if (!args.agent) {
    const err = makeError("UNKNOWN_AGENT", { message: "send requires --agent or --name" });
    return { code: exitCodeFor(err.code), payload: { primitive: "send", status: "error", result: null, error: err } };
  }
  const agent = reg.agents[args.agent];
  if (!agent) {
    const err = makeError("UNKNOWN_AGENT");
    return { code: exitCodeFor(err.code), payload: { primitive: "send", status: "error", result: null, error: err } };
  }
  if (agent.available === false) {
    const err = makeError("AGENT_UNAVAILABLE");
    return { code: exitCodeFor(err.code), payload: { primitive: "send", status: "error", result: null, error: err } };
  }
  const timeoutMs = (args.timeout ?? agent.timeout_s) * 1000;
  const mcp = await tryViaMcp({ agentName: args.agent, agent, message: args.message, timeoutMs });
  let normalized = mcp.normalized;
  if (!mcp.usedMcp || normalized.error?.code === "MCP_UNAVAILABLE") {
    normalized = await runViaCli({ agentName: args.agent, agent, message: args.message, timeoutMs });
  }
  let retried = false;
  if (normalized.error?.code === "TIMEOUT" && (args.retryOnTimeout ?? true)) {
    retried = true;
    normalized = await runViaCli({ agentName: args.agent, agent, message: args.message, timeoutMs: timeoutMs * 2 });
  }
  return finalize("send", args.agent, normalized, agent.max_response_bytes, { used_mcp: mcp.usedMcp, retried_after_timeout: retried });
}

function finalize(
  primitive: string,
  agentName: string,
  r: NormalizedResponse,
  maxBytes: number,
  extras: Record<string, unknown> = {},
): { code: number; payload: PrimitiveResult } {
  if (r.error) {
    insertUsage({ agent: agentName, primitive, status: "error", duration_ms: r.duration_ms, error_code: r.error.code, depth: currentDepth() });
    return { code: exitCodeFor(r.error.code), payload: { primitive, status: "error", result: null, error: r.error } };
  }
  const trunc = truncateResponse(r.text!, maxBytes, agentName);
  insertUsage({ agent: agentName, primitive, status: "ok", duration_ms: r.duration_ms, depth: currentDepth() });
  return {
    code: 0,
    payload: {
      primitive,
      status: "ok",
      result: {
        text: wrap(agentName, trunc.text),
        model: r.model,
        duration_ms: r.duration_ms,
        session_id: r.session_id,
        truncated: trunc.truncated,
        full_response_path: trunc.full_response_path,
        ...extras,
      },
      error: null,
    },
  };
}
