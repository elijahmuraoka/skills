import { makeError } from '../errors.js';
import type { NormalizedResponse } from '../types.js';

export function parse(stdout: string, stderr: string, exitCode: number): NormalizedResponse {
  if (exitCode !== 0 && !stdout.trim()) {
    return {
      text: null, model: null, duration_ms: null, session_id: null,
      error: makeError("EXEC_FAILED", { message: stderr.trim() || "openclaw agent failed" }),
    };
  }
  try {
    const d = JSON.parse(stdout);
    const payloads = d.result?.payloads ?? [];
    const text = payloads[0]?.text ?? null;
    const meta = d.result?.meta ?? {};
    const agentMeta = meta.agentMeta ?? {};
    const provider = agentMeta.provider ?? "?";
    const model = agentMeta.model ?? "?";
    return {
      text,
      duration_ms: meta.durationMs ?? null,
      session_id: agentMeta.sessionId ?? null,
      model: provider !== "?" ? `${provider}/${model}` : model,
      error: text ? null : makeError("EMPTY_RESPONSE"),
    };
  } catch (e) {
    return {
      text: null, model: null, duration_ms: null, session_id: null,
      error: makeError("RESPONSE_PARSE_FAILED", { message: String(e), raw: stdout.slice(0, 2000) }),
    };
  }
}
