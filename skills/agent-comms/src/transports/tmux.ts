import { hasSession, isPaneDead, loadBuffer, pasteBuffer, sendKeys, capturePane, waitForReady } from "../tmux.ts";
import { makeError } from "../errors.ts";
import { checkAndRecordPaste } from "./rate-limit.ts";
import type { NormalizedResponse } from "../types.ts";
import type { AgentPasteAdapter } from "../agents/types.ts";

export interface TmuxTransportRequest {
  tmuxName: string;
  message: string;
  timeoutMs: number;
  /** Per-agent adapter; supplies doneStableMs and stripEcho. */
  adapter: AgentPasteAdapter;
  /**
   * Override for `adapter.doneStableMs` (per-call escape hatch). Production
   * callers should rely on the adapter's value; the override exists so the
   * integration suite can run with a tighter stable threshold against a
   * stand-in pane (e.g., 500ms vs the adapter's 3000ms default).
   */
  stableMs?: number;
  /** Polling interval for capture-pane while waiting. Default 500. */
  pollMs?: number;
  /** Optional non-default tmux socket; matches sessions skill convention. */
  socket?: string;
}

const DEFAULT_POLL_MS = 500;
const READY_TIMEOUT_MS = 5000;

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

// Find the response in a tmux pane capture, given the baseline capture taken
// before paste and the message we pasted.
//
// We can't naively char- or line-slice the post-capture — the tmux visible
// region is a fixed-height window and pads with blank lines, so new content
// can shift through it without changing the total length. The reliable diff
// is over CONTENTFUL (non-blank) lines, which only ever grow as the pane
// scrolls (modulo terminal resize).
//
// Strategy:
//   1. Filter blank lines from both captures; visible-region padding
//      disappears alongside the alignment hassle.
//   2. Find the longest matching prefix between baseline and post.
//      `divergence` is the line index where they first differ. New content
//      starts there. This correctly handles three cases that bit earlier
//      revisions:
//        * Baseline is a strict prefix of post (the common case):
//          divergence == before.length, newPortion is the appended lines.
//        * Chrome shrunk between captures (e.g. status banner removed
//          after the first interaction): divergence is small, newPortion
//          is most of after.
//        * Prompt line edited in place (empty `❯ ` becomes `❯ <message>`):
//          divergence stops at the prompt, newPortion includes the echo.
//   3. Ask the adapter to find and strip the echo from `newPortion`. If
//      found, the remainder is the response.
//   4. If the echo isn't found at all, fall back to returning `newPortion`
//      verbatim. The echo has scrolled off the top of a tall response,
//      so newPortion IS the response (the model output minus the
//      already-invisible echo line).
//
// Exported as `_extractResponse` for contract tests; not re-exported from
// the package entrypoint.
export function _extractResponse(
  fullCapture: string,
  baseline: string,
  message: string,
  adapter: AgentPasteAdapter,
): string {
  const contentful = (s: string): string[] => s.split("\n").filter((l) => l.trim().length > 0);
  const after = contentful(fullCapture);
  const before = contentful(baseline);

  let divergence = 0;
  while (
    divergence < before.length &&
    divergence < after.length &&
    before[divergence] === after[divergence]
  ) {
    divergence++;
  }
  const newPortion = after.slice(divergence);

  const stripped = adapter.stripEcho(newPortion, message);
  if (stripped.length < newPortion.length) {
    return stripped.join("\n");
  }

  return newPortion.join("\n");
}

