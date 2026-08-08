import { makeError } from '../errors.js';
import type { NormalizedResponse } from '../types.js';

const SESSION_ID_RE = /^session_id:\s*(.+)$/im;

export function parse(stdout: string, stderr: string, exitCode: number): NormalizedResponse {
  if (exitCode !== 0) {
    const messageParts = [stderr.trim(), stdout.trim()].filter(Boolean);
    return {
      text: null,
      model: null,
      duration_ms: null,
      session_id: null,
      error: makeError("EXEC_FAILED", { message: messageParts.join("\n") || "hermes failed" }),
    };
  }

  const normalized = stdout.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  let sessionId: string | null = null;
  let textLines = lines;

  const stdoutMatch = normalized.match(SESSION_ID_RE);
  const stderrMatch = stderr.replace(/\r\n/g, "\n").match(SESSION_ID_RE);
  if (stdoutMatch) sessionId = stdoutMatch[1].trim() || null;
  else if (stderrMatch) sessionId = stderrMatch[1].trim() || null;
  if (stdoutMatch) {
    textLines = lines.filter((line) => !line.trim().match(SESSION_ID_RE));
  }

  const text = textLines.join("\n").trim();

  return {
    text: text || null,
    model: null,
    duration_ms: null,
    session_id: sessionId,
    error: text ? null : makeError("EMPTY_RESPONSE", { message: "hermes returned no text" }),
  };
}
