import { existsSync, readFileSync } from "fs";
import { makeError } from '../errors.js';
import type { NormalizedResponse } from '../types.js';

// Codex stderr signatures for OAuth expiry, per A7 research. Matched
// case-insensitively. Raised before the generic EXEC_FAILED fallthrough so
// the user sees a useful "re-authenticate at chatgpt.com" remediation.
const OAUTH_EXPIRY_RE = /refresh token|authorization session.*expired|token exchange failed/i;

export function parse(stdout: string, stderr: string, exitCode: number, responseFile?: string | null): NormalizedResponse {
  if (exitCode !== 0) {
    if (OAUTH_EXPIRY_RE.test(stderr)) {
      return {
        text: null, model: null, duration_ms: null, session_id: null,
        error: makeError("AUTH_EXPIRED_OAUTH", { message: stderr.trim() }),
      };
    }
    return {
      text: null, model: null, duration_ms: null, session_id: null,
      error: makeError("EXEC_FAILED", { message: stderr.trim() || "codex exec failed" }),
    };
  }
  let text: string | null = null;
  if (responseFile && existsSync(responseFile)) {
    text = readFileSync(responseFile, "utf8").trim();
  }
  let threadId: string | null = null;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      const evt = JSON.parse(line);
      if (evt.type === "thread.started") threadId = evt.thread_id;
      else if (!text && evt.type === "item.completed" && evt.item?.type === "agent_message") {
        text = evt.item.text ?? null;
      }
    } catch {}
  }
  return {
    text,
    model: null,  // codex JSONL doesn't expose the model name; callers should treat null as unknown
    duration_ms: null,
    session_id: threadId,
    error: text ? null : makeError("EMPTY_RESPONSE", { message: "codex returned no text" }),
  };
}