// Paste `message` into a live tmux pane and capture the response.
//
// Protocol:
//   1. Verify the session is live. If not → TMUX_NOT_AVAILABLE.
//   2. Capture baseline (the pane's current scrollback).
//   3. load-buffer → paste-buffer → send-keys Enter.
//   4. Poll capture-pane every `pollMs`. Track when output last changed.
//      When output has been stable for `stableMs`, treat the response as done.
//      Hard cap at `timeoutMs`.
//   5. Diff against baseline, strip the message echo, return.
//
// This transport does not produce a session_id — the conversation lives inside
// the tmux REPL's own JSONL. The caller (send/continue-session) doesn't need
// one because the next call rediscovers the live session through the resolver.
export async function runViaTmux(req: TmuxTransportRequest): Promise<NormalizedResponse> {
  const start = Date.now();
  const stableMs = req.stableMs ?? req.adapter.doneStableMs;
  const pollMs = req.pollMs ?? DEFAULT_POLL_MS;

  if (!hasSession(req.tmuxName, { socket: req.socket })) {
    return {
      text: null, model: null, duration_ms: Date.now() - start, session_id: null,
      error: makeError("TMUX_NOT_AVAILABLE", { message: `tmux session '${req.tmuxName}' is not live on this host` }),
    };
  }

  // Pane-dead early-fail: tmux session row can outlive the agent process
  // inside it. Without this check, paste lands on a dead pane and we time
  // out waiting for a response that's never coming. Pattern adapted from
  // tmuxwatch's Pane.Dead tracking (internal/tmux/types.go).
  if (isPaneDead(req.tmuxName, { socket: req.socket })) {
    return {
      text: null, model: null, duration_ms: Date.now() - start, session_id: null,
      error: makeError("TMUX_PANE_DEAD", {
        message: `tmux session '${req.tmuxName}' exists but its pane has died — the ${req.adapter.name} agent inside crashed or exited`,
      }),
    };
  }

  // Rate-limit guard: refuse pastes to a destination that's seen too many
  // recent pastes. Catches the runaway-loop failure mode that the depth-
  // counter env var can't catch (env doesn't propagate via paste-buffer).
  const rateLimitMessage = checkAndRecordPaste(req.tmuxName);
  if (rateLimitMessage) {
    return {
      text: null,
      model: null,
      duration_ms: Date.now() - start,
      session_id: null,
      error: makeError("TMUX_PASTE_RATE_LIMIT", { message: rateLimitMessage }),
    };
  }

  const ready = await waitForReady(req.tmuxName, req.adapter.readyMarker, {
    timeoutMs: READY_TIMEOUT_MS,
    socket: req.socket,
  });
  if (!ready) {
    return {
      text: null, model: null, duration_ms: Date.now() - start, session_id: null,
      error: makeError("TMUX_AGENT_NOT_READY", {
        message: `${req.adapter.name} REPL in tmux session '${req.tmuxName}' did not show ready marker within ${READY_TIMEOUT_MS}ms`,
      }),
    };
  }

  const baseline = capturePane(req.tmuxName, { socket: req.socket });

  // Use a unique named buffer per call so two concurrent runViaTmux against
  // the same tmux server don't clobber each other's content on the global
  // anonymous buffer. paste-buffer with -d (set in pasteBuffer when bufferName
  // is passed) deletes the named buffer after consumption — no orphans.
  const bufferName = `agent-comms-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    loadBuffer(req.message, { socket: req.socket, bufferName });
    pasteBuffer(req.tmuxName, { socket: req.socket, bufferName });
    sendKeys(req.tmuxName, "Enter", { socket: req.socket });
  } catch (e) {
    return {
      text: null, model: null, duration_ms: Date.now() - start, session_id: null,
      error: makeError("TMUX_PASTE_FAILED", { message: (e as Error).message }),
    };
  }

  // Stability detection: track when the capture's content (not just length)
  // last changed. Length alone is unreliable — tmux pads the visible region
  // with blank lines, so the capture string length can stay constant while
  // content scrolls. Compare full strings instead.
  let lastCapture = baseline;
  let lastChangeAt = Date.now();

  while (Date.now() - start < req.timeoutMs) {
    await sleep(pollMs);
    const cur = capturePane(req.tmuxName, { socket: req.socket });
    if (cur !== lastCapture) {
      lastCapture = cur;
      lastChangeAt = Date.now();
    } else if (Date.now() - lastChangeAt >= stableMs) {
      break;
    }
  }

  const text = _extractResponse(lastCapture, baseline, req.message, req.adapter);

  return {
    text,
    model: null,
    duration_ms: Date.now() - start,
    session_id: null,
    error: null,
  };
}
