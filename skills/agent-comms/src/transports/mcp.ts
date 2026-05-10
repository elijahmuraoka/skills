import { makeError } from '../errors.js';
import type { AgentConfig, NormalizedResponse } from '../types.js';

export interface McpTransportRequest {
  agentName: string;
  agent: AgentConfig;
  message: string;
  sessionId?: string | null;
  timeoutMs: number;
}

export interface McpTransportResult {
  normalized: NormalizedResponse;
  usedMcp: boolean;
}

// CLI is the production transport for agent-comms. The MCP transport is a
// stub that always returns unavailable, signaling the caller to use the CLI
// path. Both paths reach the same agents through the same registry; CLI is
// the authoritative one. (MCP-as-transport would only matter for a future
// optimization path; the `setup-mcp` primitive is independent — it writes
// host MCP configs so external agents can call agent-comms, which works.)
export async function tryViaMcp(_req: McpTransportRequest): Promise<McpTransportResult> {
  return {
    usedMcp: false,
    normalized: {
      text: null, model: null, duration_ms: null, session_id: null,
      error: makeError("MCP_UNAVAILABLE", {
        message: "MCP transport not configured; use setup-mcp or fall back to CLI.",
      }),
    },
  };
}
