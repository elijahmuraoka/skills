import type { AgentError, ErrorCode } from './types.js';

interface ErrorSpec {
  title: string;
  description: string;
  remediation: string;
  auto_fixable: boolean;
}

export const ERROR_CATALOG: Record<ErrorCode, ErrorSpec> = {
  UNKNOWN_AGENT: {
    title: "Agent not in registry",
    description: "The named agent doesn't exist in ~/.agent-comms/registry.yaml.",
    remediation: "agent-comms discover",
    auto_fixable: true,
  },
  AGENT_NOT_INSTALLED: {
    title: "Agent CLI not installed",
    description: "The agent's binary is not on PATH.",
    remediation: "Install the agent's CLI; see references/troubleshooting.md for links.",
    auto_fixable: false,
  },
  AGENT_UNAVAILABLE: {
    title: "Agent marked unavailable",
    description: "Registry flagged this agent as unavailable. Likely auth or install issue.",
    remediation: "agent-comms health --agent <name>",
    auto_fixable: true,
  },
  AUTH_FAILED: {
    title: "Authentication failed",
    description: "The agent's auth probe returned non-zero.",
    remediation: "Run the agent-specific login command (see health --agent <name>).",
    auto_fixable: false,
  },
  AUTH_EXPIRED_OAUTH: {
    title: "OAuth token expired",
    description: "Agent has OAuth auth that has expired.",
    remediation: "Re-authenticate with the agent's CLI.",
    auto_fixable: false,
  },
  KEYCHAIN_LOCKED: {
    title: "macOS keychain locked",
    description: "Cursor requires an unlocked macOS login keychain.",
    remediation: "security unlock-keychain ~/Library/Keychains/login.keychain-db",
    auto_fixable: false,
  },
  RESPONSE_PARSE_FAILED: {
    title: "Response did not parse",
    description: "Output format is not what the parser expected.",
    remediation: "agent-comms diagnose --agent <name>",
    auto_fixable: true,
  },
  EMPTY_RESPONSE: {
    title: "Agent returned empty response",
    description: "Agent completed but produced no text.",
    remediation: "Retry with a clearer prompt.",
    auto_fixable: false,
  },
  EXEC_FAILED: {
    title: "Subprocess failed",
    description: "The agent's CLI exited with a non-zero code and no parseable output.",
    remediation: "agent-comms diagnose --agent <name>",
    auto_fixable: true,
  },
  SETUP_PARTIAL_FAILURE: {
    title: "Setup completed with sub-step failures",
    description: "One or more setup sub-steps (discover/health/test/adopt) returned an error.",
    remediation: "Review result.sub_errors and re-run failed steps individually.",
    auto_fixable: false,
  },
  TIMEOUT: {
    title: "Agent timed out",
    description: "No response within the configured timeout.",
    remediation: "Retry with longer --timeout, or check agent health.",
    auto_fixable: true,
  },
  RECURSION_LIMIT: {
    title: "Recursion depth limit reached",
    description: "An agent-comms call chain exceeded the depth limit. Safety guard.",
    remediation: "Check whether an agent is calling back into agent-comms in a loop.",
    auto_fixable: false,
  },
  SESSION_NOT_FOUND: {
    title: "Session not found",
    description: "No active session with that name in the local registry or the remote agent.",
    remediation: "agent-comms list-sessions, then start a new one.",
    auto_fixable: true,
  },
  SESSION_EXISTS: {
    title: "Session name already in use",
    description: "Another active session already has this name.",
    remediation: "Use a different --name or continue the existing session.",
    auto_fixable: false,
  },
  NO_SESSION_ID: {
    title: "Agent did not return a session ID",
    description: "The agent ran but didn't expose a resumable session handle.",
    remediation: "Session features for this agent may be unavailable. Use send instead.",
    auto_fixable: false,
  },
  PARSE_FAILED: {
    title: "Parse error",
    description: "Generic parse failure inside agent-comms.",
    remediation: "agent-comms diagnose",
    auto_fixable: true,
  },
  NO_AGENTS: {
    title: "No agents specified",
    description: "send-parallel requires a comma-separated list of agent names.",
    remediation: "Supply --agents openclaw,claude,codex",
    auto_fixable: false,
  },
  MCP_UNAVAILABLE: {
    title: "MCP server unavailable",
    description: "Falling back to CLI.",
    remediation: "agent-comms setup-mcp to reconfigure.",
    auto_fixable: true,
  },
  TRANSCRIPT_NOT_AVAILABLE: {
    title: "Transcript not available",
    description: "Could not locate or read the transcript file for this session.",
    remediation: "Verify the session_id is correct and the agent has produced a transcript file.",
    auto_fixable: false,
  },
  TRANSCRIPT_PARSE_ERROR: {
    title: "Transcript parse error",
    description: "The transcript file exists but its events could not be parsed.",
    remediation: "agent-comms diagnose --agent <name>",
    auto_fixable: true,
  },
  TRANSCRIPT_UNSUPPORTED_AGENT: {
    title: "Transcript readback unsupported for this agent",
    description: "This agent stores conversation history in a format agent-comms intentionally does not parse.",
    remediation: "Use the agent's native history command (e.g. `cursor-agent --resume`) or attach to the live tmux session.",
    auto_fixable: false,
  },
  CWD_NOT_FOUND: {
    title: "Agent cwd directory does not exist",
    description: "The agent's registered cwd path does not exist on disk.",
    remediation: "Edit ~/.agent-comms/registry.yaml — set cwd to an existing directory, or remove the field to inherit the parent process cwd.",
    auto_fixable: true,
  },
  TMUX_NOT_AVAILABLE: {
    title: "Tmux session not live",
    description: "The tmux session named for this paste-route call is not running on this host.",
    remediation: "tomoji sessions list  — verify the session exists and is live; or omit --name to spawn ephemerally.",
    auto_fixable: true,
  },
  TMUX_PASTE_FAILED: {
    title: "Tmux paste failed",
    description: "load-buffer / paste-buffer / send-keys returned non-zero.",
    remediation: "Verify the tmux server is responsive: `tmux list-sessions`. The session may have died mid-paste.",
    auto_fixable: false,
  },
  TMUX_REPL_BUSY: {
    title: "Tmux REPL not idle",
    description: "The Claude REPL appears to be mid-tool-call; refusing to paste over an in-flight prompt.",
    remediation: "Wait for the current turn to complete (attach with `tmux attach -t =<name>` to inspect), then retry.",
    auto_fixable: true,
  },
  TMUX_AGENT_UNSUPPORTED: {
    title: "Tmux paste route does not support this agent",
    description: "The tmux paste/capture transport supports Claude Code only in v1. Codex/OpenClaw fall back to ephemeral spawn.",
    remediation: "Re-run without --name (uses ephemeral spawn) or use the agent's native session resume primitive.",
    auto_fixable: false,
  },
  TMUX_AGENT_NOT_READY: {
    title: "Tmux agent REPL not ready",
    description: "The agent REPL did not render its idle prompt within the readiness timeout, so the paste was not delivered.",
    remediation:
      "Agent REPL did not become ready within the timeout window. " +
      "Attach with `tmux attach -t =<name>` to inspect the pane state. " +
      "If the agent is mid-boot, retry; if the agent crashed, kill and respawn the session.",
    auto_fixable: false,
  },
  TMUX_PANE_DEAD: {
    title: "Tmux pane is dead",
    description: "The tmux session exists but its pane has terminated (the agent inside crashed or exited). Paste would not reach a live process.",
    remediation:
      "The agent inside the tmux pane has exited. Inspect with " +
      "`tmux attach -t =<name>` to see the exit message, then kill the dead " +
      "session (`tomoji sessions kill <name> --force` or `--yes`) and respawn.",
    auto_fixable: false,
  },
  TMUX_PASTE_RATE_LIMIT: {
    title: "Tmux paste rate limit exceeded",
    description: "Per-destination paste rate exceeded — too many recent pastes to this session via the paste-buffer transport.",
    remediation:
      "Per-destination paste rate exceeded. Likely a recursion loop between two live REPLs. Wait 60s or kill one of the sessions to break the loop.",
    auto_fixable: false,
  },
};

export function makeError(code: ErrorCode, override?: Partial<AgentError>): AgentError {
  const spec = ERROR_CATALOG[code];
  return {
    code,
    message: spec.description,
    remediation: spec.remediation,
    auto_fixable: spec.auto_fixable,
    ...override,
  };
}

export function exitCodeFor(code: ErrorCode): number {
  switch (code) {
    case "RECURSION_LIMIT": return 3;
    case "UNKNOWN_AGENT": return 4;
    case "AGENT_UNAVAILABLE": return 5;
    case "SESSION_EXISTS": return 6;
    case "NO_SESSION_ID": return 7;
    case "SESSION_NOT_FOUND": return 8;
    default: return 1;
  }
}
