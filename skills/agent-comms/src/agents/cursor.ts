import { _registerAdapter } from "./registry.ts";
import type { AgentPasteAdapter } from "./types.ts";

// Detect Cursor Agent REPLs in tmux panes.
//
// `#{pane_current_command}` reports either:
//   - "cursor-agent" (some builds; literal binary name)
//   - "node" (most builds re-exec under node, sharing the command string with
//     codex/openclaw and other node-based REPLs)
//
// When the command is `node`, disambiguate by matching cursor's banner
// (`Cursor Agent vYYYY.M.D`) or the `Composer N Fast` model selector — see
// probe-findings.md.
const CURSOR_BANNER = /Cursor Agent\s*v\d{4}\.\d+\.\d+/;
const CURSOR_COMPOSER = /Composer \d+ Fast/;
// Newer cursor builds (post-2026.05) replaced the `Composer N Fast` model
// selector with bare model names. Match on the trust prompt header (which
// fires once per untrusted cwd) and the `→ Plan, search, build anything`
// placeholder (idle input state) for newer-build disambiguation against
// other node-based REPLs.
const CURSOR_TRUST_HEADER = /Workspace Trust Required/;
const CURSOR_PLACEHOLDER = /→ Plan, search, build anything/;

function isCursor(cmd: string | null, captureSample: string): boolean {
  if (!cmd) return false;
  if (cmd === "cursor-agent") return true;
  if (
    cmd === "node" &&
    (CURSOR_BANNER.test(captureSample) ||
      CURSOR_COMPOSER.test(captureSample) ||
      CURSOR_TRUST_HEADER.test(captureSample) ||
      CURSOR_PLACEHOLDER.test(captureSample))
  ) {
    return true;
  }
  return false;
}

// Strip Cursor's input-box echo. Cursor renders the prompt inside a bordered
// box similar to Codex; the echo line contains the literal message text.
// Drop everything up to and including the first matching line.
function stripCursorEcho(newLines: string[], message: string): string[] {
  const trimmed = message.trim();
  const echoIdx = newLines.findIndex(
    (l) => l.includes(trimmed) || l.trim() === trimmed,
  );
  return echoIdx === -1 ? newLines : newLines.slice(echoIdx + 1);
}

export const cursorAdapter: AgentPasteAdapter = {
  name: "cursor",
  detect: isCursor,
  // Cursor's idle state shows several markers depending on UI version and
  // input state:
  //   * `→ Plan, search, build anything` — placeholder when input is empty
  //     (gets wiped the moment any character lands in the input box)
  //   * `→ Add a follow-up` — placeholder after a response, ready for next
  //   * `Composer \d+ Fast` — old model selector format
  //   * `Auto` (or named models: `Sonnet`, `Opus`, `GPT-4`) — newer selector
  //   * `~` line — working-dir indicator that appears in idle state
  //     regardless of model-selector format or placeholder content
  //
  // Match any. `~` is the most universal idle marker since it doesn't
  // shift with UI version or input state.
  //
  // doneStableMs at 8s — the footer flickers between `ctrl+c to stop`
  // (streaming) and the placeholder (idle) while cursor finishes a
  // thought; 8s is empirically enough margin for the flicker to settle.
  // Each alternative is anchored with cursor-specific context. The first
  // two alternatives are cursor placeholder strings (unique to cursor) and
  // need no anchoring. The 3rd is the legacy "Composer N Fast" model
  // selector. The 4th is the newer build's footer pattern: the model name
  // (drawn from a known cursor model set) immediately followed by the `~`
  // working-dir line, both 2-space indented. Restricting the model name
  // alternation prevents streamed agent output (e.g. "Working on it..."
  // followed by an incidentally-indented `~something`) from false-matching.
  readyMarker: /(?:→ Plan, search, build anything|→ Add a follow-up|Composer \d+ Fast|^ {2}(?:Auto|(?:Sonnet|Opus|Haiku)[\w. -]*|GPT[\w. -]*|Claude[\w. -]*) *\n {2}~(?:\n|$))/m,
  doneStableMs: 8000,
  stripEcho: stripCursorEcho,
};

_registerAdapter(cursorAdapter);
