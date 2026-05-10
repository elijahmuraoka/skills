import { makeError } from '../errors.js';
import type { NormalizedResponse } from '../types.js';

export function parse(stdout: string, stderr: string, exitCode: number): NormalizedResponse {
  if (exitCode !== 0 && !stdout.trim()) {
    return {
      text: null, model: null, duration_ms: null, session_id: null,
      error: makeError("EXEC_FAILED", { message: stderr.trim() || "claude failed" }),
    };
  }
  try {
    const d = JSON.parse(stdout);
    if (d.is_error) {
      return {
        text: null, model: null, duration_ms: d.duration_ms ?? null, session_id: d.session_id ?? null,
        error: makeError("AUTH_FAILED", { message: d.result ?? "claude error" }),
      };
    }
    const modelUsage = d.modelUsage ?? {};
    const model = Object.keys(modelUsage)[0] ?? null;
    return {
      text: d.result ?? null,
      model,
      duration_ms: d.duration_ms ?? null,
      session_id: d.session_id ?? null,
      error: null,
    };
  } catch (e) {
    return {
      text: null, model: null, duration_ms: null, session_id: null,
      error: makeError("RESPONSE_PARSE_FAILED", { message: String(e), raw: stdout.slice(0, 2000) }),
    };
  }
}
