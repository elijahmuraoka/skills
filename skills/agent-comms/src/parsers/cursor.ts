import { makeError } from '../errors.js';
import type { NormalizedResponse } from '../types.js';

export function parse(stdout: string, stderr: string, exitCode: number): NormalizedResponse {
  if (stderr.toLowerCase().includes("keychain is locked")) {
    return {
      text: null, model: null, duration_ms: null, session_id: null,
      error: makeError("KEYCHAIN_LOCKED"),
    };
  }
  if (exitCode !== 0 && !stdout.trim()) {
    return {
      text: null, model: null, duration_ms: null, session_id: null,
      error: makeError("EXEC_FAILED", { message: stderr.trim() || "cursor-agent failed" }),
    };
  }
  try {
    const d = JSON.parse(stdout);
    if (d.is_error) {
      return {
        text: null, model: null, duration_ms: d.duration_ms ?? null, session_id: d.session_id ?? null,
        error: makeError("EXEC_FAILED", { message: d.result ?? "cursor error" }),
      };
    }
    return {
      text: d.result ?? null,
      // Cursor JSON doesn't reliably expose model — return null instead of lying.
      model: d.model ?? null,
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
