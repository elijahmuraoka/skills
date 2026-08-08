import { existsSync } from "fs";
import { runCommand, mktemp, cleanup, tildeExpand } from '../subprocess.js';
import { childEnv } from '../depth.js';
import { makeError } from '../errors.js';
import * as openclawParser from '../parsers/openclaw.js';
import * as claudeParser from '../parsers/claude.js';
import * as codexParser from '../parsers/codex.js';
import * as hermesParser from '../parsers/hermes.js';
import * as cursorParser from '../parsers/cursor.js';
import type { AgentConfig, NormalizedResponse } from '../types.js';

export interface CliTransportRequest {
  agentName: string;
  agent: AgentConfig;
  message: string;
  sessionId?: string | null;
  timeoutMs: number;
  /**
   * Override the agent's default cwd for this specific invocation. Required
   * for agents whose resume mechanism is cwd-scoped (e.g. Claude resolves
   * `--resume <id>` against the current directory's project slug). Caller
   * can pass the per-session cwd from state.db.
   */
  cwd?: string | null;
}

const parsers = {
  openclaw: openclawParser,
  claude: claudeParser,
  codex: codexParser,
  hermes: hermesParser,
  cursor: cursorParser,
} as const;

/**
 * Build the spawn argv (and stdin/responseFile) for an agent CLI invocation.
 *
 * Exported for contract testing — pure function over (agent, sessionId, message),
 * no side effects, no I/O. Tests assert the exact argv shape.
 *
 * resume_args_strip behavior (for resume only — sessionId !== null):
 *   - For each flag in resume_args_strip, strip every occurrence + its
 *     immediately-following value. Defensive: skip if the next token looks
 *     like another flag (starts with `-`), since that means the configured
 *     flag was misconfigured to take no value and we'd otherwise eat a
 *     subsequent flag.
 */
export function buildCommand(req: CliTransportRequest): { cmd: string[]; stdin: string | null; responseFile: string | null } {
  const { agent, message, sessionId } = req;
  const cmd = [agent.command, ...agent.args];
  let stdin: string | null = null;
  let responseFile: string | null = null;

  if (sessionId && agent.ephemeral_flag && cmd.includes(agent.ephemeral_flag)) {
    const idx = cmd.indexOf(agent.ephemeral_flag);
    cmd.splice(idx, 1);
  }

  // Strip flags listed in resume_args_strip when resuming. These are flags
  // whose presence would override session-id resolution in the underlying
  // agent (e.g., openclaw's `--agent main` blocks the sessionId-based
  // session-key lookup, causing persistence to land in the wrong transcript).
  if (sessionId && agent.resume_args_strip && agent.resume_args_strip.length > 0) {
    for (const flag of agent.resume_args_strip) {
      // Strip every occurrence (not just the first) so duplicate-flag args
      // shapes still get cleaned. Defensive: only consume the next token as
      // a value if it doesn't itself look like a flag.
      let idx = cmd.indexOf(flag);
      while (idx !== -1) {
        const next = cmd[idx + 1];
        const removeCount = next !== undefined && !next.startsWith("-") ? 2 : 1;
        cmd.splice(idx, removeCount);
        idx = cmd.indexOf(flag);
      }
    }
  }

  if (sessionId) {
    if (agent.resume_flag) cmd.push(agent.resume_flag, sessionId);
    else if (agent.resume_subcommand && cmd.includes("exec")) {
      const idx = cmd.indexOf("exec");
      // Insert: <resume_subcommand> [resume_extra_args...] <sessionId>
      // e.g. for codex: `codex exec --json resume --all <sid>` so cwd
      // filtering is disabled (codex's resume defaults to filtering by
      // current cwd, which breaks adopting sessions started from elsewhere).
      const extra = agent.resume_extra_args ?? [];
      cmd.splice(idx + 1, 0, agent.resume_subcommand, ...extra, sessionId);
    }
  }

  if (agent.input_mode === "flag" && agent.message_flag) cmd.push(agent.message_flag, message);
  else if (agent.input_mode === "positional") cmd.push(message);
  else if (agent.input_mode === "stdin") stdin = message;

  if (agent.response_file_flag) {
    responseFile = mktemp(`agent-comms-${agent.response_parser}`);
    cmd.push(agent.response_file_flag, responseFile);
  }

  if (agent.trust_flag && (agent.trust_mode === "per-workspace" || agent.trust_mode === "always")) {
    cmd.push(agent.trust_flag);
  }

  return { cmd, stdin, responseFile };
}

export async function runViaCli(req: CliTransportRequest): Promise<NormalizedResponse> {
  const { agent } = req;

  // Pre-flight: a missing cwd produces an opaque ENOENT from spawn that's hard
  // to distinguish from "binary not found." Surface CWD_NOT_FOUND specifically.
  // Per-call cwd (e.g. from a session's row) takes precedence over the
  // agent's registry default — necessary for cwd-scoped resume mechanisms.
  const cwdOverride = req.cwd ?? agent.cwd;
  const expandedCwd = tildeExpand(cwdOverride);
  if (expandedCwd && !existsSync(expandedCwd)) {
    return {
      text: null, model: null, duration_ms: 0, session_id: null,
      error: makeError("CWD_NOT_FOUND", { message: `Registered cwd does not exist: ${expandedCwd}` }),
    };
  }

  const { cmd, stdin, responseFile } = buildCommand(req);
  // Build env: start from childEnv, then apply env_override. A null or empty-string
  // override means "unset this var in the child" (codex needs OPENAI_API_KEY removed
  // entirely to fall back to OAuth — setting "" is fragile).
  const env: NodeJS.ProcessEnv = { ...childEnv() };
  for (const [k, v] of Object.entries(agent.env_override ?? {})) {
    if (v === null || v === "") {
      delete env[k];
    } else {
      env[k] = v;
    }
  }

  const result = await runCommand({
    cmd, stdin: stdin ?? undefined,
    cwd: expandedCwd ?? null,
    env,
    timeoutMs: req.timeoutMs,
  });

  if (result.timedOut) {
    cleanup(responseFile);
    return {
      text: null, model: null, duration_ms: result.durationMs, session_id: null,
      error: makeError("TIMEOUT", {
        message: `${req.agentName} did not respond within ${req.timeoutMs}ms`,
        remediation: `agent-comms health --agent ${req.agentName}`,
      }),
    };
  }

  const parser = parsers[agent.response_parser];
  const parsed = agent.response_parser === "codex"
    ? codexParser.parse(result.stdout, result.stderr, result.exitCode, responseFile)
    : parser.parse(result.stdout, result.stderr, result.exitCode);

  cleanup(responseFile);

  if (parsed.duration_ms === null) parsed.duration_ms = result.durationMs;
  return parsed;
}
