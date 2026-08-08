// Shared types for agent-comms.

export type InputMode = "flag" | "positional" | "stdin";
export type ResponseFormat = "json" | "jsonl" | "text";
export type TrustMode = "off" | "per-workspace" | "always";

export interface AgentConfig {
  display_name: string;
  description: string;
  transport: "cli";
  command: string;
  args: string[];
  message_flag?: string | null;
  input_mode: InputMode;
  response_format: ResponseFormat;
  response_parser: "openclaw" | "claude" | "codex" | "hermes" | "cursor";
  response_file_flag?: string | null;
  cwd?: string | null;
  auth_mode: string;
  auth_probe?: string | null;
  version_probe: string;
  resume_flag?: string | null;
  resume_subcommand?: string | null;
  ephemeral_flag?: string | null;
  /**
   * Flags to strip (along with their immediately-following value) from `args`
   * when resuming a session via `resume_flag`. Necessary for agents whose
   * default args include a routing flag that would override session-id
   * resolution. Example: openclaw's `--agent main` overrides `--session-id`
   * persistence; setting `resume_args_strip: ["--agent"]` removes it during
   * continue-session calls.
   */
  resume_args_strip?: string[];
  /**
   * Extra args inserted between the resume_subcommand and the session id,
   * to flip behavior that's only relevant on resume. Example: codex
   * defaults its `exec resume` to cwd-filtering; passing `["--all"]` here
   * disables that so adopted sessions started in other dirs still resolve.
   */
  resume_extra_args?: string[];
  env_override?: Record<string, string | null>;
  trust_flag?: string | null;
  trust_mode?: TrustMode;
  max_response_bytes: number;
  timeout_s: number;
  last_verified_version: string | null;
  last_verified_at: number | null;
  available: boolean | null;
}

export interface Registry {
  version: number;
  defaults: {
    max_response_bytes: number;
    timeout_s: number;
    recursion_depth_limit: number;
    max_parallel_concurrency: number;
  };
  agents: Record<string, AgentConfig>;
}

export interface NormalizedResponse {
  text: string | null;
  model: string | null;
  duration_ms: number | null;
  session_id: string | null;
  error: AgentError | null;
  usage?: Record<string, unknown>;
}

export type ErrorCode =
  | "UNKNOWN_AGENT"
  | "AGENT_NOT_INSTALLED"
  | "AGENT_UNAVAILABLE"
  | "AUTH_FAILED"
  | "AUTH_EXPIRED_OAUTH"
  | "KEYCHAIN_LOCKED"
  | "RESPONSE_PARSE_FAILED"
  | "EMPTY_RESPONSE"
  | "EXEC_FAILED"
  | "TIMEOUT"
  | "RECURSION_LIMIT"
  | "SESSION_NOT_FOUND"
  | "SESSION_EXISTS"
  | "NO_SESSION_ID"
  | "PARSE_FAILED"
  | "NO_AGENTS"
  | "MCP_UNAVAILABLE"
  | "CWD_NOT_FOUND"
  | "TRANSCRIPT_NOT_AVAILABLE"
  | "TRANSCRIPT_PARSE_ERROR"
  | "TRANSCRIPT_UNSUPPORTED_AGENT"
  | "TMUX_NOT_AVAILABLE"
  | "TMUX_PASTE_FAILED"
  | "TMUX_REPL_BUSY"
  | "TMUX_AGENT_UNSUPPORTED"
  | "TMUX_AGENT_NOT_READY"
  | "TMUX_PANE_DEAD"
  | "TMUX_PASTE_RATE_LIMIT"
  | "SETUP_PARTIAL_FAILURE";

export interface AgentError {
  code: ErrorCode;
  message: string;
  remediation?: string;
  auto_fixable?: boolean;
  raw?: string;
}

export interface PrimitiveResult<T = unknown> {
  primitive: string;
  status: "ok" | "error" | "partial";
  result: T | null;
  error: AgentError | null;
}
